import { createHash, randomUUID } from "node:crypto"
import { accessSync, constants, statSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { systemClock, type Clock, type TimerHandle } from "./clock"
import { LockDb, LockError, type LockErrorCode } from "./store-lock"
import {
  MAX_DATA_BYTES,
  StoreFileError,
  createClientKey,
  readDataFile,
  validateData,
  writeDataFile,
  type DataFile,
  type StoredKey,
} from "./store-file"
import { KeyError, StoreError, type KeyErrorCode, type StoreErrorCode } from "./store-errors"
import { readOrCreateData, type RecoveryHooks, type StoreRecovery } from "./store-recovery"
import { logFailure } from "./log"
import { maskKey } from "./redact"
import { DEFAULT_TIER_LABELS, TIER_IDS, defaultTiers, labelProblem, type StrengthID, type TierID, type TierSlot, type TierTable } from "./tiers"
import type { UpstreamID } from "./upstream-id"

export const MAX_KEYS_PER_UPSTREAM = 20
export const MAX_KEYS = MAX_KEYS_PER_UPSTREAM
export const MAX_LABEL_LENGTH = 80
export const MAX_KEY_LENGTH = 512
export const MAX_WORKSPACE_LENGTH = 128

export interface LockStatus {
  ok: boolean
  errorCode: LockErrorCode | null
  manualDeleteRequired: boolean
}

export interface StoreStatus {
  ok: boolean
  available: boolean
  retryable: boolean
  persisted: boolean
  writable: boolean
  recovery: StoreRecovery | null
  lockDB: LockStatus
}

export interface KeyInput {
  label: string
  key: string
  upstream?: UpstreamID
  workspaceID?: string
}

/** The fields a user may change after a key exists. The platform is not one of them. */
export interface KeyPatch {
  label?: string
  /** A new secret. Empty or absent keeps the current one, because the page never shows it. */
  key?: string
  /** Null clears it. Only the opencode pool has one; the other silently ignores it. */
  workspaceID?: string | null
}

export interface KeyView {
  id: string
  label: string
  masked: string
  upstream: UpstreamID
  workspaceID: string | null
  createdAt: number
  order: number
}

export interface StoreSnapshot extends StoreStatus {
  dataFile: string
  dataFileHash: string
  clientKey: string | null
  clientKeySource: "file" | null
  clientKeyHash: string | null
  keys: KeyView[]
}

export interface StoreOptions {
  dataFile: string
  clock?: Clock
  syncIntervalMs?: number
  lockTimeoutMs?: number
  syncTimeoutMs?: number
  hooks?: RecoveryHooks
}

export function hashDataFile(path: string): string {
  const normalized = process.platform === "win32" ? path.toLowerCase() : path
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16)
}

export function hashClientKey(clientKey: string): string {
  return createHash("sha256").update(clientKey).digest("hex").slice(0, 16)
}

export class Store {
  readonly key: string
  dataFile: string
  private readonly clock: Clock
  private readonly syncIntervalMs: number
  private readonly lockTimeoutMs: number
  private readonly syncTimeoutMs: number
  private readonly hooks: RecoveryHooks
  private lock: LockDb | null = null
  private data: DataFile | null = null
  private status: StoreStatus = {
    ok: false,
    available: false,
    retryable: false,
    persisted: false,
    writable: true,
    recovery: null,
    lockDB: { ok: false, errorCode: null, manualDeleteRequired: false },
  }
  private stopped = false
  private timer: TimerHandle | null = null
  private reopenInFlight: Promise<boolean> | null = null
  private abortController: AbortController | null = null
  private lastMtime = -1
  private lastSize = -1
  private onChanged: (() => void) | null = null
  private onRecovered: (() => void) | null = null

