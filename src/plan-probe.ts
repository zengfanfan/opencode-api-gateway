import { systemClock, type Clock, type TimerHandle } from "./clock"
import { billingSourceOf } from "./billing-source"
import { fetchGoCatalog, type OpencodeModel } from "./opencode-catalog"
import type { Pool } from "./pool"
import { upstreamOrigin } from "./test-upstream"
import { readLimited } from "./upstream"

/** A probe reads the plan for one key at a time; the plan itself is per workspace. */
export const PLAN_PROBE_IDLE_MS = 60 * 60 * 1000
export const PLAN_PROBE_RETRY_MS = 15 * 1000
export const PLAN_PROBE_ATTEMPTS = 3
export const PLAN_PROBE_TIMEOUT_MS = 20_000
export const PLAN_PROBE_MAX_BYTES = 1024 * 1024
const CHECK_MS = 60 * 1000
/** The probe prompt is tiny; this only keeps a catalog entry with no context out of the list. */
const MIN_CONTEXT = 8_000
const PROMPT = "reply with the single word: ok"

export interface PlanProbeOptions {
  pool: Pool
  catalog: () => readonly OpencodeModel[]
  refreshCatalog?: () => Promise<void>
  clock?: Clock
  fetcher?: typeof fetch
}

type ProbeResult =
  | { kind: "plan"; source: string }
  | { kind: "invalid" }
  | { kind: "no-go" }
  | { kind: "retry" }

/**
 * Learns which plan pays for an OpenCode key. The same value arrives free on every inference
 * response; a probe only runs when the key has been idle for an hour, so a busy key never sends one.
 * A new key is probed at once. Failures retry across the cheapest candidates before waiting an hour.
 */
export class PlanProbe {
  private readonly pool: Pool
  private readonly catalog: () => readonly OpencodeModel[]
  private readonly refreshCatalog: (() => Promise<void>) | undefined
  private readonly clock: Clock
  private readonly fetcher: typeof fetch
  private timer: TimerHandle | null = null
  private readonly dueAt = new Map<string, number>()
  private readonly inFlight = new Set<string>()
  private stopped = false

  constructor(options: PlanProbeOptions) {
    this.pool = options.pool
    this.catalog = options.catalog
    this.refreshCatalog = options.refreshCatalog
    this.clock = options.clock ?? systemClock
    this.fetcher = options.fetcher ?? fetch
  }

  start(): void {
    if (this.timer) return
    this.stopped = false
    this.tick()
    this.timer = this.clock.setInterval(() => this.tick(), CHECK_MS)
  }

  stop(): void {
    this.stopped = true
    if (!this.timer) return
    this.clock.clearInterval(this.timer)
    this.timer = null
  }

  /** A new or rotated key is checked at once instead of waiting for the idle hour. */
  probe(keyID: string): void {
    if (this.stopped || this.inFlight.has(keyID)) return
    void this.run(keyID)
  }

  private tick(): void {
    if (this.stopped) return
    const now = this.clock.now()
    for (const state of this.pool.list()) {
      if (this.inFlight.has(state.id)) continue
      // Traffic re-learns the plan for free, so it also postpones the next probe an hour.
      const idleAt = state.lastUsedAt ? state.lastUsedAt + PLAN_PROBE_IDLE_MS : 0
      const due = Math.max(this.dueAt.get(state.id) ?? 0, idleAt)
      if (now < due) continue
      void this.run(state.id)
    }
  }

  private async run(keyID: string): Promise<void> {
    this.inFlight.add(keyID)
    let nextDue = this.clock.now() + PLAN_PROBE_IDLE_MS
    try {
      const state = this.pool.get(keyID)
      if (!state) return
      let candidates = planProbeCandidates(this.catalog())
      if (candidates.length === 0) {
        // The catalog may simply not have loaded yet; a minute is enough to try again.
        await this.refreshCatalog?.().catch(() => undefined)
        candidates = planProbeCandidates(this.catalog())
      }
      if (candidates.length === 0) {
        // The shared catalog is fetched with the first key; this key may still see the public list.
        const listed = await fetchGoCatalog(this.fetcher, state.key).catch(() => undefined)
        candidates = planProbeCandidates(listed ?? [])
      }
      if (candidates.length === 0) {
        nextDue = this.clock.now() + 60_000
        return
      }
      for (let attempt = 0; attempt < PLAN_PROBE_ATTEMPTS; attempt++) {
        if (this.stopped) return
        if (attempt > 0) await this.clock.sleep(PLAN_PROBE_RETRY_MS)
        if (this.stopped) return
        const model = candidates[attempt % candidates.length]!
        const result = await this.ask(state.key, model.id)
        if (result.kind === "plan") {
          this.pool.setBillingSource(keyID, result.source)
          return
        }
        if (result.kind === "invalid") return
        if (result.kind === "no-go") {
          this.pool.setBillingSource(keyID, "none")
          return
        }
      }
    } finally {
      this.inFlight.delete(keyID)
      this.dueAt.set(keyID, nextDue)
    }
  }

  private async ask(key: string, modelID: string): Promise<ProbeResult> {
    const controller = new AbortController()
    const timeout = this.clock.setTimeout(() => controller.abort(), PLAN_PROBE_TIMEOUT_MS)
    try {
      const response = await this.fetcher(`${upstreamOrigin("opencode")}/inference/go/openai/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          accept: "application/json",
          "content-type": "application/json",
          // The inference route refuses requests without a session id.
          "x-opencode-session": `ses_probe_${crypto.randomUUID()}`,
        },
        body: JSON.stringify({
          model: modelID,
          max_tokens: 1,
          messages: [{ role: "user", content: PROMPT }],
        }),
        signal: controller.signal,
      })
      if (response.status === 401) return { kind: "invalid" }
      // Go answers 403 for a workspace without a Go subscription; there is no plan to show.
      if (response.status === 403) return { kind: "no-go" }
      if (!response.ok) return { kind: "retry" }
      const bytes = await readLimited(response, PLAN_PROBE_MAX_BYTES)
      let value: unknown
      try {
        value = JSON.parse(new TextDecoder().decode(bytes))
      } catch {
        return { kind: "retry" }
      }
      const source = billingSourceOf(value)
      return source ? { kind: "plan", source } : { kind: "retry" }
    } catch {
      return { kind: "retry" }
    } finally {
      this.clock.clearTimeout(timeout)
    }
  }
}

/**
 * The cheapest paid models first. Free models are left out because a free request reports `free`
 * rather than the subscription that pays for paid calls; models that train on request data are left
 * out because the workspace privacy default refuses them. Prices are per million tokens, and input
 * dominates because the probe sends a prompt and receives one token.
 */
export function planProbeCandidates(models: readonly OpencodeModel[]): OpencodeModel[] {
  const priced: OpencodeModel[] = []
  const seen = new Set<string>()
  for (const model of models) {
    if (seen.has(model.id)) continue
    seen.add(model.id)
    if (model.type && model.type !== "chat") continue
    if (model.inputPrice === undefined || model.outputPrice === undefined) continue
    if (model.inputPrice <= 0 && model.outputPrice <= 0) continue
    if (model.training === true) continue
    if ((model.context ?? 0) < MIN_CONTEXT) continue
    priced.push(model)
  }
  priced.sort((a, b) => score(a) - score(b) || a.id.localeCompare(b.id))
  return priced.slice(0, PLAN_PROBE_ATTEMPTS)
}

function score(model: OpencodeModel): number {
  return (model.inputPrice ?? 0) + (model.outputPrice ?? 0) / 10
}
