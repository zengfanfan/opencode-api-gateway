/**
 * The model list a client sees. It is built here, never forwarded from an upstream: the whole
 * point of the gateway is that a client asks for `opus` and does not learn which vendor model
 * actually answered, so the upstream's own list would leak exactly what the IR hides.
 *
 * Only the tiers are exposed. An upstream model is reachable by name through `/inference/*`,
 * which is an internal path, not a client-visible one.
 */
import { TIER_DISPLAY, TIER_LABELS, STRENGTH_IDS, type TierID, type TierTable } from "./tiers"

/**
 * The tiers a client may currently use, in display order (cheapest first).
 *
 * A tier is visible when it has a model configured: the requirement hides what cannot be used,
 * and a half-configured tier still works through its other strength. A tier whose every mapped
 * model lost its declared API type is hidden by the caller, which is the only place that knows
 * the catalogs.
 */
export function visibleTiers(tiers: TierTable, usable: (tier: TierID) => boolean): TierID[] {
  return TIER_DISPLAY.filter((tier) => hasAnyModel(tiers, tier) && usable(tier))
}

/**
 * A tier with nothing configured is hidden; the requirement's other hiding rule (every mapped
 * model lost its declared API type) is applied by the caller through `usable`, which needs the
 * catalogs. Keeping the two apart means a plain "no model saved" tier is hidden even while the
 * catalogs are still loading.
 */
function hasAnyModel(tiers: TierTable, tier: TierID): boolean {
  return STRENGTH_IDS.some((strength) => tiers[tier][strength].go.id !== null || tiers[tier][strength].cc.id !== null)
}

/** One entry per visible tier, in the shape the OpenAI models endpoint returns. */
export function openAIModelList(ids: readonly TierID[]): Record<string, unknown> {
  return {
    object: "list",
    data: ids.map((tier) => ({
      id: tier,
      object: "model",
      created: 0,
      owned_by: "opencode-api-gateway",
      name: TIER_LABELS[tier],
    })),
  }
}

/** The same tiers in the Anthropic shape, which nests them under `data` with a `type`. */
export function anthropicModelList(ids: readonly TierID[]): Record<string, unknown> {
  return {
    data: ids.map((tier) => ({
      id: tier,
      type: "model",
      display_name: TIER_LABELS[tier],
      created_at: "1970-01-01T00:00:00Z",
    })),
    has_more: false,
    first_id: ids[0] ?? null,
    last_id: ids[ids.length - 1] ?? null,
  }
}

/** A single tier, or undefined for anything else so the caller can answer 404 without a lookup. */
export function openAIModel(id: string, ids: readonly TierID[]): Record<string, unknown> | undefined {
  if (!(ids as readonly string[]).includes(id)) return undefined
  return { id, object: "model", created: 0, owned_by: "opencode-api-gateway", name: TIER_LABELS[id as TierID] }
}

export function anthropicModel(id: string, ids: readonly TierID[]): Record<string, unknown> | undefined {
  if (!(ids as readonly string[]).includes(id)) return undefined
  return { id, type: "model", display_name: TIER_LABELS[id as TierID], created_at: "1970-01-01T00:00:00Z" }
}

/** The effort values one tier offers, for the page's dropdown. Empty means "takes none". */
export function effortsOfTier(tiers: TierTable, tier: TierID): string[] {
  const seen = new Set<string>()
  for (const strength of STRENGTH_IDS) {
    for (const model of [tiers[tier][strength].go, tiers[tier][strength].cc]) {
      if (model.effort) seen.add(model.effort)
    }
  }
  return [...seen]
}

export type ModelListShape = "openai" | "anthropic"

/** Everything one models request needs, so the handler stays a transport. */
export interface ModelListInput {
  shape: ModelListShape
  /** The `{id}` path segment, or undefined for the list. */
  id?: string
  ids: readonly TierID[]
}

export function modelListResponse(input: ModelListInput): Record<string, unknown> | undefined {
  if (input.id) {
    return input.shape === "openai" ? openAIModel(input.id, input.ids) : anthropicModel(input.id, input.ids)
  }
  return input.shape === "openai" ? openAIModelList(input.ids) : anthropicModelList(input.ids)
}
