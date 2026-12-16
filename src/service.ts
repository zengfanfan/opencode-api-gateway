import { createHash } from "node:crypto"
import { Availability } from "./availability"
import { Monitor, Vault } from "./data"
import { Ownership } from "./ownership"
import type { Catalog, Json, Reading, State, Transport } from "./domain"
import type { Settings } from "./settings"
import { mergeCatalog, type Efforts } from "./client"

export function fingerprint(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16)
}

export function fileID(path: string) {
  return fingerprint(process.platform === "win32" ? path.toLowerCase() : path)
}

export class Service {
  readonly vault: Vault
  readonly pool: Availability
  readonly listeners = new Set<(config: boolean) => void>()
  readonly reloaders = new Set<() => void>()
  state?: State
  private monitor?: Monitor
  private timer?: ReturnType<typeof setInterval>
  private revision = ""
  private modelRevision = ""
  private efforts?: Efforts
  private active = false
  private ownership: Ownership
  private mirror?: { revision: string; catalog: Catalog; readings: Record<string, Reading | undefined> }
  private fetching?: AbortController

  constructor(readonly settings: Settings, readonly transport: Transport) {
    this.vault = new Vault(settings.dataFile)
    this.ownership = new Ownership(settings.dataFile, settings.port)
    this.pool = new Availability(key => this.monitor?.get(key) ?? this.mirror?.readings[key.id], settings.headroomPercent)
  }

  get catalog() {
    return mergeCatalog(this.monitor?.catalog ?? this.mirror?.catalog ?? { opencode: [], commandcode: [] }, this.efforts)
  }

  options(value: Efforts) {
    if (JSON.stringify(this.efforts) === JSON.stringify(value)) return
    this.efforts = value
    this.publish(true)
  }

  start(owner: boolean) {
    if (this.active === owner && this.timer) return
    this.active = owner
    this.sync()
    this.timer ??= setInterval(() => this.sync(), 5000)
  }

  shared() {
    const readings = Object.fromEntries((this.state?.keys ?? []).map(key => [key.id, this.monitor?.get(key)]))
    return { revision: this.revision, catalog: this.catalog, readings }
  }

  private async follow(port: number) {
    if (this.fetching) return
    const controller = new AbortController()
    this.fetching = controller
    try {
      const result = await fetch("http://127.0.0.1:" + port + "/admin/observations", {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(2000)]), redirect: "error",
      })
      if (!result.ok) return
      const snapshot = await result.json() as ReturnType<Service["shared"]>
      if (controller.signal.aborted || snapshot.revision !== this.revision) return
      this.mirror = snapshot
      this.updated()
    } catch {
      // The owner may be restarting. The next file check repeats the election.
    } finally {
      this.fetching = undefined
    }
  }

  sync() {
    let state: State | undefined
    try {
      state = this.vault.read()
    } catch {
      this.monitor?.stop()
      this.monitor = undefined
    }
    const revision = state ? fingerprint(JSON.stringify(state)) : ""
    const changed = this.revision !== revision
    this.revision = revision
    this.state = state
    if (changed) this.mirror = undefined
    if (state && !this.active) void this.follow(this.settings.port)
    if (state) {
      this.pool.sync(state)
      let owner: number | undefined
      try {
        if (this.active) owner = this.ownership.claim()
      } catch {
        // A busy writer must not start a second poller.
        if (this.monitor) owner = this.settings.port
      }
      if (owner === this.settings.port) {
        this.fetching?.abort()
        this.mirror = undefined
        this.monitor ??= new Monitor(this.transport, () => this.updated(), this.settings.pollSeconds)
        this.monitor.sync(state)
      } else if (owner) {
        this.monitor?.stop()
        this.monitor = undefined
        void this.follow(owner)
      }
    }
    if (changed) this.updated(true)
    else this.publish(false)
  }

  private updated(config = false) {
    const next = fingerprint(JSON.stringify(this.monitor?.catalog ?? this.mirror?.catalog ?? {}))
    const reload = config || next !== this.modelRevision
    this.modelRevision = next
    if (reload) for (const fn of this.reloaders) fn()
    this.publish(reload)
  }

  publish(config: boolean) {
    for (const fn of this.listeners) fn(config)
  }

  billing(key: State["keys"][number], source: string) {
    this.monitor?.billing(key, source)
  }

  async change(method: string, path: string, body: Json) {
    let result: { body: unknown; status: number } = { body: { ok: true }, status: 200 }
    if (path === "/admin/refresh" && method === "POST") await this.monitor?.refresh()
    else if (path !== "/admin/store/retry" || method !== "POST") result = this.vault.change(method, path, body)
    this.sync()
    return result
  }

  stop() {
    clearInterval(this.timer)
    this.timer = undefined
    this.monitor?.stop()
    this.monitor = undefined
    this.fetching?.abort()
    try {
      this.ownership.release()
    } catch {
      // An unavailable store cannot be mutated during shutdown.
    }
    this.listeners.clear()
    this.reloaders.clear()
  }
}
