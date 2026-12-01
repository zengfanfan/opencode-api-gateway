/**
 * The OpenCode model catalog: which models exist and, the part that matters, which API each one
 * declares. A tier cell must send its request to the endpoint the model declares, and for OpenCode
 * there is no other source for that than the models endpoint itself (`api`).
 *
 * Kept separate from `CommandcodeCatalog` because it needs a key: CommandCode publishes its list
 * anonymously, OpenCode does not.
 */
import type { Clock, TimerHandle } from "./clock"
import { systemClock } from "./clock"
import { readLimited } from "./upstream"
import { isRecord } from "./protocols"
import { upstreamOrigin } from "./test-upstream"

/** The API names an OpenCode model may declare. Anything else is treated as "not callable". */
export const OPENCODE_APIS = ["chat-completions", "messages", "generate-content", "interactions"] as const

export type OpencodeAPI = (typeof OPENCODE_APIS)[number]

export interface OpencodeModel {
  id: string
  name: string
  /** Declared API names, empty when the model declares none this gateway can use. */
  apis: string[]
}

export interface OpencodeCatalogView {
  models: number
  fetchedAt: number
  error: string | null
  stale: boolean
}

export type OpencodeFetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface OpencodeCatalogOptions {
  fetcher?: OpencodeFetcher
  clock?: Clock
  notify?: () => void
  /** The key to list with. Re-read every refresh so a rotation needs no restart. */
  key: () => string | undefined
}

const CATALOG_TTL_MS = 10 * 60_000
const CATALOG_TIMEOUT_MS = 30_000
const CATALOG_MAX_BYTES = 8 * 1024 * 1024

export class OpencodeCatalog {
  private readonly fetcher: OpencodeFetcher
  private readonly clock: Clock
  private readonly notify: (() => void) | undefined
  private readonly key: () => string | undefined
  private models: OpencodeModel[] = []
  private error: string | null = null
  private fetchedAt = 0
  private timer: TimerHandle | null = null
  private inFlight: Promise<void> | null = null
  private readonly controllers = new Set<AbortController>()
  private running = false

  constructor(options: OpencodeCatalogOptions) {
    this.fetcher = options.fetcher ?? fetch
    this.clock = options.clock ?? systemClock
    this.notify = options.notify
    this.key = options.key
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

  current(): readonly OpencodeModel[] {
    return this.models
  }

  status(): OpencodeCatalogView {
    return {
      models: this.models.length,
      fetchedAt: this.fetchedAt,
      error: this.error,
      // Never fetched is the important case: callers treat it as "no filter yet" so a cold start
      // cannot empty the page's model list.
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
    const key = this.key()
    // Without a key there is nothing to ask with. Keeping the previous answer is the honest
    // state: this is not a fetch failure, so `error` stays untouched.
    if (!key) return
    const controller = new AbortController()
    this.controllers.add(controller)
    const timeout = this.clock.setTimeout(() => controller.abort(), CATALOG_TIMEOUT_MS)
    try {
      const models = await fetchGoCatalog(this.fetcher, key, controller.signal)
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

export async function fetchGoCatalog(fetcher: OpencodeFetcher, key: string, signal?: AbortSignal): Promise<OpencodeModel[]> {
  const url = `${upstreamOrigin("opencode")}/inference/go/openai/v1/models`
  const response = await fetcher(url, {
    method: "GET",
    headers: { accept: "application/json", authorization: `Bearer ${key}` },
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
  if (!isRecord(value)) throw new Error("catalog response is not an object")
  const data = (value as { data?: unknown }).data
  if (!Array.isArray(data)) throw new Error("catalog response has no data array")
  const models: OpencodeModel[] = []
  const ids = new Set<string>()
  for (const item of data) {
    if (!isRecord(item)) continue
    if (typeof item.id !== "string" || !item.id || ids.has(item.id)) continue
    ids.add(item.id)
    models.push({
      id: item.id,
      name: typeof item.name === "string" && item.name ? item.name : item.id,
      apis: readAPIs(item.api),
    })
  }
  return models
}

/**
 * `api` is an object keyed by API name, not an array. Only the keys matter; their values carry
 * the base URL, which the request builder already knows.
 */
function readAPIs(value: unknown): string[] {
  if (!isRecord(value)) return []
  return Object.keys(value)
}
