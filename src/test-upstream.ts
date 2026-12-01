import type { UpstreamID } from "./upstream-id"

const DEFAULT_ORIGINS: Record<UpstreamID, string> = {
  opencode: "https://opencode.ai",
  commandcode: "https://api.commandcode.ai",
}

const TEST_ENV: Record<UpstreamID, string> = {
  opencode: "OPENCODE_API_GATEWAY_TEST_UPSTREAM",
  commandcode: "OPENCODE_API_GATEWAY_TEST_UPSTREAM_CC",
}

// Test-only upstream override for the real OpenCode e2e. It stays off unless the test flag is set,
// so a normal install can never be pointed at another host.
export function upstreamOrigin(upstream: UpstreamID = "opencode"): string {
  const fallback = DEFAULT_ORIGINS[upstream]
  if (process.env.OPENCODE_API_GATEWAY_TEST !== "1") return fallback
  const value = process.env[TEST_ENV[upstream]]
  if (!value) return fallback
  try {
    const url = new URL(value)
    if (url.protocol !== "http:" && url.protocol !== "https:") return fallback
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return fallback
    return url.origin
  } catch {
    return fallback
  }
}
