import type { UpstreamID } from "./upstream-id"

/**
 * Every tier that exists, cheapest first; this is also the order the page lists them in.
 *
 * These ids are the model ids a client asks for and they never change. A user edits the label, not
 * the id, so nothing a client sends depends on what the page happens to display.
 */
export const TIER_IDS = ["haiku", "sonnet", "opus"] as const
export type TierID = (typeof TIER_IDS)[number]

/** What a tier is called unless the user renames it: its id, capitalized for display. */
export const DEFAULT_TIER_LABELS: Record<TierID, string> = {
  haiku: "Haiku",
  sonnet: "Sonnet",
  opus: "Opus",
}

/**
 * The stored keys earlier versions used. Read only: the shipped ids are the keys, so a label is
 * display and nothing else. Kept so a data file written by an older build still loads.
 */
export const LEGACY_TIER_IDS: Record<string, TierID> = {
  breeze: "haiku",
  gale: "sonnet",
  storm: "opus",
}

/** The display label for a tier: what the user set, or the default. */
export function tierLabel(tier: TierID, labels: Record<TierID, string> = DEFAULT_TIER_LABELS): string {
  return labels[tier] || DEFAULT_TIER_LABELS[tier]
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
  opencode: TierModel
  commandcode: TierModel
}

export type TierTable = Record<TierID, Record<StrengthID, TierSlot>>

export const DEFAULT_OPENCODE_MODEL = "deepseek-v4.1-flash"
export const DEFAULT_COMMANDCODE_MODEL = "deepseek/deepseek-v4.1-flash"

/** Every cell starts on the pair the user asked for, at the effort its position means. */
export function defaultTiers(): TierTable {
  const table = {} as TierTable
  for (const tier of TIER_IDS) {
    table[tier] = {} as Record<StrengthID, TierSlot>
    for (const strength of STRENGTH_IDS) {
      table[tier][strength] = {
        opencode: { id: DEFAULT_OPENCODE_MODEL, effort: STRENGTH_EFFORT[strength] },
        commandcode: { id: DEFAULT_COMMANDCODE_MODEL, effort: STRENGTH_EFFORT[strength] },
      }
    }
  }
  return table
}

export function isTierID(value: unknown): value is TierID {
  return typeof value === "string" && (TIER_IDS as readonly string[]).includes(value)
}

/**
 * Why one tier label is unacceptable, or undefined when it is fine.
 *
 * A label is display only, so it may be any language and any case. Two tiers sharing one would be
 * indistinguishable in the model selector, so that is the only shape rule.
 */
export function labelProblem(label: string, others: string[]): string | undefined {
  if (!label) return "is required"
  if (label.length > 40) return "must be at most 40 characters"
  if (others.includes(label)) return "is already used by another tier"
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
 * The keys were renamed once, so a file written before that is read by its old keys and produces
 * the shipped ones.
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
      // v3 stored the halves as `go` and `cc`; an old file keeps loading.
      const opencode = readTierModel(slot.opencode ?? slot.go, STRENGTH_EFFORT[strength])
      const commandcode = readTierModel(slot.commandcode ?? slot.cc, STRENGTH_EFFORT[strength])
      if (!opencode || !commandcode) return undefined
      row[strength] = { opencode, commandcode }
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
  if (slot.opencode.id) order.push("opencode")
  if (slot.commandcode.id) order.push("commandcode")
  return order
}

/** The mapped half for one upstream, or undefined when that upstream is off for the cell. */
export function tierModelFor(slot: TierSlot, upstream: UpstreamID): TierModel | undefined {
  const model = upstream === "opencode" ? slot.opencode : slot.commandcode
  return model.id ? model : undefined
}
