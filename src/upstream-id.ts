export type UpstreamID = "opencode" | "commandcode"

export const UPSTREAM_IDS: readonly UpstreamID[] = ["opencode", "commandcode"]

/**
 * Two inference hosts, named after the product that runs them. `opencode.ai` is the OpenCode host;
 * `commandcode.ai` is the CommandCode host. Neither is named after a subscription plan: `Go` is a
 * plan both companies sell, so it says nothing about which host a request goes to.
 */
export const UPSTREAM_LABELS: Record<UpstreamID, string> = {
  opencode: "opencode.ai",
  commandcode: "commandcode.ai",
}

export function isUpstreamID(value: unknown): value is UpstreamID {
  return value === "opencode" || value === "commandcode"
}
