import type { Context, Cleanup } from "@opencode/plugin/promise/plugin"
import type { Registration } from "@opencode/plugin/promise/registration"
import { resolve } from "node:path"
import type { RawOptions } from "./config"
import { parseOptions, type Config } from "./config"
import { Gateway } from "./gateway"
import { Store, hashDataFile } from "./store"
import { Pool } from "./pool"
import { UsagePoller } from "./usage"
import { createProxy } from "./proxy"
import { createProviderTransform, GATEWAY_ID } from "./provider"
import { createClientKeyHook } from "./client-key"
import { CommandcodeCatalog, emptyCatalogView } from "./catalog"
import { OpencodeCatalog } from "./opencode-catalog"
import { refreshCatalogs, refreshKeyedCatalog, stopCatalogs } from "./catalogs"
import type { AdminContext } from "./admin"
import { emptyProviderStatus, type ProviderStatus } from "./status"
import { DEFAULT_TIER_LABELS, type TierID } from "./tiers"
import type { TimerHandle } from "./clock"
import { UPSTREAM_IDS, type UpstreamID } from "./upstream-id"
import { addressInUse, isAddressInUse, portHasListener, probeGateway } from "./probe"
import { logNote } from "./log"

interface StoreRecord {
  store: Store
  started: boolean
}

interface ServerState {
  port: number
  configuredPort: number
  storeKey: string
  config: Config
  pools: Record<UpstreamID, Pool>
  pollers: Record<UpstreamID, UsagePoller>
  gateway?: Gateway
  refs: number
  owner: boolean
  roleOwner: boolean
  reused: boolean
  cleaned: boolean
  initializing: boolean
  watchdog?: TimerHandle
  graceTimer?: TimerHandle
}

interface PollerRecord {
  pollers: Record<UpstreamID, UsagePoller>
  pools: Record<UpstreamID, Pool>
}

interface Registrations {
  transform: Registration
  hook: Registration
  refs: number
  ctx: Context
}

interface GlobalState {
  servers: Map<number, ServerState>
  stores: Map<string, StoreRecord>
  pollers: Map<string, PollerRecord>
  /** One registration set per OpenCode location; reloading one location must not drop another. */
  registrations: Map<string, Registrations>
  catalog?: CommandcodeCatalog
  /** The OpenCode model declarations, kept parallel to the catalog above. */
  opencodeCatalog?: OpencodeCatalog
  activePort?: number
  activeStoreKey?: string
  providerStatuses: Map<number, ProviderStatus>
  reloadTimer?: TimerHandle
}

// Bump this symbol whenever the in-process state shape changes. OpenCode can hot-reload
// plugins without restarting the process, and old state would otherwise crash the new code.
const KEY = Symbol.for("opencode-api-gateway:v2")
let graceMs = 30_000

function getState(): GlobalState {
  const root = globalThis as unknown as Record<symbol, GlobalState | undefined>
  let state = root[KEY]
  if (!state) {
    state = {
      servers: new Map(),
      stores: new Map(),
      pollers: new Map(),
      registrations: new Map(),
      providerStatuses: new Map(),
    }
    root[KEY] = state
  }
  return state
}

export function lifecycleSnapshotForTests(): {
  servers: Array<{ port: number; refs: number; owner: boolean; reused: boolean; storeKey: string }>
  stores: Array<{ key: string; available: boolean; stopped: boolean }>
  pollers: number
  registrations: number
  activePort: number | undefined
  activeStoreKey: string | undefined
} {
  const state = getState()
  return {
    servers: [...state.servers.values()].map((item) => ({
      port: item.port,
      refs: item.refs,
      owner: item.owner,
      reused: item.reused,
      storeKey: item.storeKey,
    })),
    stores: [...state.stores.entries()].map(([key, record]) => ({
      key,
      available: record.store.available,
      stopped: record.store.isStopped,
    })),
    pollers: state.pollers.size,
    registrations: [...state.registrations.values()].reduce((total, item) => total + item.refs, 0),
    activePort: state.activePort,
    activeStoreKey: state.activeStoreKey,
  }
}

export function setLifecycleGraceForTests(ms: number): void {
  graceMs = ms
}

