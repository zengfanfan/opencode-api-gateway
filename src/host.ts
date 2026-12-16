import type { Context } from "@opencode/plugin/promise/plugin"
import { register } from "./client"
import type { Json, Transport } from "./domain"
import { handle } from "./http"
import { Service, fileID, fingerprint } from "./service"
import { settings, type Settings } from "./settings"

type Listener = {
  port: number
  service: Service
  server?: ReturnType<typeof Bun.serve>
  watchers: number
  timer?: ReturnType<typeof setInterval>
  checking?: boolean
  closed: boolean
  generation: symbol
}

type Registry = {
  ports: Map<number, Listener>
  queue: Promise<void>
}

const generation = Symbol()
const registryKey = Symbol.for("opencode-api-gateway.runtime.1")
const scope = globalThis as typeof globalThis & { [registryKey]?: Registry }
const registry = scope[registryKey] ??= { ports: new Map<number, Listener>(), queue: Promise.resolve() }

// Multiple locations may load at the same time. Serialize only ownership transitions.
function exclusive<T>(work: () => Promise<T>) {
  const result = registry.queue.then(work)
  registry.queue = result.then(() => {}, () => {})
  return result
}

const network: Transport = (url, init) => {
  const target = new URL(url)
  if (!["https://opencode.ai", "https://api.commandcode.ai"].includes(target.origin)) throw new Error("Invalid origin")
  return fetch(target, { ...init, redirect: "error" })
}

function listen(item: Listener) {
  try {
    item.server = Bun.serve({
      hostname: "127.0.0.1", port: item.port, idleTimeout: 0,
      fetch: request => handle(request, item.port, item.service),
      error: () => new Response("Gateway unavailable", { status: 503 }),
    })
    item.service.start(true)
    return true
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EADDRINUSE") throw error
    return false
  }
}

async function compatible(item: Listener) {
  const state = item.service.state
  if (!state) return false
  try {
    const result = await fetch("http://127.0.0.1:" + item.port + "/health", {
      signal: AbortSignal.timeout(1000), redirect: "error",
    })
    const data = await result.json() as Json
    return result.ok && data.service === "opencode-api-gateway" &&
      data.clientKeyHash === fingerprint(state.clientKey) && data.dataFileHash === fileID(item.service.settings.dataFile)
  } catch {
    return false
  }
}

async function watch(item: Listener) {
  if (item.closed || item.checking) return
  item.checking = true
  try {
    if (await compatible(item) || item.closed) return
    if (listen(item)) clearInterval(item.timer)
  } finally {
    item.checking = false
  }
}

async function close(item: Listener) {
  if (item.closed) return
  item.closed = true
  clearInterval(item.timer)
  registry.ports.delete(item.port)
  item.service.stop()
  await item.server?.stop(true)
}

async function open(config: Settings, transport: Transport) {
  const existing = registry.ports.get(config.port)
  const id = fileID(config.dataFile)
  if (existing) {
    if (fileID(existing.service.settings.dataFile) !== id) throw new Error("Gateway port uses a different data file")
    if (existing.generation === generation && JSON.stringify(config) === JSON.stringify(existing.service.settings)) {
      existing.watchers++
      return existing
    }
    await close(existing)
  }
  const service = new Service(config, transport)
  const listener: Listener = { port: config.port, watchers: 1, generation, closed: false, service }
  try {
    if (!listen(listener)) {
      service.start(false)
      for (let attempt = 0; ; attempt++) {
        if (await compatible(listener)) break
        if (attempt === 2) throw new Error("Gateway port is occupied by another service")
        await Bun.sleep(100)
      }
      listener.timer = setInterval(() => void watch(listener).catch(() => {}), 3000)
    }
    registry.ports.set(listener.port, listener)
    return listener
  } catch (error) {
    await close(listener)
    throw error
  }
}

export async function attach(ctx: Context, input: Json, transport: Transport = network) {
  const config = settings(input)
  const listener = await exclusive(() => open(config, transport))
  const service = listener.service
  let released = false
  const reload = () => { void ctx.provider.reload().catch(() => {}) }
  const release = () => exclusive(async () => {
    if (released) return
    released = true
    service.reloaders.delete(reload)
    if (--listener.watchers === 0) await close(listener)
  })
  try {
    const dispose = await register(ctx, () => {
      const state = service.state
      if (!state || listener.closed || released) return
      return { state, port: config.port, catalog: service.catalog }
    }, value => service.options(value))
    service.reloaders.add(reload)
    reload()
    return async () => {
      if (released) return
      try {
        await dispose()
      } finally {
        await release()
      }
    }
  } catch (error) {
    await release()
    throw error
  }
}
