import { AUTH_HEADERS } from "./protocols"
import { authHeaders, originFor, type Route } from "./routing"

export interface BuildRequestInput {
  request: Request
  route: Route
  key: string
  workspaceID?: string
  body: Uint8Array
  orgHeader?: boolean
  signal: AbortSignal
}

const SKIP_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "cookie",
  "origin",
  "referer",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
])

export function buildUpstreamRequest(input: BuildRequestInput): Request {
  const url = new URL(input.route.path + filteredSearch(input.route.search), originFor(input.route))
  const headers = new Headers()
  for (const [name, value] of input.request.headers) {
    const lower = name.toLowerCase()
    if (SKIP_HEADERS.has(lower)) continue
    if (AUTH_HEADERS.includes(lower)) continue
    // These carry OpenCode's own routing identity. They belong to the OpenCode upstream only; a
    // third-party upstream must never learn a local session id.
    if (input.route.upstream !== "opencode" && lower.startsWith("x-opencode-")) continue
    if (lower.startsWith("sec-fetch-") || lower.startsWith("sec-ch-")) continue
    headers.set(name, value)
  }
  for (const [name, value] of Object.entries(authHeaders(input.route.upstream, input.route.protocol, input.key))) {
    headers.set(name, value)
  }
  // These headers carry OpenCode routing identity. CommandCode must never receive them.
  if (input.route.upstream === "opencode") {
    if (input.orgHeader && input.workspaceID) headers.set("x-opencode-org-id", input.workspaceID)
    const session =
      headers.get("x-opencode-session") || headers.get("x-opencode-session-id") || headers.get("x-session-id")
    headers.set("x-opencode-session", session || crypto.randomUUID())
  }
  const method = input.request.method
  const body = method === "GET" || method === "HEAD" ? undefined : input.body.length ? input.body : undefined
  return new Request(url.toString(), { method, headers, body, redirect: "manual", signal: input.signal })
}

export function filteredSearch(search: string): string {
  if (!search) return ""
  const params = new URLSearchParams(search)
  for (const key of [...params.keys()]) {
    if (key.toLowerCase() === "key" || key.toLowerCase() === "api_key") params.delete(key)
  }
  const value = params.toString()
  return value ? `?${value}` : ""
}

export async function readLimited(response: Response, maxBytes = 64 * 1024): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        break
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return concat(chunks, total)
}

export function concat(chunks: readonly Uint8Array[], total?: number): Uint8Array {
  const size = total ?? chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const output = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}

export function responseHeaders(response: Response, extra?: Record<string, string>): Headers {
  const headers = new Headers()
  const contentType = response.headers.get("content-type")
  if (contentType) headers.set("content-type", contentType)
  headers.set("cache-control", "no-store")
  headers.set("x-content-type-options", "nosniff")
  for (const [name, value] of Object.entries(extra ?? {})) headers.set(name, value)
  return headers
}
