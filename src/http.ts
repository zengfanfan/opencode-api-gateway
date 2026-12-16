import { timingSafeEqual } from "node:crypto"
import { html, js, css, visible } from "./client"
import { object, tiers, strengths, type State, type Format } from "./domain"
import { dispatch, problem } from "./dispatch"
import { fingerprint, fileID, type Service } from "./service"
import { version } from "../package.json"

const provider = "opencode-api-gateway"
const inference = new Map<string, Format>([
  ["/v1/chat/completions", "chat"], ["/v1/responses", "responses"], ["/anthropic/v1/messages", "messages"],
])
const assets = new Map([["/", [html, "text/html"]], ["/app.css", [css, "text/css"]], ["/app.js", [js, "text/javascript"]]])

function allowed(request: Request, port: number, path: string) {
  const host = request.headers.get("host")?.toLowerCase()
  if (host !== "127.0.0.1:" + port && host !== "localhost:" + port) return false
  const origin = request.headers.get("origin")
  if (origin && origin !== "http://" + host) return false
  const site = request.headers.get("sec-fetch-site")
  if (!site || site === "none" || site === "same-origin") return true
  return request.method === "GET" && path === "/" && request.headers.get("sec-fetch-mode") === "navigate"
    && request.headers.get("sec-fetch-dest") === "document"
}

function authorized(request: Request, secret: string) {
  const value = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ??
    request.headers.get("x-api-key") ?? request.headers.get("x-goog-api-key") ?? ""
  const a = Buffer.from(value)
  const b = Buffer.from(secret)
  return !!secret && a.length === b.length && timingSafeEqual(a, b)
}

async function readBody(request: Request, limit: number) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) return problem(415, "JSON required")
  if (Number(request.headers.get("content-length")) > limit) return problem(413, "Body too large")
  const chunks: Uint8Array[] = []
  let size = 0
  if (!request.body) return problem(400, "Missing body")
  for await (const chunk of request.body) {
    size += chunk.length
    if (size > limit) return problem(413, "Body too large")
    chunks.push(chunk)
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString())
  return object(body) ? body : problem(400, "Expected an object")
}

function models(state: State, service: Service, messages: boolean, selected?: string) {
  const ids = visible(state, service.catalog)
  const data = ids.map(id => messages
    ? { id, type: "model", display_name: state.tierLabels[id], created_at: new Date(0).toISOString() }
    : { id, object: "model", name: state.tierLabels[id], created: 0, owned_by: provider })
  if (selected) {
    const item = data.find(entry => entry.id === selected)
    return item ? Response.json(item) : problem(404, "Unknown model")
  }
  return Response.json(messages ? { data, has_more: false, first_id: ids[0] ?? null, last_id: ids.at(-1) ?? null }
    : { object: "list", data })
}

function events(service: Service, signal: AbortSignal) {
  let close = () => {}
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      let last = ""
      let ended = false
      const send = (value: string) => controller.enqueue(encoder.encode(value))
      function update(config: boolean) {
        if (config) send("event: config\ndata: {}\n\n")
        const data = service.state ? JSON.stringify(service.pool.snapshot(service.state.keys)) : ""
        if (data && data !== last) send("event: usage\ndata: " + data + "\n\n")
        last = data
      }
      const ping = setInterval(() => send(": keepalive\n\n"), 20000)
      close = () => {
        if (ended) return
        ended = true
        clearInterval(ping)
        service.listeners.delete(update)
        signal.removeEventListener("abort", close)
        if (controller.desiredSize !== null) controller.close()
      }
      service.listeners.add(update)
      signal.addEventListener("abort", close, { once: true })
      send(": connected\n\n")
      update(false)
    },
    cancel() { close() },
  })
  return new Response(stream, { headers: { "content-type": "text/event-stream" } })
}

async function route(request: Request, port: number, service: Service) {
  const path = new URL(request.url).pathname
  const method = request.method
  if (!allowed(request, port, path)) return problem(403, "Local requests only")
  if (/%2f|%5c|%2e|%00|\/\/|\\/i.test(path)) return problem(400, "Invalid path")
  const asset = assets.get(path)
  if (asset && method === "GET") {
    return new Response(asset[0], { headers: {
      "content-type": asset[1] + "; charset=utf-8",
      "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    } })
  }
  const { state, pool, settings } = service
  const store = { available: !!state, writable: !!state }
  const dataFileHash = fileID(settings.dataFile)
  if (method === "GET" && path === "/health") {
    const snapshot = pool.snapshot(state?.keys ?? [])
    return Response.json({ ok: !!state, service: provider, version, port, store, dataFileHash,
      keys: snapshot.keys.length, updatedAt: snapshot.updatedAt, initializing: false,
      available: snapshot.keys.filter(k => k.status === "ok" || k.status === "unknown").length,
      clientKeyHash: state && fingerprint(state.clientKey), clientKeySource: "file" })
  }
  if (method === "GET" && path === "/admin/config") {
    const base = "http://127.0.0.1:" + port
    return Response.json({ version, port, store, dataFileHash, dataFile: settings.dataFile, providerID: provider,
      clientKey: state?.clientKey, tiers: state?.tiers, tierLabels: state?.tierLabels, catalog: service.catalog,
      tierMeta: {
        tiers: tiers.map(id => ({ id, label: state?.tierLabels[id] })),
        strengths: strengths.map(id => ({ id, label: id[0]!.toUpperCase() + id.slice(1),
          effort: { low: "low", medium: "high", high: "max" }[id] })),
      },
      baseURLs: { openai: base + "/v1", anthropic: base + "/anthropic/v1" },
      gateway: { owner: true, warnings: settings.warnings, effective: settings } })
  }
  if (method === "GET" && path === "/admin/observations") return Response.json(service.shared())
  if (method === "GET" && path === "/events") return events(service, request.signal)
  if (path.startsWith("/admin/") && ["POST", "PATCH", "DELETE"].includes(method)) {
    const body = method === "DELETE" && !request.body ? {} : await readBody(request, 16384)
    if (body instanceof Response) return body
    const result = await service.change(method, path, body)
    return service.state ? Response.json(result.body, { status: result.status }) : problem(503, "Storage unavailable")
  }
  const list = /^\/(anthropic\/)?v1\/models(?:\/([^/]+))?$/.exec(path)
  const format = inference.get(path)
  if (!format && !list && path !== "/usage") return problem(404, "Unknown route")
  if (!state) return problem(503, "Storage unavailable")
  if (path === "/usage" && method === "GET") return Response.json(pool.snapshot(state.keys))
  if (!authorized(request, state.clientKey)) return problem(401, "Invalid client key")
  if (list && method === "GET") return models(state, service, !!list[1], list[2])
  if (!format || method !== "POST") return problem(405, "Unsupported method")
  const body = await readBody(request, 32 * 1024 * 1024)
  if (body instanceof Response) return body
  const result = await dispatch(request, body, format, {
    state, pool, settings, catalog: service.catalog, transport: service.transport,
    billing: (key, source) => service.billing(key, source),
  })
  service.publish(false)
  return result
}

export async function handle(request: Request, port: number, service: Service) {
  try {
    const response = await route(request, port, service)
    response.headers.set("cache-control", "no-store")
    response.headers.set("x-content-type-options", "nosniff")
    response.headers.set("referrer-policy", "no-referrer")
    return response
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof URIError) return problem(400, "Invalid request")
    if (error instanceof Error && "status" in error && typeof error.status === "number") {
      return problem(error.status, error.message)
    }
    return problem(500, "Gateway operation failed")
  }
}
