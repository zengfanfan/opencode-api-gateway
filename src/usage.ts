import { systemClock, type Clock, type TimerHandle } from "./clock"
import type { Config } from "./config"
import type { Pool, KeyState, Meter, Usage } from "./pool"
import type { Store } from "./store"
import { upstreamOrigin } from "./test-upstream"
import { CommandcodeUsageReader } from "./commandcode-usage"
import type { UpstreamID } from "./upstream-id"

export const USAGE_URL = "https://opencode.ai/zen/go/v1/usage"
export const USAGE_TIMEOUT_MS = 10_000
export const USAGE_MAX_BYTES = 1024 * 1024

export type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** OpenCode always answers with all three windows. */
export interface OpencodeUsage extends Usage {
  rolling: Meter
  weekly: Meter
  monthly: Meter
}

export class UsageError extends Error {
  readonly status?: number
  readonly retryAfterSeconds?: number
  readonly kind: "http" | "network" | "parse"

  constructor(kind: "http" | "network" | "parse", message: string, status?: number, retryAfterSeconds?: number) {
    super(message)
    this.name = "UsageError"
    this.kind = kind
    this.status = status
    this.retryAfterSeconds = retryAfterSeconds
  }
}

export async function fetchUsage(
  key: string,
  workspaceID: string | undefined,
  fetcher: Fetcher = fetch,
  timeoutMs = USAGE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<OpencodeUsage> {
  const first = await requestUsage(key, workspaceID, fetcher, timeoutMs, false, signal)
  if (first.ok) return first.usage
  if ((first.status === 401 || first.status === 403) && workspaceID) {
    const second = await requestUsage(key, workspaceID, fetcher, timeoutMs, true, signal)
    if (second.ok) return second.usage
    throw second.error
  }
  throw first.error
}

interface UsageAttempt {
  ok: true
  usage: OpencodeUsage
}

interface UsageFailure {
  ok: false
  status?: number
  error: UsageError
}

async function requestUsage(
  key: string,
  workspaceID: string | undefined,
  fetcher: Fetcher,
  timeoutMs: number,
  orgHeader: boolean,
  external?: AbortSignal,
): Promise<UsageAttempt | UsageFailure> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  const abort = () => controller.abort()
  external?.addEventListener("abort", abort, { once: true })
  try {
    const headers: Record<string, string> = { authorization: `Bearer ${key}`, accept: "application/json" }
    if (orgHeader && workspaceID) headers["x-opencode-org-id"] = workspaceID
    const usageURL = new URL("/zen/go/v1/usage", upstreamOrigin("opencode")).toString()
    const response = await fetcher(usageURL, { method: "GET", headers, signal: controller.signal })
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: new UsageError("http", `usage request failed with status ${response.status}`, response.status, retryAfter(response)),
      }
    }
    const text = await response.text()
    if (Buffer.byteLength(text) > USAGE_MAX_BYTES) {
      return { ok: false, status: response.status, error: new UsageError("parse", "usage response exceeds 1 MiB") }
    }
    const usage = parseUsage(text)
    if (!usage) return { ok: false, status: response.status, error: new UsageError("parse", "usage response is incomplete") }
    return { ok: true, usage }
  } catch (error) {
    if (error instanceof UsageError) {
      return { ok: false, status: error.status, error }
    }
    return { ok: false, error: new UsageError("network", error instanceof Error ? error.message : String(error)) }
  } finally {
    clearTimeout(timeout)
    external?.removeEventListener("abort", abort)
  }
}

export function parseUsage(text: string): OpencodeUsage | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof value !== "object" || value === null) return undefined
  const usage = (value as { usage?: unknown }).usage
  if (typeof usage !== "object" || usage === null) return undefined
  const rolling = parseMeter((usage as Record<string, unknown>).rolling)
  const weekly = parseMeter((usage as Record<string, unknown>).weekly)
  const monthly = parseMeter((usage as Record<string, unknown>).monthly)
  if (!rolling || !weekly || !monthly) return undefined
  return { rolling, weekly, monthly }
}

function parseMeter(value: unknown): Meter | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const meter = value as Record<string, unknown>
  const percent = Number(meter.percent)
  if (!Number.isFinite(percent)) return undefined
  const resetsAt = Date.parse(String(meter.resetsAt ?? ""))
  return {
    percent: Math.min(100, Math.max(0, percent)),
    limited: meter.status === "rate-limited",
    resetsAt: Number.isFinite(resetsAt) ? resetsAt : 0,
  }
}

function retryAfter(response: Response): number | undefined {
  const header = response.headers.get("retry-after")
  if (!header) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.max(1, Math.floor(seconds))
  const date = Date.parse(header)
  if (!Number.isFinite(date)) return undefined
  return Math.max(1, Math.ceil((date - Date.now()) / 1000))
}

export interface UsagePollerOptions {
  store: Store
  pool: Pool
  config: Config
  /** Which pool this poller refreshes. OpenCode and CommandCode never share a poller. */
  upstream?: UpstreamID
  clock?: Clock
  fetcher?: Fetcher
  onUpdate?: () => void
}

