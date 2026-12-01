/**
 * The model list a client sees. It is built here, never forwarded from an upstream: the whole
 * point of the gateway is that a client asks for `breeze` and does not learn which vendor model
 * actually answered, so the upstream's own list would leak exactly what the IR hides.
 *
 * Which tiers appear is decided by `visibility.ts`; this module only renders the answer.
 * An upstream model is reachable by name through `/inference/*`, an internal path.
 */
import { DEFAULT_TIER_NAMES, tierLabel, type TierID } from "./tiers"

/** One entry per visible tier, in the shape the OpenAI models endpoint returns. */
export function openAIModelList(
  ids: readonly TierID[],
  names: Record<TierID, string> = DEFAULT_TIER_NAMES,
): Record<string, unknown> {
  return {
    object: "list",
    data: ids.map((tier) => ({
      // The id is what a client sends back, so it is the configured name, not the internal key.
      id: names[tier],
      object: "model",
      created: 0,
      owned_by: "opencode-api-gateway",
      name: tierLabel(tier, names),
    })),
  }
}

/** The same tiers in the Anthropic shape, which nests them under `data` with a `type`. */
export function anthropicModelList(
  ids: readonly TierID[],
  names: Record<TierID, string> = DEFAULT_TIER_NAMES,
): Record<string, unknown> {
  return {
    data: ids.map((tier) => ({
      id: names[tier],
      type: "model",
      display_name: tierLabel(tier, names),
      created_at: "1970-01-01T00:00:00Z",
    })),
    has_more: false,
    first_id: ids[0] ? names[ids[0]] : null,
    last_id: ids.length ? names[ids[ids.length - 1]!] : null,
  }
}

/** A single tier by its configured name, or undefined when the name is not one of ours. */
export function openAIModel(
  name: string,
  ids: readonly TierID[],
  names: Record<TierID, string> = DEFAULT_TIER_NAMES,
): Record<string, unknown> | undefined {
  const tier = ids.find((candidate) => names[candidate] === name)
  if (!tier) return undefined
  return { id: name, object: "model", created: 0, owned_by: "opencode-api-gateway", name: tierLabel(tier, names) }
}

export function anthropicModel(
  name: string,
  ids: readonly TierID[],
  names: Record<TierID, string> = DEFAULT_TIER_NAMES,
): Record<string, unknown> | undefined {
  const tier = ids.find((candidate) => names[candidate] === name)
  if (!tier) return undefined
  return { id: name, type: "model", display_name: tierLabel(tier, names), created_at: "1970-01-01T00:00:00Z" }
}

export type ModelListShape = "openai" | "anthropic"

/** Everything one models request needs, so the handler stays a transport. */
export interface ModelListInput {
  shape: ModelListShape
  /** The `{id}` path segment, or undefined for the list. */
  id?: string
  ids: readonly TierID[]
}

export function modelListResponse(
  input: ModelListInput,
  names: Record<TierID, string> = DEFAULT_TIER_NAMES,
): Record<string, unknown> | undefined {
  if (input.id) {
    return input.shape === "openai" ? openAIModel(input.id, input.ids, names) : anthropicModel(input.id, input.ids, names)
  }
  return input.shape === "openai" ? openAIModelList(input.ids, names) : anthropicModelList(input.ids, names)
}
