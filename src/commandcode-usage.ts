import { systemClock, type Clock } from "./clock"
import { upstreamOrigin } from "./test-upstream"
import type { Meter, Usage } from "./pool"
import { readLimited } from "./upstream"
import { UsageError, type Fetcher } from "./usage"

export const COMMANDCODE_USAGE_TIMEOUT_MS = 10_000
export const COMMANDCODE_USAGE_MAX_BYTES = 1024 * 1024
/** An account does not change owner; one whoami per key per hour is enough. */
export const COMMANDCODE_ORG_TTL_MS = 60 * 60 * 1000
/** Back off this key for 10 minutes after a failed usage fetch, so a changed route cannot spam. */
export const COMMANDCODE_USAGE_BACKOFF_MS = 10 * 60 * 1000

// These are the routes the official CLI uses for its own `/usage` screen. They are not in the
// public docs, so every failure is reported as "usage unknown" and never changes key eligibility.
const WHOAMI_PATH = "/alpha/whoami?limits=1"
const CREDITS_PATH = "/alpha/billing/credits"
const SUBSCRIPTIONS_PATH = "/alpha/billing/subscriptions"
const SUMMARY_PATH = "/alpha/usage/summary"

export interface CommandcodeUsage {
  usage: Usage
  /** Plan name and remaining credits, for the page. */
  note: string | null
  /** Windows are account-wide, so every key of the same account reports the same numbers. */
  orgID: string | null
}

interface WindowLimit {
  used: number
  cap: number
  /** Epoch milliseconds, 0 when the API does not say. */
  resetAt: number
}

interface Credits {
  monthlyRemaining: number
  purchasedRemaining: number
  freeRemaining: number
  windowLimits: { fiveHour: WindowLimit | null; weekly: WindowLimit | null } | null
}

interface OrgCache {
  at: number
  orgID: string | null
}

interface Failure {
  retryAt: number
}

interface Snapshot {
  at: number
  value: CommandcodeUsage
}

/**
 * Reads the account usage behind a CommandCode key.
 *
 * The same key authenticates the CLI and the API, so a key added to this gateway can read the
 * account's real 5-hour, weekly and monthly figures. One reader per pool keeps an account-wide
 * memo: N keys of the same account produce one set of requests, not N.
 */
export class CommandcodeUsageReader {
  private readonly fetcher: Fetcher
  private readonly clock: Clock
  private readonly orgs = new Map<string, OrgCache>()
  private readonly failures = new Map<string, Failure>()
  private readonly snapshots = new Map<string, Snapshot>()

  constructor(
    fetcher: Fetcher = fetch,
    clock: Clock = systemClock,
    /** How long one account snapshot stays fresh. Matches the poll interval. */
    private readonly ttlMs = 60_000,
  ) {
    this.fetcher = fetcher
    this.clock = clock
  }

  /** True when this key is backing off after a failed usage fetch. */
  cooling(keyID: string): boolean {
    const failure = this.failures.get(keyID)
    if (!failure) return false
    if (this.clock.now() < failure.retryAt) return true
    this.failures.delete(keyID)
    return false
  }

  forget(keyID: string): void {
    this.orgs.delete(keyID)
    this.failures.delete(keyID)
  }

  /**
   * Account windows are shared by every key of the same account, so a snapshot is reused for
   * the rest of the polling cycle instead of repeating the same requests per key.
   */
  async read(keyID: string, key: string, signal?: AbortSignal): Promise<CommandcodeUsage> {
    const orgID = await this.orgID(keyID, key, signal)
    const scope = orgID ?? `key:${keyID}`
    const cached = this.snapshots.get(scope)
    const now = this.clock.now()
    if (cached && now - cached.at < this.ttlMs) return cached.value
    const value = await fetchCcUsage(key, this.fetcher, { orgID, clock: this.clock, signal })
    this.snapshots.set(scope, { at: now, value })
    return value
  }

  fail(keyID: string): void {
    this.failures.set(keyID, { retryAt: this.clock.now() + COMMANDCODE_USAGE_BACKOFF_MS })
  }

