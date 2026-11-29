export class HttpError extends Error {
  readonly status: number
  readonly type: string
  readonly details?: Record<string, unknown>

  constructor(status: number, type: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = "HttpError"
    this.status = status
    this.type = type
    this.details = details
  }
}

export const PAGE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

export function assertLocalRequest(request: Request, port: number): void {
  const host = (request.headers.get("host") ?? "").toLowerCase().replace(/\.$/, "")
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`])
  if (!hosts.has(host)) throw new HttpError(403, "Forbidden", "Host is not allowed")

  const origin = request.headers.get("origin")
  if (origin) {
    const normalized = origin.toLowerCase().replace(/\/$/, "")
    if (normalized !== `http://127.0.0.1:${port}` && normalized !== `http://localhost:${port}`) {
      throw new HttpError(403, "Forbidden", "Origin is not allowed")
    }
  }

  const site = request.headers.get("sec-fetch-site")
  if (site === "cross-site" || site === "same-site") {
    const url = new URL(request.url)
    const navigate =
      site === "cross-site" &&
      request.method === "GET" &&
      request.headers.get("sec-fetch-mode") === "navigate" &&
      request.headers.get("sec-fetch-dest") === "document" &&
      url.pathname === "/"
    if (!navigate) throw new HttpError(403, "Forbidden", "Cross-site request is not allowed")
  }
}

export async function requireJson(request: Request, maxBytes = 16 * 1024): Promise<unknown> {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase()
  if (!contentType.startsWith("application/json")) {
    throw new HttpError(415, "UnsupportedMediaType", "Content-Type must be application/json")
  }
  const declared = Number(request.headers.get("content-length") ?? "0")
  if (Number.isFinite(declared) && declared > maxBytes) throw new HttpError(413, "PayloadTooLarge", "Request body is too large")
  const text = await request.text()
  if (Buffer.byteLength(text) > maxBytes) throw new HttpError(413, "PayloadTooLarge", "Request body is too large")
  if (!text.trim()) throw new HttpError(400, "InvalidRequest", "Request body is empty")
  try {
    return JSON.parse(text)
  } catch {
    throw new HttpError(400, "InvalidRequest", "Request body is not valid JSON")
  }
}

const BAD_PATH = /(^|[\\/])\.\.([\\/]|$)|%2e|%2f|\\|\u0000/i

export function safePath(rawPath: string): string {
  if (BAD_PATH.test(rawPath)) throw new HttpError(400, "InvalidPath", "Path is not allowed")
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPath)
  } catch {
    throw new HttpError(400, "InvalidPath", "Path encoding is invalid")
  }
  if (BAD_PATH.test(decoded)) throw new HttpError(400, "InvalidPath", "Path is not allowed")
  if (decoded.includes("//")) throw new HttpError(400, "InvalidPath", "Path is not allowed")
  return decoded
}

export function rawRequestPath(requestUrl: string): string {
  const scheme = requestUrl.indexOf("://")
  const start = requestUrl.indexOf("/", scheme < 0 ? 0 : scheme + 3)
  if (start < 0) return "/"
  const query = requestUrl.indexOf("?", start)
  return query < 0 ? requestUrl.slice(start) : requestUrl.slice(start, query)
}

export function securityHeaders(contentType: string, page = false): Headers {
  const headers = new Headers({
    "content-type": contentType,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
  })
  if (page) headers.set("content-security-policy", PAGE_CSP)
  return headers
}

export function jsonResponse(value: unknown, status = 200, extra?: Headers | Record<string, string>): Response {
  const headers = securityHeaders("application/json; charset=utf-8")
  if (extra) new Headers(extra).forEach((item, key) => headers.set(key, item))
  return Response.json(value, { status, headers })
}

export function errorResponse(error: HttpError): Response {
  return jsonResponse({ error: { type: error.type, message: error.message, ...(error.details ?? {}) } }, error.status)
}
