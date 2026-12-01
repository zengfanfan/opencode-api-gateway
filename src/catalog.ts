import { systemClock, type Clock, type TimerHandle } from "./clock"
import { upstreamOrigin } from "./test-upstream"
import { readLimited } from "./upstream"

export const CATALOG_TIMEOUT_MS = 10_000
export const CATALOG_MAX_BYTES = 1024 * 1024
export const CATALOG_TTL_MS = 60 * 60 * 1000

export interface CommandcodeModel {
  id: string
  name: string
  contextLength: number
  endpoints: string[]
  created: number
}

export interface CatalogView {
  models: number
  fetchedAt: number
  error: string | null
  stale: boolean
}

export function emptyCatalogView(): CatalogView {
  return { models: 0, fetchedAt: 0, error: null, stale: true }
}

/** Stable local model id derived only from the upstream id, so the proxy can reverse it. */
export function commandcodeLocalID(upstreamID: string): string | undefined {
  if (!upstreamID || upstreamID.includes("#")) return undefined
  const id = `commandcode-${upstreamID.replace(/[^A-Za-z0-9._-]/g, "-")}`
  return id === "commandcode-" ? undefined : id
}

export type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface CatalogOptions {
  fetcher?: Fetcher
  clock?: Clock
  notify?: () => void
}

export class CommandcodeCatalog {
  private readonly fetcher: Fetcher
  private readonly clock: Clock
  private readonly notify: (() => void) | undefined
  private models: CommandcodeModel[] = []
  private error: string | null = null
  private fetchedAt = 0
  private timer: TimerHandle | null = null
  private inFlight: Promise<void> | null = null
  private readonly controllers = new Set<AbortController>()
  private running = false

  constructor(options: CatalogOptions = {}) {
    this.fetcher = options.fetcher ?? fetch
    this.clock = options.clock ?? systemClock
    this.notify = options.notify
  }

  start(): void {
    if (this.running) return
    this.running = true
    void this.refresh()
    this.timer = this.clock.setInterval(() => void this.refresh(), CATALOG_TTL_MS)
  }

  stop(): void {
    this.running = false
    if (this.timer) {
      this.clock.clearInterval(this.timer)
      this.timer = null
    }
    for (const controller of this.controllers) controller.abort()
    this.controllers.clear()
  }

  current(): readonly CommandcodeModel[] {
    return this.models
  }

  status(): CatalogView {
    return {
      models: this.models.length,
      fetchedAt: this.fetchedAt,
      error: this.error,
      stale: this.models.length === 0 || this.clock.now() - this.fetchedAt > CATALOG_TTL_MS,
    }
  }

  refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight
    const run = this.doRefresh().finally(() => {
      if (this.inFlight === run) this.inFlight = null
    })
    this.inFlight = run
    return run
  }

  private async doRefresh(): Promise<void> {
    const controller = new AbortController()
    this.controllers.add(controller)
    const timeout = this.clock.setTimeout(() => controller.abort(), CATALOG_TIMEOUT_MS)
    try {
      const models = await fetchCatalog(this.fetcher, controller.signal)
      if (!this.running || controller.signal.aborted) return
      this.models = models
      this.fetchedAt = this.clock.now()
      this.error = null
      this.notify?.()
    } catch (error) {
      if (!this.running || controller.signal.aborted) return
      this.error = error instanceof Error ? error.message : String(error)
    } finally {
      this.clock.clearTimeout(timeout)
      this.controllers.delete(controller)
    }
  }
}

export async function fetchCatalog(fetcher: Fetcher = fetch, signal?: AbortSignal): Promise<CommandcodeModel[]> {
  const url = `${upstreamOrigin("commandcode")}/provider/v1/models`
  const response = await fetcher(url, {
    method: "GET",
    headers: { accept: "application/json" },
    redirect: "manual",
    signal,
  })
  if (response.status >= 300 && response.status < 400) throw new Error("catalog redirect is not allowed")
  if (!response.ok) throw new Error(`catalog request failed with status ${response.status}`)
  const bytes = await readLimited(response, CATALOG_MAX_BYTES)
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new Error("catalog response is not valid JSON")
  }
  if (typeof value !== "object" || value === null) throw new Error("catalog response is not an object")
  const data = (value as { data?: unknown }).data
  if (!Array.isArray(data)) throw new Error("catalog response has no data array")
  const models: CommandcodeModel[] = []
  const ids = new Set<string>()
  for (const item of data) {
    if (typeof item !== "object" || item === null) continue
    const record = item as Record<string, unknown>
    if (typeof record.id !== "string" || !record.id || ids.has(record.id)) continue
    const contextLength = Number(record.context_length)
    if (!Number.isFinite(contextLength) || contextLength <= 0) continue
    const created = Number(record.created)
    const endpoints = Array.isArray(record.supported_endpoints)
      ? record.supported_endpoints.filter((endpoint): endpoint is string => typeof endpoint === "string")
      : []
    ids.add(record.id)
    models.push({
      id: record.id,
      name: typeof record.name === "string" && record.name ? record.name : record.id,
      contextLength: Math.floor(contextLength),
      endpoints,
      created: Number.isFinite(created) ? created : 0,
    })
  }
  return models
}
