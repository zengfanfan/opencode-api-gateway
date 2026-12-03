import { systemClock, type Clock } from "./clock"
import type { Config } from "./config"
import type { StoredKey } from "./store-file"
import { maskKey } from "./redact"

export interface Meter {
  percent: number
  limited: boolean
  resetsAt: number
}

/** A window the upstream does not expose is `null`, never a fabricated zero. */
export interface Usage {
  rolling: Meter | null
  weekly: Meter | null
  monthly: Meter | null
}

export type KeyStatus = "ok" | "near" | "limited" | "invalid" | "unavailable" | "error" | "unknown"

export interface KeyState {
  id: string
  label: string
  key: string
  workspaceID?: string
  usage?: Usage
  usageAt?: number
  usageError?: string
  /** Human summary from the usage endpoint (plan name, credits left). Null when unknown. */
  usageNote?: string
  /** `opencode.billing_source` last seen for this key: go, go-plus, balance, free, byok, none. */
  billingSource?: string
  cooldownUntil?: number
  invalidUntil?: number
  noGoUntil?: number
  modelCooldowns: Map<string, number>
  lastUsedAt?: number
  lastStatus: KeyStatus
}

export interface KeyView {
  id: string
  label: string
  masked: string
  order: number
  status: KeyStatus
  workspaceID: string | null
  usage: Usage | null
  usageNote: string | null
  billingSource: string | null
  error: string | null
  lastUsedAt: number | null
}

export interface CombinedWindow {
  percent: number
  remaining: number
}

export interface Aggregate {
  keys: number
  total: number
  available: number
  unknown: number
  rolling: CombinedWindow | null
  weekly: CombinedWindow | null
  monthly: CombinedWindow | null
}

export type Selection =
  | { kind: "selected"; key: KeyState }
  | { kind: "limited"; retryAfterSeconds: number }
  | { kind: "unusable" }

const BINDING_TTL = 12 * 60 * 60 * 1000
const BINDING_LIMIT = 10_000

export class Pool {
  private states = new Map<string, KeyState>()
  private order: string[] = []
  private bindings = new Map<string, { keyID: string; at: number }>()
  private readonly clock: Clock
  private readonly config: Config

  constructor(config: Config, clock: Clock = systemClock) {
    this.config = config
    this.clock = clock
  }

  sync(records: readonly StoredKey[]): void {
    const keep = new Set(records.map((item) => item.id))
    for (const id of [...this.states.keys()]) {
      if (!keep.has(id)) this.states.delete(id)
    }
    this.order = records.map((item) => {
      const existing = this.states.get(item.id)
      if (existing) {
        existing.label = item.label
        existing.key = item.key
        existing.workspaceID = item.workspaceID
        return item.id
      }
      const state: KeyState = {
        id: item.id,
        label: item.label,
        key: item.key,
        workspaceID: item.workspaceID,
        modelCooldowns: new Map(),
        lastStatus: "unknown",
      }
      this.states.set(item.id, state)
      return item.id
    })
    for (const [sessionKey, binding] of this.bindings) {
      if (!this.states.has(binding.keyID)) this.bindings.delete(sessionKey)
    }
  }

  list(): readonly KeyState[] {
    return this.order.map((id) => this.states.get(id)).filter((item): item is KeyState => item !== undefined)
  }

  candidates(modelID: string, sessionKey?: string): KeyState[] {
    const now = this.clock.now()
    const eligible = this.list().filter((state) => this.isEligible(state, modelID, now))
    if (eligible.length === 0) return []
    const bound = sessionKey ? this.boundKey(sessionKey, now) : undefined
    if (bound && eligible.some((state) => state.id === bound.id)) {
      this.touchBinding(sessionKey!, bound.id, now)
      return [bound, ...eligible.filter((state) => state.id !== bound.id)]
    }
    const headroom = eligible.length === 1 ? 0 : this.config.headroomPercent
    const preferred = eligible.find((state) => this.belowHeadroom(state, headroom))
    if (!preferred || eligible[0] === preferred) return eligible
    return [preferred, ...eligible.filter((state) => state.id !== preferred.id)]
  }

  get(id: string): KeyState | undefined {
    return this.states.get(id)
  }