  constructor(options: StoreOptions) {
    this.dataFile = resolve(options.dataFile)
    this.key = hashDataFile(this.dataFile)
    this.clock = options.clock ?? systemClock
    this.syncIntervalMs = options.syncIntervalMs ?? 5_000
    this.lockTimeoutMs = options.lockTimeoutMs ?? 2_000
    this.syncTimeoutMs = options.syncTimeoutMs ?? 250
    this.hooks = options.hooks ?? {}
    this.updateWritable()
  }

  get statusView(): StoreStatus {
    return cloneStatus(this.status)
  }

  get clientKey(): string | null {
    return this.status.available ? (this.data?.clientKey ?? null) : null
  }

  get clientKeySource(): "file" | null {
    return this.clientKey ? "file" : null
  }

  get clientKeyHash(): string | null {
    const key = this.clientKey
    return key ? hashClientKey(key) : null
  }

  get keys(): readonly StoredKey[] {
    return this.data?.keys ?? []
  }

  /** Always a full table; a v1/v2 file gets the shipping defaults during migration. */
  get tiers(): TierTable {
    return this.data?.tiers ?? defaultTiers()
  }

  /** Always every tier: an unset or unusable label falls back to its default. */
  get tierLabels(): Record<TierID, string> {
    const labels = { ...DEFAULT_TIER_LABELS }
    for (const tier of TIER_IDS) {
      const saved = this.data?.tierLabels?.[tier]
      if (saved && !labelProblem(saved, [])) labels[tier] = saved
    }
    return labels
  }

  setTierLabel(tier: TierID, label: string): void {
    this.mutate((data) => {
      data.tierLabels = { ...data.tierLabels, [tier]: label }
    })
  }

  setTier(tier: TierID, strength: StrengthID, slot: TierSlot): void {
    this.mutate((data) => {
      data.tiers[tier][strength] = { opencode: { ...slot.opencode }, commandcode: { ...slot.commandcode } }
    })
  }

  keysFor(upstream: UpstreamID): readonly StoredKey[] {
    return this.keys.filter((item) => item.upstream === upstream)
  }

  get available(): boolean {
    return this.status.available
  }

  get isStopped(): boolean {
    return this.stopped
  }

  get reopening(): Promise<boolean> | null {
    return this.reopenInFlight
  }

  open(): boolean {
    this.clearTimer()
    this.stopped = false
    this.status = {
      ok: false,
      available: false,
      retryable: false,
      persisted: false,
      writable: true,
      recovery: null,
      lockDB: { ok: false, errorCode: null, manualDeleteRequired: false },
    }
    this.data = null
    this.updateWritable()
    try {
      if (this.lock) this.lock.close()
      this.lock = new LockDb(this.dataFile)
      this.lock.open(this.lockTimeoutMs)
      this.dataFile = this.lock.paths.dataFile
      this.status.lockDB = { ok: true, errorCode: null, manualDeleteRequired: false }
      const result = this.lock.transaction(this.lockTimeoutMs, () => this.readOrCreateLocked())
      this.apply(result)
      return true
    } catch (error) {
      this.fail(error)
      return false
    }
  }

  addKey(input: KeyInput, maxKeys = MAX_KEYS): StoredKey {
    const key = input.key.trim()
    const upstream = input.upstream ?? "opencode"
    if (!key) throw new KeyError("invalid", "key is required")
    if (key.length > MAX_KEY_LENGTH) throw new KeyError("invalid", `key must be at most ${MAX_KEY_LENGTH} characters`)
    const position = this.keysFor(upstream).length + 1
    const label = input.label.trim() || `${upstream === "commandcode" ? "CommandCode" : "OpenCode"} #${position}`
    if (label.length > MAX_LABEL_LENGTH) throw new KeyError("invalid", `label must be at most ${MAX_LABEL_LENGTH} characters`)
    if (input.workspaceID !== undefined && input.workspaceID.length > MAX_WORKSPACE_LENGTH) {
      throw new KeyError("invalid", `workspaceID must be at most ${MAX_WORKSPACE_LENGTH} characters`)
    }
    const workspaceID = upstream === "opencode" ? input.workspaceID?.trim() || undefined : undefined
    return this.mutate((data) => {
      const count = data.keys.filter((item) => item.upstream === upstream).length
      if (count >= MAX_KEYS_PER_UPSTREAM) {
        throw new KeyError("limit", `at most ${MAX_KEYS_PER_UPSTREAM} keys are allowed per upstream`)
      }
      if (count >= maxKeys) {
        throw new KeyError("limit", `this configuration allows at most ${maxKeys} keys per upstream; lower reasoningBudgetMs or raise maxInflight`)
      }
      if (data.keys.some((item) => item.key === key)) throw new KeyError("duplicate", "key already exists")
      const record: StoredKey = {
        id: `key_${randomUUID()}`,
        label,
        key,
        upstream,
        createdAt: this.clock.now(),
        ...(workspaceID ? { workspaceID } : {}),
      }
      data.keys.push(record)
      return record
    })
  }