export async function resetLifecycleForTests(): Promise<void> {
  const state = getState()
  for (const server of state.servers.values()) {
    if (server.watchdog) clearInterval(server.watchdog)
    if (server.graceTimer) clearTimeout(server.graceTimer)
    await server.gateway?.stop(true).catch(() => undefined)
  }
  for (const record of state.pollers.values()) {
    for (const poller of Object.values(record.pollers)) poller.stop()
  }
  stopCatalogs({ commandcode: state.catalog, opencode: state.opencodeCatalog })
  for (const item of state.registrations.values()) {
    await item.transform.dispose().catch(() => undefined)
    await item.hook.dispose().catch(() => undefined)
  }
  for (const record of state.stores.values()) await record.store.dispose().catch(() => undefined)
  state.servers.clear()
  state.stores.clear()
  state.pollers.clear()
  state.providerStatuses.clear()
  state.registrations.clear()
  state.activePort = undefined
  state.activeStoreKey = undefined
  registrationQueue = Promise.resolve()
  if (state.reloadTimer) clearTimeout(state.reloadTimer)
  state.reloadTimer = undefined
  graceMs = 30_000
}

export async function setupPlugin(ctx: Context, raw: Record<string, unknown>): Promise<Cleanup> {
  const config = parseOptions(raw as RawOptions)
  // `enabled: false` in the plugin options is the real kill switch: nothing starts, so no port is
  // opened, no model is registered, and no upstream is ever contacted. Returning a no-op cleanup
  // keeps the plugin's contract without leaving any state behind.
  if (!config.enabled) return () => undefined
  const state = getState()
  const storeKey = hashDataFile(resolve(config.dataFile))
  const existing = state.servers.get(config.port)
  if (existing) {
    if (existing.storeKey !== storeKey) {
      throw new Error("opencode-api-gateway: changing dataFile on the same port requires a restart")
    }
    if (existing.cleaned) {
      existing.cleaned = false
      existing.refs = 1
      existing.owner = existing.roleOwner
      if (existing.graceTimer) clearTimeout(existing.graceTimer)
      existing.graceTimer = undefined
      const record = state.stores.get(storeKey)
      record?.store.resume()
      if (!existing.roleOwner) startWatchdog(existing)
    } else {
      existing.refs++
    }
    await ensureRegistrations(ctx)
    ensurePoller()
    setActive(existing.port, existing.storeKey)
    reloadAll(50)
    return cleanupFor(existing, ctx)
  }

  let createdStore = false
  const record = state.stores.get(storeKey)
  if (!record) {
    const created = new Store({ dataFile: config.dataFile })
    state.stores.set(storeKey, { store: created, started: false })
    createdStore = true
  } else {
    record.store.resume()
  }
  const store = record?.store ?? state.stores.get(storeKey)!.store
  const pools: Record<UpstreamID, Pool> = { opencode: new Pool(config), commandcode: new Pool(config) }
  for (const upstream of UPSTREAM_IDS) pools[upstream].sync(store.keysFor(upstream))
  const pollers: Record<UpstreamID, UsagePoller> = {
    opencode: new UsagePoller({ store, pool: pools.opencode, config, upstream: "opencode" }),
    // CommandCode windows come from its own account routes, so it needs its own poller.
    commandcode: new UsagePoller({ store, pool: pools.commandcode, config, upstream: "commandcode" }),
  }
  const serverState: ServerState = {
    port: config.port,
    configuredPort: config.port,
    storeKey,
    config,
    pools,
    pollers,
    refs: 1,
    owner: false,
    roleOwner: false,
    reused: false,
    cleaned: false,
    initializing: !store.available,
  }

  try {
    // Bun.serve binds a port that another process already holds without raising EADDRINUSE on
    // Windows, so a second gateway silently shares it and each answers a fraction of the traffic.
    // Raising the same error the in-process case produces routes both through the reuse check
    // below, instead of adding a second, divergent startup path.
    if (await portHasListener(config.port)) throw addressInUse(config.port)
    const gateway = new Gateway({
      port: config.port,
      admin: createAdmin(state, serverState, store),
      proxy: createProxy({
        store,
        pools,
        config,
        pollers,
        commandcodeModels: () => state.catalog?.current() ?? [],
        opencodeCatalog: () => state.opencodeCatalog?.current() ?? [],
      }),
    })
    serverState.gateway = gateway
    serverState.port = gateway.port
    serverState.owner = true
    serverState.roleOwner = true
    state.servers.set(serverState.port, serverState)
  } catch (error) {
    if (!isAddressInUse(error)) {
      if (createdStore) {
        await store.dispose()
        state.stores.delete(storeKey)
      }
      throw error
    }
    const probe = await probeGateway(serverState.configuredPort, store)
    if (!probe.reuse) {
      if (createdStore) {
        await store.dispose()
        state.stores.delete(storeKey)
      }
      throw new Error(probe.reason ?? "opencode-api-gateway: port is occupied")
    }
    serverState.port = serverState.configuredPort
    serverState.owner = false
    serverState.reused = true
    serverState.initializing = false
    state.servers.set(serverState.port, serverState)
    startWatchdog(serverState)
  }

  // Two-stage startup: the gateway answers /health and the page before the store opens, so a
  // second process can probe a starting gateway instead of failing on a null client key.
  if (serverState.initializing) {
    store.open()
    for (const upstream of UPSTREAM_IDS) serverState.pools[upstream].sync(store.keysFor(upstream))
    serverState.initializing = false
  }

  await ensureRegistrations(ctx)
  ensurePoller()
  setActive(serverState.port, serverState.storeKey)
  startStoreSync(serverState.storeKey)
  reloadAll(50)
  return cleanupFor(serverState, ctx)
}

