import type { Catalog, Key, Reading, State, Transport } from "../domain"
import { Sources, unauthorized, UpstreamError } from "./upstreams"
export { Vault } from "./vault"
export { maskKey } from "./state"

type Entry = {
  key: Key
  reading?: Reading
  probeTimer?: ReturnType<typeof setTimeout>
  retryUsageAt?: number
  attempts: number
  probing: boolean
  due: number
}

function same(entry: Entry | undefined, key: Key): entry is Entry {
  return !!entry && entry.key.key === key.key && entry.key.workspaceID === key.workspaceID && entry.key.upstream === key.upstream
}

const hour = 3_600_000

export class Monitor {
  readonly catalog: Catalog = { opencode: [], commandcode: [] }
  private entries = new Map<string, Entry>()
  private cycle = new AbortController()
  private timer?: ReturnType<typeof setInterval>
  private pending?: Promise<void>
  private candidates: string[] = []
  private expires = { opencode: 0, commandcode: 0 }
  private stopped = false

  constructor(
    private transport: Transport,
    private notify: () => void,
    private pollSeconds: number,
  ) {}

  sync(state: State) {
    if (this.stopped) return
    if (this.timer && state.keys.length === this.entries.size && state.keys.every(key => same(this.entries.get(key.id), key))) return
    // Invalidate the previous batch even when the transport ignores cancellation.
    this.cancel()
    this.cycle = new AbortController()
    const next = new Map<string, Entry>()
    for (const key of state.keys) {
      const previous = this.entries.get(key.id)
      next.set(key.id, {
        key: { ...key },
        reading: same(previous, key) ? previous.reading : undefined,
        due: same(previous, key) ? previous.due : 0,
        attempts: same(previous, key) ? previous.attempts : 0,
        retryUsageAt: same(previous, key) ? previous.retryUsageAt : undefined,
        probing: false,
      })
    }
    this.entries = next
    this.candidates = []
    this.catalog.opencode = []
    this.expires.opencode = 0
    this.timer = setInterval(() => void this.run(false), this.pollSeconds * 1000)
    void this.run(false)
  }

  get(key: Key) {
    const entry = this.entries.get(key.id)
    return same(entry, key) ? entry.reading : undefined
  }

  billing(key: Key, source: string) {
    const entry = this.entries.get(key.id)
    if (this.stopped || key.upstream !== "opencode" || !same(entry, key) || !/^[a-z0-9_-]{1,80}$/i.test(source)) return
    entry.attempts = 0
    this.schedule(entry, hour)
    if (entry.reading?.billingSource === source) return
    entry.reading = { usage: null, updatedAt: 0, ...entry.reading, billingSource: source }
    this.notify()
  }

  refresh() {
    return this.run(true)
  }

  stop() {
    this.stopped = true
    this.cancel()
    this.entries.clear()
  }

  private cancel() {
    this.cycle.abort()
    clearInterval(this.timer)
    for (const entry of this.entries.values()) clearTimeout(entry.probeTimer)
    this.pending = undefined
  }

  private run(force: boolean) {
    if (this.stopped) return Promise.resolve()
    if (this.pending) return this.pending
    const signal = this.cycle.signal
    const sources = new Sources(this.transport, signal)
    const entries = [...this.entries.values()]
    const accounts = new Map<string, Promise<Reading>>()
    const tasks = entries.map(async entry => {
      const key = entry.key
      if (!force && entry.retryUsageAt && Date.now() < entry.retryUsageAt) return
      try {
        const result = key.upstream === "opencode" ? await sources.opencode(key) : await sources.commandcode(key, accounts)
        if (signal.aborted) return
        entry.retryUsageAt = undefined
        entry.reading = { ...result, billingSource: entry.reading?.billingSource }
      } catch (error) {
        if (signal.aborted) return
        if (key.upstream === "commandcode") entry.retryUsageAt = Date.now() + 600_000
        entry.reading = {
          usage: null, updatedAt: 0, ...entry.reading,
          error: "Usage unavailable",
          invalid: key.upstream === "opencode" && unauthorized(error),
        }
      }
      this.notify()
    })
    const go = entries.filter(entry => entry.key.upstream === "opencode")
    const catalogs = [
      this.loadModels(sources, signal, [], force),
      ...(go.length ? [this.loadModels(sources, signal, go, force)] : []),
    ]
    this.pending = Promise.allSettled([...tasks, ...catalogs]).then(() => {
      if (signal.aborted) return
      this.pending = undefined
      for (const entry of go) {
        if (entry.due <= Date.now()) void this.probe(entry)
        else this.schedule(entry, entry.due - Date.now())
      }
    })
    return this.pending
  }

  private async loadModels(sources: Sources, signal: AbortSignal, entries: Entry[], force: boolean) {
    const platform = entries.length ? "opencode" : "commandcode"
    if (!force && this.expires[platform] > Date.now()) return
    for (const entry of entries.length ? entries : [undefined]) {
      if (signal.aborted) return
      // Try another credential only when this one was rejected. A shared outage
      // must not turn one catalog timeout into a long chain of identical requests.
      const result = await sources.models(entry?.key).catch(error => {
        if (unauthorized(error)) return undefined
        return null
      })
      if (signal.aborted || result === null) return
      if (!result) continue
      this.catalog[platform] = result.models
      this.expires[platform] = Date.now() + hour
      if (entry) this.candidates = result.probes
      this.notify()
      return
    }
  }

  private schedule(entry: Entry, delay: number) {
    clearTimeout(entry.probeTimer)
    entry.due = Date.now() + delay
    entry.probeTimer = setTimeout(() => void this.probe(entry), delay)
  }

  private async probe(entry: Entry) {
    if (entry.probing || this.entries.get(entry.key.id) !== entry) return
    const signal = this.cycle.signal
    const sources = new Sources(this.transport, signal)
    entry.probing = true
    try {
      const candidates = this.candidates.length ? this.candidates :
        (await sources.models(entry.key).catch(() => undefined))?.probes
      if (signal.aborted || entry.due > Date.now()) return
      if (!candidates?.length || entry.reading?.invalid) {
        this.schedule(entry, 60_000)
        return
      }
      // At most one paid call per attempt. Rotate through the three cheapest eligible models.
      try {
        const source = await sources.probe(entry.key, candidates[entry.attempts % candidates.length]!)
        if (signal.aborted || entry.due > Date.now()) return
        if (source && /^[a-z0-9_-]{1,80}$/i.test(source)) {
          this.billing(entry.key, source)
          return
        }
      } catch (error) {
        if (signal.aborted || entry.due > Date.now()) return
        if (error instanceof UpstreamError && error.status === 403) {
          this.billing(entry.key, "none")
          return
        }
        if (unauthorized(error)) {
          this.schedule(entry, hour)
          return
        }
      }
      entry.attempts = (entry.attempts + 1) % 4
      this.schedule(entry, entry.attempts ? 15_000 : hour)
    } finally {
      entry.probing = false
    }
  }
}