  removeKey(id: string): void {
    this.mutate((data) => {
      const index = data.keys.findIndex((item) => item.id === id)
      if (index < 0) throw new KeyError("not-found", "key not found")
      data.keys.splice(index, 1)
    })
  }

  /**
   * Changes the fields a user may edit. The platform is not one of them: a key is issued by one
   * account, so moving it is add-and-delete. An empty secret keeps the current one, because the
   * page never shows it and the field starts blank.
   */
  updateKey(id: string, patch: KeyPatch): StoredKey {
    return this.mutate((data) => {
      const record = data.keys.find((item) => item.id === id)
      if (!record) throw new KeyError("not-found", "key not found")
      if (patch.label !== undefined) {
        const label = patch.label.trim()
        if (!label) throw new KeyError("invalid", "label is required")
        if (label.length > MAX_LABEL_LENGTH) throw new KeyError("invalid", `label must be at most ${MAX_LABEL_LENGTH} characters`)
        record.label = label
      }
      // Empty means keep: the page never shows the stored secret.
      const secret = patch.key?.trim()
      if (secret) {
        if (secret.length > MAX_KEY_LENGTH) throw new KeyError("invalid", `key must be at most ${MAX_KEY_LENGTH} characters`)
        if (data.keys.some((item) => item.id !== id && item.key === secret)) throw new KeyError("duplicate", "key already exists")
        record.key = secret
      }
      if (patch.workspaceID !== undefined && record.upstream === "opencode") {
        const workspace = patch.workspaceID?.trim() || undefined
        if (workspace && workspace.length > MAX_WORKSPACE_LENGTH) throw new KeyError("invalid", `workspaceID must be at most ${MAX_WORKSPACE_LENGTH} characters`)
        if (workspace) record.workspaceID = workspace
        else delete record.workspaceID
      }
      return { ...record }
    })
  }

  /**
   * Rewrites the stored order. With an `upstream` only that pool's relative order changes; without
   * one the whole list is permuted, which is the order the page actually shows: one list covering
   * both pools, so a key may be moved past a key from the other pool.
   *
   * Pool order (which key is tried first) reads each pool's own relative order, so a global
   * reorder that does not cross pools leaves selection untouched.
   */
  reorderKeys(upstream: UpstreamID | null, ids: readonly string[]): void {
    this.mutate((data) => {
      const current = upstream === null ? data.keys : data.keys.filter((item) => item.upstream === upstream)
      const scope = upstream === null ? "keys" : "keys for this upstream"
      if (ids.length !== current.length || new Set(ids).size !== ids.length) {
        throw new KeyError("order", `ids must be a complete permutation of the ${scope}`)
      }
      const byID = new Map(current.map((item) => [item.id, item]))
      const next: StoredKey[] = []
      for (const id of ids) {
        const key = byID.get(id)
        if (!key) throw new KeyError("order", `ids must be a complete permutation of the ${scope}`)
        next.push(key)
      }
      if (upstream === null) {
        data.keys = next
        return
      }
      let index = 0
      data.keys = data.keys.map((item) => (item.upstream === upstream ? next[index++]! : item))
    })
  }

