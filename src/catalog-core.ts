import { systemClock, type Clock, type TimerHandle } from "./clock"

/** How the base class reports what it has, shared by every catalog. */
export interface CatalogView {
  models: number
  fetchedAt: number
  error: string | null
  stale: boolean
}

export function emptyCatalogView(): CatalogView {
  return { models: 0, fetchedAt: 0, error: null, stale: true }
}

export type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface PolledCatalogOptions {
  fetcher?: Fetcher
  clock?: Clock
  notify?: () => void
}

/**
 * What one catalog has to supply: how to reach its model list. Everything else — the timer, the
 * single in-flight request, the abort handling, the status view — is the same for all of them and
 * lives here, so a catalog cannot differ in behaviour by accident.
 */
export interface CatalogSource<T> {
  readonly ttlMs: number
  readonly timeoutMs: number
  /**
   * Lists the models. Returning undefined means the catalog has nothing to ask with yet (for
   * example, no key); that is not a failure and leaves the last answer and the error untouched.
   */
  load(signal: AbortSignal): Promise<T[] | undefined>
}

/**
 * A model list fetched on a timer.
 *
 * The first refresh happens at `start()`, which may run before the catalog has what it needs to
 * ask. A caller that later makes it possible calls `refresh()` again; `start()` alone is not
 * expected to succeed.
 */
export class PolledCatalog<T> {
  private readonly clock: Clock
  private readonly notify: (() => void) | undefined
  private readonly source: CatalogSource<T>
  private models: T[] = []
  private error: string | null = null
  private fetchedAt = 0
  private timer: TimerHandle | null = null
  private inFlight: Promise<void> | null = null
  private readonly controllers = new Set<AbortController>()
  private running = false

  constructor(source: CatalogSource<T>, options: PolledCatalogOptions = {}) {
    this.source = source
    this.clock = options.clock ?? systemClock
    this.notify = options.notify
  }

  start(): void {
    if (this.running) return
    this.running = true
    void this.refresh()
    this.timer = this.clock.setInterval(() => void this.refresh(), this.source.ttlMs)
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

  current(): readonly T[] {
    return this.models
  }

  status(): CatalogView {
    return {
      models: this.models.length,
      fetchedAt: this.fetchedAt,
      error: this.error,
      // Never fetched is the important case: callers treat it as "no filter yet" so a cold start
      // cannot empty the page's model list.
      stale: this.models.length === 0 || this.clock.now() - this.fetchedAt > this.source.ttlMs,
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
    const timeout = this.clock.setTimeout(() => controller.abort(), this.source.timeoutMs)
    try {
      const models = await this.source.load(controller.signal)
      if (models === undefined || !this.running || controller.signal.aborted) return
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
