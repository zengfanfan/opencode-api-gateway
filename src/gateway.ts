import { handleAdmin, type AdminContext } from "./admin"
import { logFailure } from "./log"
import { isProxyPath, type ProxyTarget } from "./routing"
import {
  HttpError,
  assertLocalRequest,
  errorResponse,
  jsonResponse,
  rawRequestPath,
  safePath,
  securityHeaders,
} from "./security"

export interface GatewayOptions {
  port: number
  admin: AdminContext
  proxy(request: Request, target: ProxyTarget): Promise<Response>
}

export class Gateway {
  readonly server: Bun.Server<unknown>
  private readonly options: GatewayOptions

  constructor(options: GatewayOptions) {
    this.options = options
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: options.port,
      development: false,
      idleTimeout: 0,
      maxRequestBodySize: 64 * 1024 * 1024,
      fetch: async (request, server) => {
        try {
          const url = new URL(request.url)
          assertLocalRequest(request, server.port ?? options.port)
          const path = safePath(rawRequestPath(request.url))
          const target = { path, search: url.search }
          if (isProxyPath(target.path)) {
            server.timeout(request, 0)
            if (request.method === "OPTIONS") {
              return new Response(null, {
                status: 204,
                headers: {
                  allow: "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS",
                  "cache-control": "no-store",
                },
              })
            }
            return await options.proxy(request, target)
          }
          const response = await handleAdmin(request, url, options.admin)
          if (response) return response
          throw new HttpError(404, "NotFound", "Not found")
        } catch (error) {
          if (error instanceof HttpError) return errorResponse(error)
          // Without this the request just becomes a bare "Internal error" with no trace.
          logFailure("request", error, [options.admin.store?.clientKey ?? ""])
          return jsonResponse({ error: { type: "InternalError", message: "Internal error" } }, 500)
        }
      },
      error: (cause) => {
        logFailure("server", cause)
        const headers = securityHeaders("application/json; charset=utf-8")
        return Response.json({ error: { type: "InternalError", message: "Internal error" } }, { status: 500, headers })
      },
    })
  }

  get port(): number {
    return this.server.port ?? this.options.port
  }

  /**
   * Swaps in the handlers of a freshly loaded plugin module.
   *
   * The listening socket and its connections belong to this object, and `fetch` reads
   * `options.admin` / `options.proxy` on every request, so a plugin reload takes effect without
   * dropping the port — which is the only way a page edit can be seen before a process restart.
   */
  update(admin: AdminContext, proxy: (request: Request, target: ProxyTarget) => Promise<Response>): void {
    this.options.admin = admin
    this.options.proxy = proxy
  }

  async stop(force = false): Promise<void> {
    await this.server.stop(force)
  }
}