  select(modelID: string, sessionKey?: string): Selection {
    const now = this.clock.now()
    const states = this.list()
    if (states.length === 0) return { kind: "unusable" }
    const eligible = (state: KeyState) => this.isEligible(state, modelID, now)
    const bound = sessionKey ? this.boundKey(sessionKey, now) : undefined
    if (bound && eligible(bound)) {
      this.touchBinding(sessionKey!, bound.id, now)
      return { kind: "selected", key: bound }
    }
    const headroom = states.length === 1 ? 0 : this.config.headroomPercent
    const preferred = states.find((state) => eligible(state) && this.belowHeadroom(state, headroom))
    if (preferred) return { kind: "selected", key: preferred }
    const fallback = states.find((state) => eligible(state))
    if (fallback) return { kind: "selected", key: fallback }
    if (states.every((state) => this.isLimited(state))) {
      let earliest = Number.POSITIVE_INFINITY
      for (const state of states) {
        for (const meter of metersOf(state)) {
          if ((meter.limited || meter.percent >= 100) && meter.resetsAt > now) earliest = Math.min(earliest, meter.resetsAt)
        }
      }
      const fallbackSeconds = Number.isFinite(earliest) ? Math.ceil((earliest - now) / 1000) : 60
      return { kind: "limited", retryAfterSeconds: clamp(fallbackSeconds, 1, 3600) }
    }
    return { kind: "unusable" }
  }

  bind(sessionKey: string | undefined, keyID: string): void {
    if (!sessionKey || !this.states.has(keyID)) return
    this.touchBinding(sessionKey, keyID, this.clock.now())
  }

  markAttempt(keyID: string): void {
    const state = this.states.get(keyID)
    if (state) state.lastUsedAt = this.clock.now()
  }

  markSuccess(keyID: string, modelID: string): void {
    const state = this.states.get(keyID)
    if (!state) return
    state.cooldownUntil = undefined
    state.invalidUntil = undefined
    state.noGoUntil = undefined
    state.modelCooldowns.delete(modelID)
    state.lastStatus = recomputeStatus(state, 100 - this.headroom())
  }

  markInvalid(keyID: string, seconds = 300): void {
    const state = this.states.get(keyID)
    if (!state) return
    state.invalidUntil = this.clock.now() + seconds * 1000
    state.lastStatus = "invalid"
  }

  markNoGo(keyID: string, seconds = 60): void {
    const state = this.states.get(keyID)
    if (!state) return
    state.noGoUntil = this.clock.now() + seconds * 1000
    state.lastStatus = "unavailable"
  }

  markTransient(keyID: string, seconds = 30): void {
    const state = this.states.get(keyID)
    if (!state) return
    state.cooldownUntil = this.clock.now() + seconds * 1000
    state.lastStatus = "error"
  }

  markRateLimited(keyID: string, seconds = 60): void {
    const state = this.states.get(keyID)
    if (!state) return
    state.cooldownUntil = this.clock.now() + seconds * 1000
    state.lastStatus = "limited"
  }

  markModelCooldown(keyID: string, modelID: string, seconds = 600): void {
    const state = this.states.get(keyID)
    if (!state) return
    state.modelCooldowns.set(modelID, this.clock.now() + seconds * 1000)
  }

  /**
   * `authoritative` means the usage read also proves the key works (OpenCode). CommandCode
   * usage is informational only, so it must not clear cooldowns the proxy set from real requests.
   */
  setUsage(keyID: string, usage: Usage, note?: string, authoritative = true): void {
    const state = this.states.get(keyID)
    if (!state) return
    state.usage = usage
    state.usageNote = note
    state.usageAt = this.clock.now()
    state.usageError = undefined
    if (authoritative) {
      state.invalidUntil = undefined
      state.noGoUntil = undefined
      state.cooldownUntil = undefined
      state.lastStatus = recomputeStatus(state, 100 - this.headroom())
    }
  }

  setUsageError(keyID: string, message: string): void {
    const state = this.states.get(keyID)
    if (!state) return
    state.usageError = message
  }

  /** The billing source is learned from real responses and probes; it never changes eligibility. */
  setBillingSource(keyID: string, source: string): void {
    const state = this.states.get(keyID)
    if (!state || state.billingSource === source) return
    state.billingSource = source
  }

  refreshKeyCooldown(keyID: string, seconds: number): void {
    const state = this.states.get(keyID)
    if (!state) return
    state.cooldownUntil = this.clock.now() + seconds * 1000
  }

  latestUsageAt(): number {
    let latest = 0
    for (const state of this.states.values()) latest = Math.max(latest, state.usageAt ?? 0)
    return latest
  }

