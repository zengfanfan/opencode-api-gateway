import { homedir } from "node:os"
import { isAbsolute, resolve } from "node:path"
import { DEFAULT_TIER_NAMES, TIER_DISPLAY, type TierID } from "./tiers"

export interface Options {
  /** False skips the whole gateway: no server, no models, no upstream requests. */
  enabled: boolean
  port: number
  dataFile: string
  /**
   * What each tier is called, cheapest first. These are the model ids a client asks for, so they
   * are configurable: a vendor product name makes the model answer as that vendor.
   */
  tierNames: Record<TierID, string>
  hedgeDelayMs: number
  attemptTimeoutMs: number
  reasoningBudgetMs: number
  globalDeadlineMs: number
  maxInflight: number
  maxPrecommitBytes: number
  postCommitIdleTimeoutMs: number
  headroomPercent: number
  pollSeconds: number
}

export interface Config extends Options {
  configured: RawOptions
  dataFileHashSource: string
  maxKeysForConfig: number
  perCandidateMs: number
  requiredAllKeysMs: number
  warnings: string[]
}

export interface RawOptions {
  enabled?: unknown
  port?: unknown
  dataFile?: unknown
  /** Either an object keyed by tier, or a comma-separated list cheapest first. */
  tierNames?: unknown
  hedgeDelayMs?: unknown
  attemptTimeoutMs?: unknown
  reasoningBudgetMs?: unknown
  globalDeadlineMs?: unknown
  maxInflight?: unknown
  maxPrecommitBytes?: unknown
  postCommitIdleTimeoutMs?: unknown
  headroomPercent?: unknown
  pollSeconds?: unknown
}

export const MAX_KEYS = 20
export const DEFAULT_PORT = 19891
export const DEFAULT_DATA_FILE = "~/.config/opencode/data/opencode-api-gateway/api-gateway.json"
export const MAX_DEADLINE_MS = 660_000
export const DEADLINE_HEADROOM_MS = 5_000

const DEFAULTS = {
  enabled: true,
  port: DEFAULT_PORT,
  dataFile: DEFAULT_DATA_FILE,
  hedgeDelayMs: 5_000,
  attemptTimeoutMs: 30_000,
  reasoningBudgetMs: 90_000,
  globalDeadlineMs: 240_000,
  maxInflight: 3,
  maxPrecommitBytes: 1_048_576,
  postCommitIdleTimeoutMs: 870_000,
  headroomPercent: 2,
  pollSeconds: 60,
} as const

export function expandHome(input: string, home = homedir()): string {
  if (input === "~") return home
  if (input.startsWith("~/") || input.startsWith("~\\")) return resolve(home, input.slice(2))
  return input
}

export function resolveDataFile(input: string, cwd = process.cwd(), home = homedir()): string {
  const expanded = expandHome(input, home)
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded)
}

/**
 * Reads the tier names. Accepts either `{ storm: "x", gale: "y", breeze: "z" }` or a
 * comma-separated list cheapest first (`"cheap,middle,strong"`).
 *
 * A name has to be usable as a model id and as a URL segment, and it must not collide with a
 * strength or another tier, so an unusable entry falls back to its default with a warning rather
 * than breaking the whole gateway.
 */
function parseTierNames(raw: unknown, warnings: string[]): Record<TierID, string> {
  const names: Record<TierID, string> = { ...DEFAULT_TIER_NAMES }
  if (raw === undefined) return names
  const byTier: Partial<Record<TierID, unknown>> = {}
  if (typeof raw === "string") {
    const parts = raw.split(",").map((part) => part.trim())
    if (parts.length !== TIER_DISPLAY.length) {
      warnings.push(`tierNames must list ${TIER_DISPLAY.length} names, cheapest first; using defaults`)
      return names
    }
    TIER_DISPLAY.forEach((tier, index) => (byTier[tier] = parts[index]))
  } else if (typeof raw === "object" && raw !== null) {
    Object.assign(byTier, raw)
  } else {
    warnings.push("tierNames must be an object or a comma-separated string; using defaults")
    return names
  }
  const seen = new Set<string>()
  for (const tier of TIER_DISPLAY) {
    const value = byTier[tier]
    if (value === undefined) continue
    if (typeof value !== "string" || !value.trim()) {
      warnings.push(`tierNames.${tier} is not a name; using ${DEFAULT_TIER_NAMES[tier]}`)
      continue
    }
    const name = value.trim()
    // A model id goes in a URL and in a variant name, so the safe set is deliberately narrow.
    if (!/^[a-z][a-z0-9-]{0,23}$/.test(name)) {
      warnings.push(`tierNames.${tier} must start with a letter and use a-z, 0-9 and -; using ${DEFAULT_TIER_NAMES[tier]}`)
      continue
    }
    if (name === "low" || name === "medium" || name === "high") {
      warnings.push(`tierNames.${tier} collides with a strength name; using ${DEFAULT_TIER_NAMES[tier]}`)
      continue
    }
    if (seen.has(name)) {
      warnings.push(`tierNames.${tier} repeats another tier's name; using ${DEFAULT_TIER_NAMES[tier]}`)
      continue
    }
    seen.add(name)
    names[tier] = name
  }
  return names
}