  private async orgID(keyID: string, key: string, signal?: AbortSignal): Promise<string | null> {
    const now = this.clock.now()
    const cached = this.orgs.get(keyID)
    if (cached && now - cached.at < COMMANDCODE_ORG_TTL_MS) return cached.orgID
    const orgID = await fetchOrgID(key, this.fetcher, this.clock, signal).catch(() => null)
    this.orgs.set(keyID, { at: now, orgID })
    return orgID
  }
}

async function fetchOrgID(
  key: string,
  fetcher: Fetcher,
  clock: Clock,
  signal?: AbortSignal,
): Promise<string | null> {
  const value = await request(key, WHOAMI_PATH, fetcher, clock, signal)
  return isObject(value) && isObject(value.org) && typeof value.org.id === "string" ? value.org.id : null
}

export async function fetchCcUsage(
  key: string,
  fetcher: Fetcher = fetch,
  options: { orgID?: string | null; clock?: Clock; signal?: AbortSignal } = {},
): Promise<CommandcodeUsage> {
  const clock = options.clock ?? systemClock
  const orgID = options.orgID ?? (await fetchOrgID(key, fetcher, clock, options.signal))
  const [credits, subscription] = await Promise.all([
    fetchCredits(key, orgID, fetcher, clock, options.signal),
    fetchSubscription(key, orgID, fetcher, clock, options.signal).catch(() => null),
  ])
  const spent = subscription?.periodStart
    ? await fetchSpent(key, orgID, subscription.periodStart, fetcher, clock, options.signal).catch(() => null)
    : null
  return { usage: toUsage(credits, spent, subscription), note: describe(credits, subscription), orgID }
}

async function fetchCredits(
  key: string,
  orgID: string | null,
  fetcher: Fetcher,
  clock: Clock,
  signal?: AbortSignal,
): Promise<Credits> {
  const value = await request(key, withOrg(CREDITS_PATH, orgID), fetcher, clock, signal)
  if (!isObject(value) || !isObject(value.credits)) throw new UsageError("parse", "usage response has no credits")
  const credits = value.credits
  // The CLI reads windowLimits from the response root, not from inside `credits`.
  const limits = isObject(value.windowLimits) ? value.windowLimits : isObject(credits.windowLimits) ? credits.windowLimits : null
  return {
    monthlyRemaining: numberOr(credits.monthlyCredits),
    purchasedRemaining: numberOr(credits.purchasedCredits),
    freeRemaining: numberOr(credits.freeCredits),
    windowLimits: limits
      ? { fiveHour: parseWindow(limits.fiveHour), weekly: parseWindow(limits.weekly) }
      : null,
  }
}

async function fetchSubscription(
  key: string,
  orgID: string | null,
  fetcher: Fetcher,
  clock: Clock,
  signal?: AbortSignal,
): Promise<Subscription> {
  const value = await request(key, withOrg(SUBSCRIPTIONS_PATH, orgID), fetcher, clock, signal)
  if (!isObject(value) || !isObject(value.data)) return { planName: null, periodStart: null, periodEnd: null }
  const data = value.data
  const planID = typeof data.planId === "string" ? data.planId : ""
  const active = typeof data.status === "string" && data.status !== "canceled"
  return {
    planName: active && planID ? planLabel(planID) : null,
    periodStart: dateOrNull(data.currentPeriodStart),
    // The credits endpoint reports no monthly reset; the billing period end is the only source.
    periodEnd: dateOrNull(data.currentPeriodEnd),
  }
}

/** Cost already spent inside the current billing period, in dollars. */
async function fetchSpent(
  key: string,
  orgID: string | null,
  since: number,
  fetcher: Fetcher,
  clock: Clock,
  signal?: AbortSignal,
): Promise<number | null> {
  const params = new URLSearchParams({ since: new Date(since).toISOString() })
  if (orgID) params.set("orgId", orgID)
  const value = await request(key, `${SUMMARY_PATH}?${params.toString()}`, fetcher, clock, signal)
  if (!isObject(value)) return null
  const source = isObject(value.data) ? value.data : value
  const total = Number(source.totalCost)
  return Number.isFinite(total) ? total : null
}

interface Subscription {
  planName: string | null
  periodStart: number | null
  /** End of the current billing period: the monthly window's reset. */
  periodEnd: number | null
}