  reload(timeoutMs = this.syncTimeoutMs): boolean {
    if (!this.lock) return false
    try {
      const data = this.lock.transaction(timeoutMs, () => {
        const read = readDataFile(this.dataFile)
        if (read.kind !== "ok") throw new StoreError("read", "data file is not readable")
        return read.data
      })
      this.data = data
      this.status.ok = true
      this.status.available = true
      this.status.retryable = false
      this.status.persisted = true
      this.status.writable = true
      this.status.lockDB = { ok: true, errorCode: null, manualDeleteRequired: false }
      this.updateStat()
      return true
    } catch (error) {
      if (error instanceof LockError && error.code === "busy") return false
      this.fail(error)
      return false
    }
  }

  startSync(onChanged: () => void, onRecovered: () => void): void {
    this.onChanged = onChanged
    this.onRecovered = onRecovered
    this.startTimer()
  }

  stop(): void {
    this.stopped = true
    this.clearTimer()
    this.abortReopen()
  }

  resume(): void {
    if (!this.stopped) return
    this.stopped = false
    this.startTimer()
  }

  abortReopen(): void {
    this.abortController?.abort()
  }

  async dispose(): Promise<void> {
    this.stop()
    const inFlight = this.reopenInFlight
    if (inFlight) await inFlight.catch(() => undefined)
    this.lock?.close()
    this.lock = null
  }

  snapshot(): StoreSnapshot {
    this.syncIfChanged()
    const order = new Map<UpstreamID, number>()
    return {
      ...cloneStatus(this.status),
      dataFile: this.dataFile,
      dataFileHash: this.key,
      clientKey: this.clientKey,
      clientKeySource: this.clientKeySource,
      clientKeyHash: this.clientKeyHash,
      keys: this.keys.map((item) => {
        const position = order.get(item.upstream) ?? 0
        order.set(item.upstream, position + 1)
        return {
          id: item.id,
          label: item.label,
          masked: maskKey(item.key),
          upstream: item.upstream,
          workspaceID: item.workspaceID ?? null,
          createdAt: item.createdAt,
          order: position,
        }
      }),
    }
  }

  async reopen(timeoutMs = this.syncTimeoutMs): Promise<boolean> {
    if (this.reopenInFlight) return this.reopenInFlight
    const controller = new AbortController()
    this.abortController = controller
    const run = this.doReopen(timeoutMs, controller).finally(() => {
      if (this.abortController === controller) this.abortController = null
    })
    this.reopenInFlight = run
    try {
      return await run
    } finally {
      if (this.reopenInFlight === run) this.reopenInFlight = null
    }
  }

  private async doReopen(timeoutMs: number, controller: AbortController): Promise<boolean> {
    await Promise.resolve()
    if (this.stopped || controller.signal.aborted) return false
    try {
      if (!this.lock) {
        this.lock = new LockDb(this.dataFile)
        this.lock.open(this.lockTimeoutMs)
      } else if (!this.lock.opened) {
        this.lock.open(this.lockTimeoutMs)
      }
      const result = this.lock.transaction(timeoutMs, () => this.readOrCreateLocked(controller.signal))
      if (this.stopped || controller.signal.aborted) return false
      this.apply(result)
      return true
    } catch (error) {
      this.fail(error)
      return false
    }
  }

