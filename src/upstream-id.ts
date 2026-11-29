export type UpstreamID = "go" | "cc"

export const UPSTREAM_IDS: readonly UpstreamID[] = ["go", "cc"]

/**
 * Two inference hosts, named by their own origin. "OpenCode Go" would be wrong: it is a plan, and
 * the models behind `opencode.ai` are not necessarily served by that plan. Hostnames are factual,
 * and they read as peers instead of mixing a subscription name with a product name.
 */
export const UPSTREAM_LABELS: Record<UpstreamID, string> = {
  go: "opencode.ai",
  cc: "commandcode.ai",
}

export function isUpstreamID(value: unknown): value is UpstreamID {
  return value === "go" || value === "cc"
}
