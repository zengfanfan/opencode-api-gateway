import type { Context } from "@opencode/plugin/promise/plugin"
import type { Registration } from "@opencode/plugin/promise/registration"
import type { Config } from "./config"
import type { Gateway } from "./gateway"
import type { Store } from "./store"
import type { Pool } from "./pool"
import type { UsagePoller } from "./usage"
import type { PlanProbe } from "./plan-probe"
import type { CommandcodeCatalog } from "./catalog"
import type { OpencodeCatalog } from "./opencode-catalog"
import type { ProviderStatus } from "./status"
import type { TimerHandle } from "./clock"
import type { UpstreamID } from "./upstream-id"

export interface StoreRecord {
  store: Store
  started: boolean
}

export interface ServerState {
  port: number
  configuredPort: number
  storeKey: string
  config: Config
  pools: Record<UpstreamID, Pool>
  pollers: Record<UpstreamID, UsagePoller>
  /** Reads the OpenCode plan from an idle key; owned and started with the pollers. */
  planProbe?: PlanProbe
  /** The module evaluation that created this server; a newer one takes over the port. */
  generation: string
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

export interface PollerRecord {
  pollers: Record<UpstreamID, UsagePoller>
  pools: Record<UpstreamID, Pool>
  planProbe?: PlanProbe
}

export interface Registrations {
  transform: Registration
  hook: Registration
  refs: number
  ctx: Context
}

export interface GlobalState {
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
const KEY = Symbol.for("opencode-api-gateway:v3")

/**
 * Identifies this evaluation of the plugin module. OpenCode re-evaluates the module on every edit,
 * so a different value means the running server was built by an earlier version of the code.
 */
let generation = `${Math.random().toString(36).slice(2)}`

export function currentGeneration(): string {
  return generation
}

/** Simulates a plugin reload, which re-evaluates the module and therefore picks a new value. */
export function setGenerationForTests(value: string): void {
  generation = value
}

export function getState(): GlobalState {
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
