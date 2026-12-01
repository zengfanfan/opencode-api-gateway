import type { UpstreamID } from "./upstream-id"

/** Every tier that exists. Membership only; use TIER_DISPLAY for presentation order. */
export const TIER_IDS = ["storm", "gale", "breeze"] as const
export type TierID = (typeof TIER_IDS)[number]

/**
 * Language-model tiers read cheapest to most capable, so the page lists them the same way.
 * Kept separate from TIER_IDS so validation and storage never depend on display order.
 */
export const TIER_DISPLAY = ["breeze", "gale", "storm"] as const satisfies readonly TierID[]

/**
 * What a tier is called unless the user renames it. These names are also the model ids a client
 * asks for, so they are the one thing a user can change: a vendor product name makes a model
 * answer as that vendor (OpenCode writes the name into the system prompt).
 */
export const DEFAULT_TIER_NAMES: Record<TierID, string> = {
  breeze: "haiku",
  gale: "sonnet",
  storm: "opus",
}

/**
 * Renaming a tier must not move its configuration, so the stored keys stay the internal ids above
 * and only the name changes. These are the names earlier versions used, so an old data file and an
 * old client request keep resolving.
 */
export const LEGACY_TIER_IDS: Record<string, TierID> = {
  haiku: "breeze",
  sonnet: "gale",
  opus: "storm",
  // The neutral names this gateway used for a while; kept so a saved config keeps resolving.
  breeze: "breeze",
  gale: "gale",
  storm: "storm",
}

/** The names a client may currently ask for: the configured one, plus any historical alias. */
export function tierNames(names: Record<TierID, string> = DEFAULT_TIER_NAMES): Record<string, TierID> {
  const table: Record<string, TierID> = { ...LEGACY_TIER_IDS }
  for (const tier of TIER_IDS) {
    // The internal key always works: a tier that has been renamed must not become unreachable by
    // the name its own storage and the model id started from.
    table[tier] = tier
    table[names[tier]] = tier
  }
  return table
}

/** The display label for a tier: its configured name, capitalized for the page. */
export function tierLabel(tier: TierID, names: Record<TierID, string> = DEFAULT_TIER_NAMES): string {
  const name = names[tier] ?? DEFAULT_TIER_NAMES[tier]
  return name.charAt(0).toUpperCase() + name.slice(1)
}

export const STRENGTH_IDS = ["low", "medium", "high"] as const
export type StrengthID = (typeof STRENGTH_IDS)[number]

/**
 * Reasoning efforts from weakest to strongest. Used to sort the effort dropdown; an effort a
 * provider names differently sorts after the known ones instead of jumping around.
 */
export const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "thinking"] as const

/** Sorts effort values weakest to strongest, leaving unlisted values at the end. */
export function compareEffort(left: string, right: string): number {
  const rank = (value: string) => {
    const index = (EFFORT_ORDER as readonly string[]).indexOf(value)
    return index === -1 ? EFFORT_ORDER.length : index
  }
  return rank(left) - rank(right) || left.localeCompare(right)
}

export const STRENGTH_LABELS: Record<StrengthID, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
}

/**
 * The default effort a position sends when the mapped model accepts the narrow three-value set.
 * A model may advertise a completely different set, so this is only a starting point: each cell
 * stores the effort the user picked, and the page offers only the values that model accepts.
 */
export const STRENGTH_EFFORT: Record<StrengthID, string> = {
  low: "low",
  medium: "high",
  high: "max",
}

/**
 * Reverse of STRENGTH_EFFORT. OpenCode never sends the variant name; it sends only the variant's
 * settings, which the OpenAI-compatible protocol lowers to `reasoning_effort`. So the strength a
 * user picked reaches us as that effort string, and this table turns it back into a position.
 */
export function strengthFromEffort(effort: unknown): StrengthID | undefined {
  if (typeof effort !== "string") return undefined
  const match = STRENGTH_IDS.find((strength) => STRENGTH_EFFORT[strength] === effort)
  return match
}

/** One upstream half of a cell: a model id and the effort that model should receive. */
export interface TierModel {
  /** Model id in the upstream catalog, or null to disable this upstream for the cell. */
  id: string | null
  /** `reasoning_effort` sent to the model; null when the model takes none. */
  effort: string | null
}

export interface TierSlot {
  go: TierModel
  cc: TierModel
}

export type TierTable = Record<TierID, Record<StrengthID, TierSlot>>

export const DEFAULT_GO_MODEL = "deepseek-v4.1-flash"
export const DEFAULT_CC_MODEL = "deepseek/deepseek-v4.1-flash"

