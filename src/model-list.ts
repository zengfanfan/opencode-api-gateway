/**
 * The model list a client sees. It is built here, never forwarded from an upstream: the whole
 * point of the gateway is that a client asks for `breeze` and does not learn which vendor model
 * actually answered, so the upstream's own list would leak exactly what the IR hides.
 *
 * Which tiers appear is decided by `visibility.ts`; this module only renders the answer.
 * An upstream model is reachable by name through `/inference/*`, an internal path.
 */
import { TIER_LABELS, type TierID } from "./tiers"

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