  private mutate<T>(body: (data: DataFile) => T, timeoutMs = this.lockTimeoutMs): T {
    if (!this.lock || !this.data) throw new StoreError("read", "store is not available")
    try {
      return this.lock.transaction(timeoutMs, () => {
        const read = readDataFile(this.dataFile)
        if (read.kind !== "ok") throw new StoreError("read", "data file is not readable")
        const data = structuredClone(read.data)
        const result = body(data)
        writeDataFile(this.dataFile, data)
        this.data = data
        this.status.ok = true
        this.status.available = true
        this.status.retryable = false
        this.status.persisted = true
        this.status.writable = true
        this.updateStat()
        return result
      })
    } catch (error) {
      if (error instanceof KeyError) throw error
      if (error instanceof LockError) {
        if (error.code === "corrupt") this.fail(error)
        throw error
      }
      if (error instanceof StoreFileError) {
        this.status.writable = false
        throw new StoreError("write", error.message)
      }
      if (error instanceof StoreError) {
        this.fail(error)
        throw error
      }
      this.fail(error)
      throw new StoreError("write", error instanceof Error ? error.message : String(error))
    }
  }

  private readOrCreateLocked(signal?: AbortSignal): { data: DataFile; recovery: StoreRecovery | null } {
    return readOrCreateData(this.dataFile, this.hooks, signal)
  }

  private apply(result: { data: DataFile; recovery: StoreRecovery | null }): void {
    this.data = result.data
    this.status = {
      ok: true,
      available: true,
      retryable: false,
      persisted: true,
      writable: true,
      recovery: result.recovery,
      lockDB: { ok: true, errorCode: null, manualDeleteRequired: false },
    }
    this.updateWritable()
    this.updateStat()
  }

  private fail(error: unknown): void {
    // Losing the store is the one failure that makes the whole gateway unusable; it must leave a
    // line behind, scrubbed of any key it might mention.
    logFailure("store", error, this.data?.keys.map((item) => item.key) ?? [])
    this.data = null
    this.status.ok = false
    this.status.available = false
    this.status.persisted = false
    if (error instanceof LockError) {
      this.status.retryable = !error.manualDeleteRequired
      this.status.lockDB = {
        ok: false,
        errorCode: error.code,
        manualDeleteRequired: error.manualDeleteRequired,
      }
      if (error.manualDeleteRequired) {
        this.lock?.close()
      }
      return
    }
    this.status.retryable = true
    this.status.lockDB = { ok: this.lock !== null, errorCode: null, manualDeleteRequired: false }
  }

  private startTimer(): void {
    this.clearTimer()
    if (this.stopped || !this.onChanged || !this.onRecovered) return
    this.timer = this.clock.setInterval(() => this.tick(), this.syncIntervalMs)
  }

  private clearTimer(): void {
    if (!this.timer) return
    this.clock.clearInterval(this.timer)
    this.timer = null
  }

  private tick(): void {
    if (this.stopped) return
    if (this.status.retryable && !this.status.available) {
      void this.reopen(this.syncTimeoutMs).then((ok) => {
        if (ok && !this.stopped && this.status.available) this.onRecovered?.()
      })
      return
    }
    if (!this.status.available) return
    this.syncIfChanged()
  }

  private syncIfChanged(): void {
    if (!this.status.available) return
    let stat
    try {
      stat = statSync(this.dataFile)
    } catch {
      return
    }
    if (stat.mtimeMs === this.lastMtime && stat.size === this.lastSize) return
    if (!this.reload(this.syncTimeoutMs)) return
    // A page snapshot can consume the edit before the timer; notify from the one reload point.
    this.onChanged?.()
  }

  private updateStat(): void {
    try {
      const stat = statSync(this.dataFile)
      this.lastMtime = stat.mtimeMs
      this.lastSize = stat.size
    } catch {
      this.lastMtime = -1
      this.lastSize = -1
    }
  }

  private updateWritable(): void {
    try {
      accessSync(dirname(this.dataFile), constants.W_OK)
      this.status.writable = true
    } catch {
      this.status.writable = false
    }
  }
}

function cloneStatus(status: StoreStatus): StoreStatus {
  return {
    ...status,
    recovery: status.recovery ? { ...status.recovery } : null,
    lockDB: { ...status.lockDB },
  }
}

export { MAX_DATA_BYTES, createClientKey, validateData }
export { KeyError, StoreError } from "./store-errors"
export type { KeyErrorCode, StoreErrorCode } from "./store-errors"