/** Every cell starts on the pair the user asked for, at the effort its position means. */
export function defaultTiers(): TierTable {
  const table = {} as TierTable
  for (const tier of TIER_IDS) {
    table[tier] = {} as Record<StrengthID, TierSlot>
    for (const strength of STRENGTH_IDS) {
      table[tier][strength] = {
        go: { id: DEFAULT_GO_MODEL, effort: STRENGTH_EFFORT[strength] },
        cc: { id: DEFAULT_CC_MODEL, effort: STRENGTH_EFFORT[strength] },
      }
    }
  }
  return table
}

export function isTierID(value: unknown): value is TierID {
  return typeof value === "string" && (TIER_IDS as readonly string[]).includes(value)
}

/** Resolves a client-supplied tier name (configured name, internal id, or an old one) to a tier. */
export function tierFromName(value: unknown, names: Record<TierID, string> = DEFAULT_TIER_NAMES): TierID | undefined {
  if (typeof value !== "string") return undefined
  return tierNames(names)[value]
}

/**
 * Why one tier name is unacceptable, or undefined when it is fine.
 *
 * The name becomes a model id and a URL segment, so the allowed set is narrow on purpose. Colliding
 * with a strength would make `low` ambiguous between a tier and a strength, and colliding with a
 * name some other tier already answers to would make one of them unreachable.
 */
export function tierNameProblem(name: string, tier: TierID, others: string[]): string | undefined {
  // A tier may always keep its own key or answer to a name that already resolves to it: putting the
  // default back must never be an error.
  if (name === tier || LEGACY_TIER_IDS[name] === tier) return undefined
  if (!/^[a-z][a-z0-9-]{0,23}$/.test(name)) {
    return "must start with a letter and use only a-z, 0-9 and -"
  }
  if (name === "low" || name === "medium" || name === "high") return "collides with a strength name"
  if (others.includes(name)) return "is already used by another tier"
  if (name in LEGACY_TIER_IDS) return "is reserved for another tier"
  return undefined
}

export function isStrengthID(value: unknown): value is StrengthID {
  return typeof value === "string" && (STRENGTH_IDS as readonly string[]).includes(value)
}

/**
 * Reads a persisted tier table. The earlier shape stored bare model ids, so it is upgraded here to
 * the model+effort shape instead of failing: a user file written by the previous version keeps
 * working. Any cell that cannot be understood fails the whole table.
 *
 * Tier keys were renamed too (a vendor name made the model answer as that vendor's product), so a
 * file written before the rename is read by its old keys and produces the new ones.
 */
export function validateTiers(value: unknown): TierTable | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const source = value as Record<string, unknown>
  const table = {} as TierTable
  for (const tier of TIER_IDS) {
    const cells = source[tier] ?? legacyCells(source, tier)
    if (typeof cells !== "object" || cells === null) return undefined
    const record = cells as Record<string, unknown>
    const row = {} as Record<StrengthID, TierSlot>
    for (const strength of STRENGTH_IDS) {
      const cell = record[strength]
      if (typeof cell !== "object" || cell === null) return undefined
      const slot = cell as Record<string, unknown>
      const go = readTierModel(slot.go, STRENGTH_EFFORT[strength])
      const cc = readTierModel(slot.cc, STRENGTH_EFFORT[strength])
      if (!go || !cc) return undefined
      row[strength] = { go, cc }
    }
    table[tier] = row
  }
  return table
}

/** The cells stored under this tier's pre-rename name, if any. */
function legacyCells(source: Record<string, unknown>, tier: TierID): unknown {
  for (const [old, current] of Object.entries(LEGACY_TIER_IDS)) {
    if (current === tier) return source[old]
  }
  return undefined
}

/**
 * Accepts both the current `{ id, effort }` shape and the previous bare model id. A bare id is
 * upgraded to the default effort for that position so an existing file does not lose its mapping.
 */
function readTierModel(value: unknown, fallbackEffort: string): TierModel | undefined {
  if (value === null || value === undefined) return { id: null, effort: null }
  if (typeof value === "string") {
    const id = value.trim()
    return { id: id || null, effort: id ? fallbackEffort : null }
  }
  if (typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  const id = readModelID(record.id)
  if (id === undefined) return undefined
  if (!id) return { id: null, effort: null }
  if (record.effort === null || record.effort === undefined) return { id, effort: null }
  if (typeof record.effort !== "string") return undefined
  return { id, effort: record.effort.trim() || null }
}

/** A model id, or null/absent for "off"; anything else is invalid. */
function readModelID(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/** The upstream that should serve a tier cell, in preference order. */
export function upstreamOrder(slot: TierSlot): UpstreamID[] {
  const order: UpstreamID[] = []
  if (slot.go.id) order.push("go")
  if (slot.cc.id) order.push("cc")
  return order
}

/** The mapped half for one upstream, or undefined when that upstream is off for the cell. */
export function tierModelFor(slot: TierSlot, upstream: UpstreamID): TierModel | undefined {
  const model = upstream === "go" ? slot.go : slot.cc
  return model.id ? model : undefined
}