async function request(
  key: string,
  path: string,
  fetcher: Fetcher,
  clock: Clock,
  external?: AbortSignal,
): Promise<unknown> {
  const controller = new AbortController()
  const timeout = clock.setTimeout(() => controller.abort(), COMMANDCODE_USAGE_TIMEOUT_MS)
  const abort = () => controller.abort()
  external?.addEventListener("abort", abort, { once: true })
  try {
    const response = await fetcher(new URL(path, upstreamOrigin("commandcode")).toString(), {
      method: "GET",
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      redirect: "manual",
      signal: controller.signal,
    })
    if (response.status >= 300 && response.status < 400) {
      throw new UsageError("http", "usage redirect is not allowed", response.status)
    }
    if (!response.ok) {
      throw new UsageError("http", `usage request failed with status ${response.status}`, response.status)
    }
    const bytes = await readLimited(response, COMMANDCODE_USAGE_MAX_BYTES)
    if (bytes.byteLength >= COMMANDCODE_USAGE_MAX_BYTES) throw new UsageError("parse", "usage response exceeds 1 MiB")
    try {
      return JSON.parse(new TextDecoder().decode(bytes))
    } catch {
      throw new UsageError("parse", "usage response is not valid JSON")
    }
  } catch (error) {
    if (error instanceof UsageError) throw error
    throw new UsageError("network", error instanceof Error ? error.message : String(error))
  } finally {
    clock.clearTimeout(timeout)
    external?.removeEventListener("abort", abort)
  }
}

function withOrg(path: string, orgID: string | null): string {
  return orgID ? `${path}?orgId=${encodeURIComponent(orgID)}` : path
}

function parseWindow(value: unknown): WindowLimit | null {
  if (!isObject(value)) return null
  const cap = numberOr(value.cap)
  if (cap <= 0) return null
  return { used: numberOr(value.used), cap, resetAt: dateOrNull(value.resetAt) ?? 0 }
}

function toUsage(credits: Credits, spent: number | null, subscription: Subscription | null): Usage {
  const remaining = credits.monthlyRemaining + credits.purchasedRemaining + credits.freeRemaining
  return {
    rolling: windowMeter(credits.windowLimits?.fiveHour),
    weekly: windowMeter(credits.windowLimits?.weekly),
    // Dollars are the only real monthly figure. Without a period total the ratio is unknown,
    // so the window stays null instead of showing a made-up percentage. The reset comes from the
    // billing period end: the credits payload carries none.
    monthly:
      spent === null || spent + remaining <= 0
        ? null
        : ratioMeter(spent, spent + remaining, subscription?.periodEnd ?? 0),
  }
}

function windowMeter(window: WindowLimit | null | undefined): Meter | null {
  if (!window) return null
  return ratioMeter(window.used, window.cap, window.resetAt)
}

function ratioMeter(used: number, total: number, resetsAt = 0): Meter {
  const percent = Math.min(100, Math.max(0, (used / total) * 100))
  return { percent, limited: percent >= 100, resetsAt }
}

function describe(credits: Credits, subscription: Subscription | null): string | null {
  const remaining = credits.monthlyRemaining + credits.purchasedRemaining + credits.freeRemaining
  const name = subscription?.planName ? `${subscription.planName} plan · ` : ""
  return `${name}$${remaining.toFixed(2)} credits left`
}

function planLabel(planID: string): string {
  const normalized = planID.toLowerCase().replace(/_/g, "-")
  const known: Array<[string, string]> = [
    ["individual-go-v1", "Go"],
    ["individual-go", "Go"],
    ["individual-goat", "GOAT"],
    ["individual-pro-v1", "Pro"],
    ["individual-pro", "Pro"],
    ["individual-provider", "Provider"],
    ["individual-max", "Max"],
    ["individual-ultra", "Ultra"],
    ["teams-pro", "Teams Pro"],
  ]
  // Longest prefix wins: "individual-goat" also starts with "individual-go", but it is its own plan.
  const match = known
    .filter(([prefix]) => normalized.startsWith(prefix))
    .sort((a, b) => b[0].length - a[0].length)[0]
  if (match) return match[1]
  return normalized
    .replace(/^individual-/, "")
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ")
}

function dateOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value > 0 ? value : null
  if (typeof value !== "string" || !value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function numberOr(value: unknown): number {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
