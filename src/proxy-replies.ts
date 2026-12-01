/**
 * The fixed replies the proxy hands back when it cannot forward a request, kept apart from the
 * forwarding logic so each can be read (and changed) on its own.
 */
import type { Pool } from "./pool"
import { jsonResponse } from "./security"
import { UPSTREAM_IDS, UPSTREAM_LABELS, type UpstreamID } from "./upstream-id"
import type { ProxyDeps } from "./proxy"

export function noKeyResponse(selection: ReturnType<Pool["select"]>, upstream: UpstreamID): Response {
  if (selection.kind === "limited") return limitedResponse(selection.retryAfterSeconds, upstream)
  return jsonResponse(
    { error: { type: "NoUsableKey", message: `No usable ${UPSTREAM_LABELS[upstream]} key. Open the gateway page to add one.` } },
    503,
  )
}

export function limitedResponse(seconds: number, upstream: UpstreamID = "opencode"): Response {
  return jsonResponse(
    { error: { type: "AllKeysLimited", message: `All ${UPSTREAM_LABELS[upstream]} keys are rate limited` } },
    429,
    { "retry-after": String(Math.max(1, Math.min(3600, Math.floor(seconds)))) },
  )
}

/**
 * Names only the pools that actually reported themselves limited. A cell can map one upstream, and
 * telling the caller both are out when one has no key at all sends them looking for the wrong fix.
 */
export function limitedFor(upstreams: readonly UpstreamID[], seconds: number): Response {
  const unique = [...new Set(upstreams)]
  const names = unique.length ? unique : UPSTREAM_IDS
  const labels = names.map((upstream) => UPSTREAM_LABELS[upstream]).join(" and ")
  return jsonResponse(
    { error: { type: "AllKeysLimited", message: `All ${labels} keys are rate limited` } },
    429,
    { "retry-after": String(Math.max(1, Math.min(3600, Math.floor(seconds)))) },
  )
}

export function unauthorized(deps: ProxyDeps, placeholder = false): Response {
  return jsonResponse(
    {
      error: {
        type: "Unauthorized",
        message: placeholder
          ? "Use the gateway client key, not the provider placeholder. Open the gateway page to copy it."
          : "Missing or invalid gateway client key",
      },
    },
    401,
  )
}