function createAdmin(
  state: GlobalState,
  serverState: ServerState,
  store: Store,
): AdminContext {
  return {
    store,
    pools: serverState.pools,
    pollers: serverState.pollers,
    catalog: {
      /** Both lists, so the page's Refresh button updates the whole set rather than half of it. */
      refresh: () => refreshCatalogs({ commandcode: state.catalog, opencode: state.opencodeCatalog }),
      status: () => state.catalog?.status() ?? emptyCatalogView(),
    },
    config: serverState.config,
    port: () => serverState.port,
    gatewayInfo: () => ({
      port: serverState.port,
      owner: serverState.owner,
      reused: serverState.reused,
      watchdog: Boolean(serverState.watchdog),
    }),
    providerStatus: (port) => state.providerStatuses.get(port) ?? emptyProviderStatus(),
    initializing: () => serverState.initializing,
    canRetryStore: () => canRetryStore(state, serverState.storeKey),
    afterStoreRecovered: () => {
      if (!canRetryStore(state, serverState.storeKey)) return
      ensurePoller()
      // The keyed catalog could not ask while the store was unreadable, so try it again now.
      refreshKeyedCatalog({ opencode: state.opencodeCatalog })
      reloadAll(0)
    },
    onKeysChanged: () => reloadAll(50),
  }
}

function cleanupFor(serverState: ServerState, ctx: Context): Cleanup {
  return () => cleanupState(serverState, ctx)
}

function cleanupState(serverState: ServerState, ctx: Context): void {
  const state = getState()
  if (serverState.cleaned) return
  if (serverState.refs > 1) {
    serverState.refs--
    releaseContext(ctx)
    return
  }
  serverState.refs = 0
  serverState.cleaned = true
  serverState.owner = false
  if (serverState.watchdog) clearInterval(serverState.watchdog)
  serverState.watchdog = undefined
  if (storeRefs(state, serverState.storeKey) === 0) {
    state.stores.get(serverState.storeKey)?.store.stop()
  }
  ensurePoller()
  releaseContext(ctx)
  repointActive(state, serverState.port)
  serverState.graceTimer = setTimeout(() => {
    serverState.graceTimer = undefined
    void finalizeServer(serverState)
  }, graceMs)
}

/** Drop only the registrations owned by this Context; other locations keep theirs. */
function releaseContext(ctx: Context): void {
  const state = getState()
  const key = contextKey(ctx)
  const item = state.registrations.get(key)
  if (!item || item.ctx !== ctx) return
  item.refs--
  if (item.refs > 0) return
  state.registrations.delete(key)
  if (state.registrations.size === 0) {
    stopCatalogs({ commandcode: state.catalog, opencode: state.opencodeCatalog })
  }
  void item.transform.dispose().catch(() => undefined)
  void item.hook.dispose().catch(() => undefined)
}

