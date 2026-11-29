import type { SessionHttpRequest } from "@opencode/plugin/promise/session"
import type { Store } from "./store"
import { AUTH_HEADERS } from "./protocols"
import { authHeaders, routeFor } from "./routing"

export interface ClientKeyDeps {
  activePort(): number | undefined
  activeStoreKey(): string | undefined
  store(key: string | undefined): Store | undefined
}

export function createClientKeyHook(deps: ClientKeyDeps) {
  return (event: SessionHttpRequest): void => {
    const port = deps.activePort()
    if (port === undefined) return
    let url: URL
    try {
      url = new URL(event.request.url)
    } catch {
      return
    }
    if (url.origin !== `http://127.0.0.1:${port}`) return
    // The hook cannot receive the Gateway's Route, so it calls the same routeFor table.
    const route = routeFor(url.pathname, url.search)
    if (!route) return
    const store = deps.store(deps.activeStoreKey())
    const clientKey = store?.available ? store.clientKey : null
    if (!clientKey) return
    const headers = event.request.headers
    for (const name of AUTH_HEADERS) headers.delete(name)
    for (const [name, value] of Object.entries(authHeaders(route.upstream, route.protocol, clientKey))) {
      headers.set(name, value)
    }
  }
}