export class UsagePoller {
  private readonly store: Store
  private readonly pool: Pool
  private readonly config: Config
  private readonly upstream: UpstreamID
  private readonly clock: Clock
  private readonly fetcher: Fetcher
  private readonly onUpdate: (() => void) | undefined
  private readonly commandcode: CommandcodeUsageReader | null
  private timer: TimerHandle | null = null
  private allInFlight: Promise<void> | null = null
  private readonly keyInFlight = new Map<string, Promise<void>>()
  private readonly controllers = new Set<AbortController>()
  private readonly debounce = new Map<string, TimerHandle>()
  private lastManualRefresh = 0
  private stopped = false

  constructor(options: UsagePollerOptions) {
    this.store = options.store
    this.pool = options.pool
    this.config = options.config
    this.upstream = options.upstream ?? "opencode"
    this.clock = options.clock ?? systemClock
    this.fetcher = options.fetcher ?? fetch
    this.onUpdate = options.onUpdate
    this.commandcode = this.upstream === "commandcode" ? new CommandcodeUsageReader(this.fetcher, this.clock, this.config.pollSeconds * 1000) : null
  }

  start(): void {
    if (this.timer) return
    this.stopped = false
    void this.refreshAll()
    this.timer = this.clock.setInterval(() => void this.refreshAll(), this.config.pollSeconds * 1000)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      this.clock.clearInterval(this.timer)
      this.timer = null
    }
    for (const handle of this.debounce.values()) this.clock.clearTimeout(handle)
    this.debounce.clear()
    for (const controller of this.controllers) controller.abort()
    this.controllers.clear()
  }

  async refreshAll(): Promise<void> {
    if (this.allInFlight) return this.allInFlight
    // This poller only ever sees its own pool. Passing all keys here would send CommandCode
    // secrets to the OpenCode usage endpoint, and the reverse.
    this.pool.sync(this.store.keysFor(this.upstream))
    const run = Promise.allSettled(this.pool.list().map((state) => this.refreshOne(state))).then(() => {
      this.onUpdate?.()
    })
    const tracked = run.finally(() => {
      if (this.allInFlight === tracked) this.allInFlight = null
    })
    this.allInFlight = tracked
    return tracked
  }

  async manualRefresh(): Promise<void> {
    const now = this.clock.now()
    if (now - this.lastManualRefresh < 5_000) throw new UsageError("http", "refresh is throttled", 429)
    this.lastManualRefresh = now
    await this.refreshAll()
  }

  scheduleRefresh(keyID: string): void {
    if (this.stopped || this.debounce.has(keyID)) return
    const handle = this.clock.setTimeout(() => {
      this.debounce.delete(keyID)
      const state = this.pool.get(keyID)
      if (state) void this.refreshOne(state)
    }, 10_000)
    this.debounce.set(keyID, handle)
  }

  async refreshOne(state: KeyState): Promise<void> {
    const existing = this.keyInFlight.get(state.id)
    if (existing) return existing
    const controller = new AbortController()
    this.controllers.add(controller)
    const run = this.doRefresh(state, controller).finally(() => {
      this.controllers.delete(controller)
      if (this.keyInFlight.get(state.id) === run) this.keyInFlight.delete(state.id)
    })
    this.keyInFlight.set(state.id, run)
    return run
  }

  private async doRefresh(state: KeyState, controller: AbortController): Promise<void> {
    if (this.commandcode) return await this.doRefreshCc(state, controller)
    try {
      const usage = await fetchUsage(state.key, state.workspaceID, this.fetcher, USAGE_TIMEOUT_MS, controller.signal)
      if (controller.signal.aborted) return
      this.pool.setUsage(state.id, usage)
    } catch (error) {
      if (controller.signal.aborted) return
      const failure = error instanceof UsageError ? error : new UsageError("network", String(error))
      const message = failure.message
      if (failure.kind === "http") {
        if (failure.status === 401) this.pool.markInvalid(state.id, 300)
        else if (failure.status === 403) this.pool.markNoGo(state.id, 300)
        else if (failure.status === 429) this.pool.markRateLimited(state.id, failure.retryAfterSeconds ?? 60)
        else if (failure.status !== undefined && failure.status >= 500) this.pool.markTransient(state.id, 30)
      }
      this.pool.setUsageError(state.id, message)
    }
  }

  /**
   * CommandCode usage never changes key eligibility: a key works even when `/alpha/*` changes or
   * is unreachable. Only the displayed meters depend on it.
   */
  private async doRefreshCc(state: KeyState, controller: AbortController): Promise<void> {
    const reader = this.commandcode!
    if (reader.cooling(state.id)) return
    try {
      const result = await reader.read(state.id, state.key, controller.signal)
      if (controller.signal.aborted) return
      this.pool.setUsage(state.id, result.usage, result.note ?? undefined, false)
    } catch (error) {
      if (controller.signal.aborted) return
      reader.fail(state.id)
      const failure = error instanceof UsageError ? error : new UsageError("network", String(error))
      // 401 here means the usage route rejected the key, not that the key is unusable for
      // inference; the proxy owns that judgement from real request results.
      this.pool.setUsageError(state.id, failure.message)
    }
  }
}