export function parseOptions(raw: RawOptions | undefined, cwd = process.cwd(), carried: string[] = []): Config {
  // A fallback re-parses with defaults; carrying the earlier reasons keeps them visible.
  const warnings: string[] = [...carried]
  const configured = { ...raw }
  const bool = (key: "enabled"): boolean => {
    const value = raw?.[key]
    if (value === undefined) return DEFAULTS[key]
    if (typeof value !== "boolean") {
      warnings.push(`${key} is not a boolean; using ${DEFAULTS[key]}`)
      return DEFAULTS[key]
    }
    return value
  }
  const int = (key: Exclude<keyof typeof DEFAULTS, "dataFile" | "enabled">, min: number, max: number): number => {
    const value = raw?.[key]
    if (value === undefined) return DEFAULTS[key]
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
      warnings.push(`${key} is not an integer; using ${DEFAULTS[key]}`)
      return DEFAULTS[key]
    }
    if (value < min || value > max) {
      warnings.push(`${key} must be between ${min} and ${max}; using ${DEFAULTS[key]}`)
      return DEFAULTS[key]
    }
    return value
  }
  const dataFileInput = typeof raw?.dataFile === "string" && raw.dataFile.trim() ? raw.dataFile : DEFAULT_DATA_FILE
  const dataFile = resolveDataFile(dataFileInput, cwd)
  const tierNames = parseTierNames(raw?.tierNames, warnings)
  const enabled = bool("enabled")
  const port = int("port", 1, 65535)
  const hedgeDelayMs = int("hedgeDelayMs", 1_000, 30_000)
  const attemptTimeoutMs = int("attemptTimeoutMs", 5_000, 300_000)
  const reasoningBudgetMs = int("reasoningBudgetMs", 5_000, 300_000)
  const maxInflight = int("maxInflight", 1, 5)
  const maxPrecommitBytes = int("maxPrecommitBytes", 262_144, 8_388_608)
  const postCommitIdleTimeoutMs = int("postCommitIdleTimeoutMs", 0, 870_000)
  const headroomPercent = int("headroomPercent", 0, 50)
  const pollSeconds = int("pollSeconds", 15, 3_600)
  let globalDeadlineMs = int("globalDeadlineMs", 10_000, 660_000)
  let effectiveReasoning = reasoningBudgetMs
  if (effectiveReasoning < attemptTimeoutMs) {
    warnings.push(`reasoningBudgetMs must be >= attemptTimeoutMs; raised to ${attemptTimeoutMs}`)
    effectiveReasoning = attemptTimeoutMs
  }
  const perCandidateMs = Math.max(attemptTimeoutMs, effectiveReasoning)
  const requiredFor = (keys: number) =>
    perCandidateMs * Math.ceil(keys / maxInflight) + hedgeDelayMs * (maxInflight - 1) + DEADLINE_HEADROOM_MS
  let maxKeysForConfig = Math.min(
    MAX_KEYS,
    maxInflight * Math.floor((MAX_DEADLINE_MS - DEADLINE_HEADROOM_MS - hedgeDelayMs * (maxInflight - 1)) / perCandidateMs),
  )
  if (maxKeysForConfig < 1) {
    warnings.push("parameters cannot fit any key inside the global deadline; using defaults")
    return parseOptions(
      {
        enabled,
        port,
        dataFile,
        tierNames,
        hedgeDelayMs: DEFAULTS.hedgeDelayMs,
        attemptTimeoutMs: DEFAULTS.attemptTimeoutMs,
        reasoningBudgetMs: DEFAULTS.reasoningBudgetMs,
        globalDeadlineMs: 645_000,
        maxInflight: DEFAULTS.maxInflight,
        maxPrecommitBytes,
        postCommitIdleTimeoutMs,
        headroomPercent,
        pollSeconds,
      },
      cwd,
      warnings,
    )
  }
  const requiredAllKeysMs = requiredFor(MAX_KEYS)
  if (requiredAllKeysMs > MAX_DEADLINE_MS) {
    warnings.push("configured parameters cannot start 20 keys within the deadline; using defaults")
    return parseOptions(
      {
        enabled,
        port,
        dataFile,
        tierNames,
        hedgeDelayMs: DEFAULTS.hedgeDelayMs,
        attemptTimeoutMs: DEFAULTS.attemptTimeoutMs,
        reasoningBudgetMs: DEFAULTS.reasoningBudgetMs,
        globalDeadlineMs: 645_000,
        maxInflight: DEFAULTS.maxInflight,
        maxPrecommitBytes,
        postCommitIdleTimeoutMs,
        headroomPercent,
        pollSeconds,
      },
      cwd,
      warnings,
    )
  }
  if (globalDeadlineMs < requiredAllKeysMs) {
    warnings.push(`globalDeadlineMs raised to ${requiredAllKeysMs} so every key can be tried`)
    globalDeadlineMs = requiredAllKeysMs
  }
  return {
    enabled,
    port,
    dataFile,
    tierNames,
    hedgeDelayMs,
    attemptTimeoutMs,
    reasoningBudgetMs: effectiveReasoning,
    globalDeadlineMs,
    maxInflight,
    maxPrecommitBytes,
    postCommitIdleTimeoutMs,
    headroomPercent,
    pollSeconds,
    configured,
    dataFileHashSource: dataFile,
    maxKeysForConfig,
    perCandidateMs,
    requiredAllKeysMs,
    warnings,
  }
}

export function requiredAllKeysMsFor(config: Config, keys: number): number {
  return (
    config.perCandidateMs * Math.ceil(Math.max(1, keys) / config.maxInflight) +
    config.hedgeDelayMs * (config.maxInflight - 1) +
    DEADLINE_HEADROOM_MS
  )
}
