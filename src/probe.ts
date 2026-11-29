import type { Store } from "./store"

export interface ProbeResult {
  reuse: boolean
  reason?: string
}

/** Confirms the process holding the port is a compatible gateway with the same store. */
export async function probeGateway(port: number, store: Store): Promise<ProbeResult> {
  const deadline = Date.now() + 2_000
  while (true) {
    let response: Response
    try {
      response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) })
    } catch {
      // A starting gateway can hold the port while it blocks on its first store open.
      if (Date.now() < deadline) {
        await Bun.sleep(200)
        continue
      }
      return { reuse: false, reason: "opencode-api-gateway: cannot reach the gateway on this port" }
    }
    if (!response.ok) return { reuse: false, reason: "opencode-api-gateway: port is occupied by another process" }
    let body: Record<string, unknown>
    try {
      body = (await response.json()) as Record<string, unknown>
    } catch {
      return { reuse: false, reason: "opencode-api-gateway: port is occupied by another service" }
    }
    if (body.service !== "opencode-api-gateway") {
      return { reuse: false, reason: "opencode-api-gateway: port is occupied by another service" }
    }
    if (!body.clientKeyHash) {
      if (body.initializing === true && Date.now() < deadline) {
        await Bun.sleep(200)
        continue
      }
      return { reuse: false, reason: "opencode-api-gateway: the gateway on this port is not ready" }
    }
    if (!store.available) store.open()
    if (!store.available) {
      return { reuse: false, reason: "opencode-api-gateway: the local store is unavailable, cannot verify the gateway" }
    }
    if (body.clientKeyHash === store.clientKeyHash && body.dataFileHash === store.key) return { reuse: true }
    return { reuse: false, reason: "opencode-api-gateway: the port is used by a different gateway store" }
  }
}

/** Does something already accept connections on this local port? */
export async function portHasListener(port: number): Promise<boolean> {
  try {
    const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response(null) })
    await server.stop(true)
    return false
  } catch (error) {
    // Any failure to bind means the port is not available to us, whatever the reason.
    return isAddressInUse(error) ? true : Boolean(error)
  }
}

/**
 * The same error Bun raises for an in-process conflict. Windows lets a second process bind a port
 * that is already held, so the conflict has to be detected and reported in the shape the caller
 * already handles.
 */
export function addressInUse(port: number): Error {
  const error = new Error(`listen EADDRINUSE: address already in use 127.0.0.1:${port}`)
  return Object.assign(error, { code: "EADDRINUSE" })
}

export function isAddressInUse(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const code = (error as { code?: unknown }).code
  if (code === "EADDRINUSE") return true
  const message = error instanceof Error ? error.message : String(error)
  return message.includes("EADDRINUSE") || message.toLowerCase().includes("port is in use")
}