async function finalizeServer(serverState: ServerState): Promise<void> {
  const state = getState()
  if (state.servers.get(serverState.port) === serverState) state.servers.delete(serverState.port)
  await serverState.gateway?.stop().catch(() => undefined)
  const record = state.stores.get(serverState.storeKey)
  if (record && storeRefs(state, serverState.storeKey) === 0) {
    state.stores.delete(serverState.storeKey)
    await record.store.dispose()
  }
  const pollerRecord = state.pollers.get(serverState.storeKey)
  if (pollerRecord && !hasActiveOwner(state, serverState.storeKey)) {
    for (const poller of Object.values(pollerRecord.pollers)) poller.stop()
    state.pollers.delete(serverState.storeKey)
  }
  repointActive(state, serverState.port)
  if (state.registrations.size > 0) reloadAll(50)
}

/** Move the active pointer to a live server when the current one is not the given port. */
function repointActive(state: GlobalState, port: number): void {
  if (state.activePort !== port) return
  const next = [...state.servers.values()].find((item) => item.port !== port && item.refs > 0)
  setActive(next?.port, next?.storeKey)
}

let registrationQueue: Promise<void> = Promise.resolve()

async function ensureRegistrations(ctx: Context): Promise<void> {
  const run = registrationQueue.then(() => ensureRegistrationsNow(ctx))
  registrationQueue = run.catch(() => undefined)
  return run
}

/**
 * The tier labels the provider registers. They come from the store, so a rename on the config page
 * is visible to the model selector without a restart.
 */
function providerTierLabels(): Record<TierID, string> {
  const state = getState()
  return state.stores.get(state.activeStoreKey ?? "")?.store.tierLabels ?? DEFAULT_TIER_LABELS
}

async function ensureRegistrationsNow(ctx: Context): Promise<void> {
  const state = getState()
  const key = contextKey(ctx)
  const current = state.registrations.get(key)
  if (current?.ctx === ctx) {
    current.refs++
    return
  }
  // A hot reload gives us a new Context for the same location. Registrations from the previous
  // instance are dead, so replace them instead of leaving the transform unregistered.
  if (current) {
    state.registrations.delete(key)
    await Promise.allSettled([current.transform.dispose(), current.hook.dispose()])
  }
  const transform = createProviderTransform({
    activePort: () => getState().activePort,
    activeStoreKey: () => getState().activeStoreKey,
    store: (key) => (key ? getState().stores.get(key)?.store : undefined),
    status: (port) => getState().providerStatuses.get(port ?? -1) ?? emptyProviderStatus(),
    setStatus: (port, status) => getState().providerStatuses.set(port ?? -1, status),
    catalog: () => getState().catalog?.current() ?? [],
    opencodeCatalog: () => getState().opencodeCatalog?.current() ?? [],
    tierLabels: () => providerTierLabels(),
    catalogStatus: () => getState().catalog?.status() ?? emptyCatalogView(),
  })
  const hook = createClientKeyHook({
    activePort: () => getState().activePort,
    activeStoreKey: () => getState().activeStoreKey,
    store: (key) => (key ? getState().stores.get(key)?.store : undefined),
  })
  const [transformRegistration, hookRegistration] = await Promise.all([
    ctx.provider.transform((editor) => transform(editor)),
    ctx.session.hook("http.request", (event) => hook(event), { providerID: GATEWAY_ID }),
  ])
  state.registrations.set(key, { transform: transformRegistration, hook: hookRegistration, refs: 1, ctx })
  if (!state.catalog) {
    state.catalog = new CommandcodeCatalog({ notify: () => onCatalogUpdate(state) })
    state.catalog.start()
  }
  if (!state.opencodeCatalog) {
    // The key is read at refresh time, so rotating it needs no restart. A store with no OpenCode key
    // simply never fetches: the catalog stays empty and the OpenCode halves are skipped.
    state.opencodeCatalog = new OpencodeCatalog({
      key: () => getState().stores.get(getState().activeStoreKey ?? "")?.store.keysFor("opencode")[0]?.key,
      notify: () => onCatalogUpdate(state),
    })
    state.opencodeCatalog.start()
  }
}

function onCatalogUpdate(state: GlobalState): void {
  if (state.registrations.size === 0) return
  const storeKey = state.activeStoreKey
  const record = storeKey ? state.stores.get(storeKey) : undefined
  if (!record || !record.store.available || record.store.isStopped) return
  // A failed catalog refresh leaves every CommandCode cell unroutable; without a line here the
  // symptom is "those cells silently stopped working" with nothing to look at.
  const catalog = state.catalog?.status()
  if (catalog?.error) logNote("catalog", `refresh failed: ${catalog.error}`)
  reloadAll(0)
}