  views(): KeyView[] {
    const now = this.clock.now()
    return this.list().map((state, index) => ({
      id: state.id,
      label: state.label,
      masked: maskKey(state.key),
      order: index,
      status: this.effectiveStatus(state, now),
      workspaceID: state.workspaceID ?? null,
      usage: state.usage ?? null,
      usageNote: state.usageNote ?? null,
      billingSource: state.billingSource ?? null,
      error: state.usageError ?? null,
      lastUsedAt: state.lastUsedAt ?? null,
    }))
  }

  aggregate(): Aggregate {
    const now = this.clock.now()
    const states = this.list()
    const included = states.filter((state) => state.usage && !this.isInvalid(state, now) && !this.isNoGo(state, now))
    const unknown = states.filter((state) => !state.usage).length
    const available = states.filter((state) => !this.isLimited(state) && !this.isInvalid(state, now) && !this.isNoGo(state, now)).length
    const window = (pick: (usage: Usage) => Meter | null): CombinedWindow | null => {
      const meters = included.map((state) => pick(state.usage!)).filter((meter): meter is Meter => meter !== null)
      if (meters.length === 0) return null
      let total = 0
      for (const meter of meters) {
        total += meter.limited ? 100 : clamp(meter.percent, 0, 100)
      }
      const percent = round1(total / meters.length)
      return { percent, remaining: round1(100 - percent) }
    }
    return {
      keys: included.length,
      total: states.length,
      available,
      unknown,
      rolling: window((usage) => usage.rolling),
      weekly: window((usage) => usage.weekly),
      monthly: window((usage) => usage.monthly),
    }
  }

  /** Cooldowns expire on their own; a poller-less upstream must not show stale limited/error forever. */
  private effectiveStatus(state: KeyState, now: number): KeyStatus {
    if (this.isInvalid(state, now)) return "invalid"
    if (this.isNoGo(state, now)) return "unavailable"
    if (state.cooldownUntil !== undefined && state.cooldownUntil > now) {
      return state.lastStatus === "limited" ? "limited" : "error"
    }
    if (!state.usage) return "unknown"
    return recomputeStatus(state, 100 - this.headroom())
  }

  private isEligible(state: KeyState, modelID: string, now: number): boolean {    if (this.isInvalid(state, now) || this.isNoGo(state, now)) return false
    if (this.isLimited(state)) return false
    if (state.cooldownUntil !== undefined && state.cooldownUntil > now) return false
    const model = state.modelCooldowns.get(modelID)
    return model === undefined || model <= now
  }

  private isLimited(state: KeyState): boolean {
    const now = this.clock.now()
    if (state.lastStatus === "limited" && state.cooldownUntil !== undefined && state.cooldownUntil > now) return true
    return metersOf(state).some((meter) => meter.limited || meter.percent >= 100)
  }

  private isInvalid(state: KeyState, now: number): boolean {
    return state.invalidUntil !== undefined && state.invalidUntil > now
  }

  private isNoGo(state: KeyState, now: number): boolean {
    return state.noGoUntil !== undefined && state.noGoUntil > now
  }

  private belowHeadroom(state: KeyState, headroom: number): boolean {
    const usage = state.usage
    if (!usage) return true
    return metersOf(state).every((meter) => meter.percent < 100 - headroom)
  }

  private headroom(): number {
    return this.states.size === 1 ? 0 : this.config.headroomPercent
  }

  private boundKey(sessionKey: string, now: number): KeyState | undefined {
    const binding = this.bindings.get(sessionKey)
    if (!binding) return undefined
    if (now - binding.at > BINDING_TTL) {
      this.bindings.delete(sessionKey)
      return undefined
    }
    return this.states.get(binding.keyID)
  }

  private touchBinding(sessionKey: string, keyID: string, now: number): void {
    this.bindings.delete(sessionKey)
    this.bindings.set(sessionKey, { keyID, at: now })
    while (this.bindings.size > BINDING_LIMIT) {
      const first = this.bindings.keys().next().value
      if (first === undefined) break
      this.bindings.delete(first)
    }
  }
}

export function metersOf(state: KeyState): Meter[] {
  const usage = state.usage
  if (!usage) return []
  return [usage.rolling, usage.weekly, usage.monthly].filter((meter): meter is Meter => meter !== null)
}

function recomputeStatus(state: KeyState, threshold: number): KeyStatus {
  const usage = state.usage
  if (!usage) return "unknown"
  const meters = metersOf(state)
  if (meters.some((meter) => meter.limited || meter.percent >= 100)) return "limited"
  if (meters.some((meter) => meter.percent >= threshold)) return "near"
  return "ok"
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}
