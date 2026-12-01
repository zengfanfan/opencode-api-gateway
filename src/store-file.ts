import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { randomBytes, randomUUID } from "node:crypto"
import { basename, dirname, join } from "node:path"
import type { UpstreamID } from "./upstream-id"
import { TIER_IDS, defaultTiers, validateTiers, type TierID, type TierTable } from "./tiers"

export const MAX_DATA_BYTES = 1024 * 1024

export interface StoredKey {
  id: string
  label: string
  key: string
  upstream: UpstreamID
  workspaceID?: string
  createdAt: number
}

export interface DataFile {
  version: 4
  /** Kept for files already written by v3; the real kill switch is the plugin option `enabled`. */
  enabled: boolean
  clientKey: string
  keys: StoredKey[]
  /** Breeze/Gale/Storm x Low/Medium/High -> upstream model ids. */
  tiers: TierTable
  /**
   * What each tier is called on screen, when it is not the default. Display only: the tier keys and
   * the model ids a client sends never change. Stored here so the page can rename a tier without
   * editing `opencode.json` and restarting.
   */
  tierLabels?: Partial<Record<TierID, string>>
}

export type FileRead =
  | { kind: "missing" }
  | { kind: "invalid"; size: number; oversize: boolean }
  | { kind: "ok"; data: DataFile }

export type FileErrorCode = "io" | "too-large"

export class StoreFileError extends Error {
  readonly code: FileErrorCode

  constructor(code: FileErrorCode, message: string) {
    super(message)
    this.name = "StoreFileError"
    this.code = code
  }
}

export function createClientKey(): string {
  return `sk-gateway-${randomBytes(16).toString("hex")}`
}

export function emptyData(): DataFile {
  return { version: 4, enabled: true, clientKey: createClientKey(), keys: [], tiers: defaultTiers() }
}

export function validateData(value: unknown): DataFile | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const data = value as Record<string, unknown>
  if (data.version !== 1 && data.version !== 2 && data.version !== 3 && data.version !== 4) return undefined
  if (typeof data.clientKey !== "string" || data.clientKey.length < 32 || data.clientKey.length > 64) return undefined
  if (!data.clientKey.startsWith("sk-gateway-")) return undefined
  if (!Array.isArray(data.keys)) return undefined
  // v1 and v2 predate the switch and the tier table, so both migrate to the shipping defaults.
  const modern = data.version === 3 || data.version === 4
  if (modern && typeof data.enabled !== "boolean") return undefined
  const enabled = modern ? (data.enabled as boolean) : true
  const tiers = modern ? validateTiers(data.tiers) : defaultTiers()
  if (!tiers) return undefined
  const tierLabels = readTierLabels(data.tierLabels)
  const keys: StoredKey[] = []
  const ids = new Set<string>()
  for (const item of data.keys) {
    if (typeof item !== "object" || item === null) return undefined
    const key = item as Record<string, unknown>
    if (typeof key.id !== "string" || !key.id.startsWith("key_")) return undefined
    if (typeof key.label !== "string" || typeof key.key !== "string") return undefined
    if (typeof key.createdAt !== "number" || !Number.isFinite(key.createdAt)) return undefined
    // v1 has no upstream field; every existing key came from the OpenCode pool.
    // v2 must be explicit: a missing or unknown value is corrupt, never assumed to be opencode.
    // v3 named the platforms `go` and `cc`; those rename when the file is read.
    const upstream = readUpstream(data.version === 1 ? "opencode" : key.upstream)
    if (!upstream) return undefined
    if (ids.has(key.id)) return undefined
    ids.add(key.id)
    const workspaceID =
      upstream === "opencode" && typeof key.workspaceID === "string" ? key.workspaceID : undefined
    keys.push({
      id: key.id,
      label: key.label,
      key: key.key,
      upstream,
      createdAt: key.createdAt,
      ...(workspaceID === undefined ? {} : { workspaceID }),
    })
  }
  return { version: 4, enabled, clientKey: data.clientKey, keys, tiers, ...(tierLabels ? { tierLabels } : {}) }
}

/**
 * Maps a stored platform value to its current name. v1-v3 wrote `go` and `cc`; v4 writes the full
 * names. Anything else is corruption, never guessed.
 */
function readUpstream(value: unknown): UpstreamID | undefined {
  if (value === "opencode" || value === "commandcode") return value
  if (value === "go") return "opencode"
  if (value === "cc") return "commandcode"
  return undefined
}
/**
 * Reads the saved tier labels. Only the shape is checked here; whether a label is usable is decided
 * by the store, so the rule lives in one place.
 */
function readTierLabels(value: unknown): Partial<Record<TierID, string>> | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const source = value as Record<string, unknown>
  const names: Partial<Record<TierID, string>> = {}
  for (const tier of TIER_IDS) {
    const name = source[tier]
    if (typeof name === "string" && name.trim()) names[tier] = name.trim()
  }
  return Object.keys(names).length ? names : undefined
}

export function readDataFile(path: string): FileRead {
  let size: number
  try {
    size = statSync(path).size
  } catch (error) {
    if (isMissing(error)) return { kind: "missing" }
    throw new StoreFileError("io", messageOf(error))
  }
  if (size > MAX_DATA_BYTES) return { kind: "invalid", size, oversize: true }
  if (size === 0) return { kind: "invalid", size, oversize: false }
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    throw new StoreFileError("io", messageOf(error))
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { kind: "invalid", size, oversize: false }
  }
  const data = validateData(parsed)
  return data ? { kind: "ok", data } : { kind: "invalid", size, oversize: false }
}

export function writeDataFile(path: string, data: DataFile): void {
  const text = `${JSON.stringify(data, null, 2)}\n`
  const bytes = Buffer.byteLength(text)
  if (bytes > MAX_DATA_BYTES) throw new StoreFileError("too-large", "data file exceeds 1 MiB")
  const temp = join(dirname(path), `.${basename(path)}.tmp-${randomUUID()}`)
  let fd: number | undefined
  try {
    fd = openSync(temp, "w", 0o600)
    writeSync(fd, text)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, path)
    try {
      chmodSync(path, 0o600)
    } catch {
      // Windows uses the user profile ACL instead of POSIX modes
    }
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(temp)
    } catch {
      // ignore
    }
    throw new StoreFileError("io", messageOf(error))
  }
}

export function writeMarker(path: string, value = "1"): void {
  try {
    writeFileSync(path, value, { mode: 0o600 })
    try {
      chmodSync(path, 0o600)
    } catch {
      // Windows
    }
  } catch (error) {
    throw new StoreFileError("io", messageOf(error))
  }
}

export function removeMarker(path: string): void {
  try {
    unlinkSync(path)
  } catch (error) {
    if (!isMissing(error)) throw new StoreFileError("io", messageOf(error))
  }
}

export function moveFile(source: string, target: string): void {
  try {
    renameSync(source, target)
    try {
      chmodSync(target, 0o600)
    } catch {
      // Windows
    }
  } catch (error) {
    throw new StoreFileError("io", messageOf(error))
  }
}

export function markerExists(path: string): boolean {
  return existsSync(path)
}

export function backupPath(path: string, kind: "corrupt" | "oversize" | "incomplete"): string {
  return `${path}.${kind}-${Date.now()}-${randomBytes(4).toString("hex")}`
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