function ensurePoller(): void {
  const state = getState()
  for (const [key, record] of state.stores) {
    const owners = [...state.servers.values()].filter((item) => item.storeKey === key && item.owner && item.refs > 0)
    const existing = state.pollers.get(key)
    if (owners.length === 0 || !record.store.available || record.store.isStopped) {
      if (existing) {
        for (const poller of Object.values(existing.pollers)) poller.stop()
        state.pollers.delete(key)
      }
      continue
    }
    const owner = owners[0]!
    if (existing && existing.pools === owner.pools) continue
    if (existing) {
      for (const poller of Object.values(existing.pollers)) poller.stop()
      state.pollers.delete(key)
    }
    for (const upstream of UPSTREAM_IDS) owner.pollers[upstream].start()
    state.pollers.set(key, { pollers: owner.pollers, pools: owner.pools })
  }
}

function startStoreSync(storeKey: string): void {
  const state = getState()
  const record = state.stores.get(storeKey)
  if (!record || record.started) return
  record.started = true
  record.store.startSync(
    () => {
      for (const server of serversFor(state, storeKey)) {
        for (const upstream of UPSTREAM_IDS) server.pools[upstream].sync(record.store.keysFor(upstream))
      }
      reloadAll(50)
    },
    () => {
      if (!canRetryStore(state, storeKey)) return
      ensurePoller()
      reloadAll(0)
    },
  )
}

function startWatchdog(serverState: ServerState): void {
  if (serverState.watchdog) return
  serverState.watchdog = setInterval(() => {
    void (async () => {
      const state = getState()
      if (state.servers.get(serverState.port) !== serverState || serverState.cleaned) return
      const probe = await probeGateway(serverState.port, state.stores.get(serverState.storeKey)!.store)
      if (probe.reuse) return
      try {
        const gateway = new Gateway({
          port: serverState.port,
          admin: createAdmin(state, serverState, state.stores.get(serverState.storeKey)!.store),
          proxy: createProxy({
            store: state.stores.get(serverState.storeKey)!.store,
            pools: serverState.pools,
            config: serverState.config,
            pollers: serverState.pollers,
            commandcodeModels: () => state.catalog?.current() ?? [],
            opencodeCatalog: () => state.opencodeCatalog?.current() ?? [],
          }),
        })
        serverState.gateway = gateway
        serverState.owner = true
        serverState.roleOwner = true
        serverState.reused = false
        serverState.port = gateway.port
        setActive(serverState.port, serverState.storeKey)
        ensurePoller()
        reloadAll(0)
      } catch {
        // another process won the race; keep watching
      }
    })()
  }, 5_000)
}

function contextKey(ctx: Context): string {
  return `${ctx.location?.workspaceID ?? ""}\u0000${ctx.location?.directory ?? ""}`
}

/** Reload every registered location, not just the one that happened to activate last. */
function reloadAll(delayMs: number): void {
  const state = getState()
  if (state.reloadTimer) clearTimeout(state.reloadTimer)
  state.reloadTimer = setTimeout(() => {
    state.reloadTimer = undefined
    for (const item of getState().registrations.values()) {
      void item.ctx.provider.reload().catch(() => undefined)
    }
  }, delayMs)
}


function setActive(port: number | undefined, storeKey: string | undefined): void {
  const state = getState()
  state.activePort = port
  state.activeStoreKey = storeKey
  if (port !== undefined && !state.providerStatuses.has(port)) {
    state.providerStatuses.set(port, emptyProviderStatus())
  }
  refreshKeyedCatalog({ opencode: state.opencodeCatalog })
  reloadAll(50)
}

function canRetryStore(state: GlobalState, storeKey: string): boolean {
  const record = state.stores.get(storeKey)
  if (!record || record.store.isStopped) return false
  if (state.registrations.size === 0) return false
  return [...state.servers.values()].some((item) => item.storeKey === storeKey && item.refs > 0)
}

function storeRefs(state: GlobalState, storeKey: string): number {
  let total = 0
  for (const server of state.servers.values()) {
    if (server.storeKey === storeKey) total += server.refs
  }
  return total
}

function serversFor(state: GlobalState, storeKey: string): ServerState[] {
  return [...state.servers.values()].filter((item) => item.storeKey === storeKey)
}

function hasActiveOwner(state: GlobalState, storeKey: string): boolean {
  return [...state.servers.values()].some((item) => item.storeKey === storeKey && item.owner && item.refs > 0)
}

