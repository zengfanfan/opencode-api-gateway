import type { Protocol } from "./protocols"
import { upstreamOrigin } from "./test-upstream"
import type { UpstreamID } from "./upstream-id"

export interface ProxyTarget {
  path: string
  search: string
}

export interface Route {
  upstream: UpstreamID
  protocol: Protocol
  /** Path sent to the real upstream origin. */
  path: string
  search: string
}

const OPENCODE_ROUTES = [
  ["/inference/go/openai/v1", "/inference/go/openai/v1", "openai"],
  ["/inference/go/anthropic/v1", "/inference/go/anthropic/v1", "anthropic"],
  ["/inference/go/google/v1beta", "/inference/go/google/v1beta", "google"],
] as const satisfies readonly (readonly [string, string, Protocol])[]

// CommandCode exposes one models endpoint, but both protocol bases are valid client bases.
const COMMANDCODE_ROUTES = [
  { local: "/inference/commandcode/openai/v1/chat/completions", protocol: "openai", path: "/provider/v1/chat/completions" },
  { local: "/inference/commandcode/openai/v1/models", protocol: "openai", path: "/provider/v1/models" },
  { local: "/inference/commandcode/anthropic/v1/messages", protocol: "anthropic", path: "/provider/v1/messages" },
  { local: "/inference/commandcode/anthropic/v1/models", protocol: "anthropic", path: "/provider/v1/models" },
] as const satisfies readonly { local: string; protocol: Protocol; path: string }[]

// One public URL set: the three endpoints a client may use. Gemini is not among them (the entry
// lives on only as the internal `/inference/go/google/v1beta` path, which is not client-facing).
const UNIFIED = [
  { base: "/v1", opencodeBase: "/inference/go/openai/v1", protocol: "openai" },
  { base: "/anthropic/v1", opencodeBase: "/inference/go/anthropic/v1", protocol: "anthropic" },
] as const satisfies readonly { base: string; opencodeBase: string; protocol: Protocol }[]

export function routeFor(localPath: string, search: string, model?: string): Route | undefined {
  for (const item of COMMANDCODE_ROUTES) {
    if (localPath === item.local) return { upstream: "commandcode", protocol: item.protocol, path: item.path, search }
  }
  if (localPath === "/inference/go/v1/models") {
    return { upstream: "opencode", protocol: "openai", path: "/inference/go/openai/v1/models", search }
  }
  for (const item of UNIFIED) {
    if (localPath !== item.base && !localPath.startsWith(`${item.base}/`)) continue
    const suffix = localPath.slice(item.base.length)
    if (isCommandcodeModel(model)) {
      if (item.protocol === "google") return undefined
      if (item.protocol === "openai" && suffix !== "/chat/completions") return undefined
      if (item.protocol === "anthropic" && suffix !== "/messages" && suffix !== "/models") return undefined
      return {
        upstream: "commandcode",
        protocol: item.protocol,
        path: `/provider/v1${suffix}`,
        search,
      }
    }
    return { upstream: "opencode", protocol: item.protocol, path: item.opencodeBase + suffix, search }
  }
  for (const [from, to, protocol] of OPENCODE_ROUTES) {
    if (localPath === from) return { upstream: "opencode", protocol, path: to, search }
    if (localPath.startsWith(`${from}/`)) return { upstream: "opencode", protocol, path: to + localPath.slice(from.length), search }
  }
  return undefined
}

export function isProxyPath(localPath: string): boolean {
  return routeFor(localPath, "") !== undefined
}

export function protocolFor(localPath: string): Protocol {
  return routeFor(localPath, "")?.protocol ?? "unknown"
}

export function originFor(route: Route): string {
  return upstreamOrigin(route.upstream)
}

export function authHeaders(upstream: UpstreamID, protocol: Protocol, key: string): Record<string, string> {
  // CommandCode accepts Bearer on every route, including Anthropic /messages.
  if (upstream === "commandcode") return { authorization: `Bearer ${key}` }
  if (protocol === "anthropic") return { "x-api-key": key }
  if (protocol === "google") return { "x-goog-api-key": key }
  return { authorization: `Bearer ${key}` }
}

export const COMMANDCODE_MODEL_PREFIX = "commandcode-"

export function isCommandcodeModel(model: string | undefined): boolean {
  return model?.startsWith(COMMANDCODE_MODEL_PREFIX) ?? false
}

/**
 * The endpoint a shape is served on. CommandCode publishes per model which endpoints it accepts,
 * and refuses a model on any other one; `commandcodeProtocolFor` reads that list, and this maps the chosen
 * shape to its path.
 */
export function commandcodeEndpointFor(protocol: Protocol): string | undefined {
  if (protocol === "anthropic") return "/provider/v1/messages"
  if (protocol === "openai") return "/provider/v1/chat/completions"
  return undefined
}

/** The protocol a CommandCode model must be called with, from its catalog entry. */
export function commandcodeProtocolFor(endpoints: readonly string[]): "anthropic" | "openai" | undefined {
  if (endpoints.includes("/messages")) return "anthropic"
  if (endpoints.includes("/chat/completions")) return "openai"
  return undefined
}
