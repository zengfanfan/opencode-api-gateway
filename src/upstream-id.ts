export type UpstreamID = "opencode" | "commandcode"

export const UPSTREAM_IDS: readonly UpstreamID[] = ["opencode", "commandcode"]

/**
 * The two inference hosts: `opencode` is opencode.ai, `commandcode` is commandcode.ai. The id names
 * the product that serves the request; a subscription plan is not a host.
 */
export const UPSTREAM_LABELS: Record<UpstreamID, string> = {
  opencode: "opencode.ai",
  commandcode: "commandcode.ai",
}

export function isUpstreamID(value: unknown): value is UpstreamID {
  return value === "opencode" || value === "commandcode"
}
