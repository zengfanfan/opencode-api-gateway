import type { AdminContext } from "./admin"
import type { Meter, Usage } from "./pool"
import type { UpstreamID } from "./upstream-id"

/** The body of `/usage`, shared by the one-shot route and the event stream. */
export function usagePayload(context: AdminContext): { body: unknown; text: string } | undefined {
  const snapshot = context.store.snapshot()
  if (!snapshot.available) return undefined
  const opencode = context.pools.opencode
  const commandcode = context.pools.commandcode
  opencode.sync(context.store.keysFor("opencode"))
  commandcode.sync(context.store.keysFor("commandcode"))
  // One list in the user's own order: the data file already stores keys in that order, and the
  // platform is an internal detail the page never shows.
  const views = new Map<string, ReturnType<typeof opencode.views>[number] & { upstream: UpstreamID }>()
  for (const view of opencode.views()) views.set(view.id, { ...view, upstream: "opencode" })
  for (const view of commandcode.views()) views.set(view.id, { ...view, upstream: "commandcode" })
  const keys = snapshot.keys.flatMap((item) => {
    const view = views.get(item.id)
    return view ? [view] : []
  })
  const body = {
    updatedAt: Math.max(opencode.latestUsageAt(), commandcode.latestUsageAt()),
    keys,
    combined: combine(keys),
  }
  return { body, text: JSON.stringify(body) }
}

/**
 * Every key counts the same, whichever platform it belongs to. Each window is averaged on its own
 * from the per-key meters, so a key with no data for that window is left out instead of counted as
 * zero. Averaging per-key values avoids rounding each platform first and then averaging the two
 * rounded numbers, which would shift the result by up to 0.1.
 */
function combine(keys: ReadonlyArray<{ status: string; upstream: UpstreamID; usage: Usage | null }>) {
  const counted = keys.filter((key) => key.usage && key.status !== "invalid" && key.status !== "unavailable")
  const now = Date.now()
  const window = (pick: (usage: Usage) => Meter | null): { percent: number; remaining: number; resetsAt: number } | null => {
    const meters = counted
      .map((key) => pick(key.usage!))
      .filter((meter): meter is Meter => meter !== null)
    if (meters.length === 0) return null
    const total = meters.reduce((sum, meter) => sum + (meter.limited ? 100 : clamp(meter.percent, 0, 100)), 0)
    const percent = round1(total / meters.length)
    // Keys reset independently; the combined bar resets when the first one frees quota.
    const future = meters.map((meter) => meter.resetsAt).filter((at) => at > now)
    return { percent, remaining: round1(100 - percent), resetsAt: future.length > 0 ? Math.min(...future) : 0 }
  }
  return {
    keys: counted.length,
    total: keys.length,
    available: keys.filter((key) => key.status !== "limited" && key.status !== "invalid" && key.status !== "unavailable").length,
    unknown: keys.filter((key) => !key.usage).length,
    rolling: window((usage) => usage.rolling),
    weekly: window((usage) => usage.weekly),
    monthly: window((usage) => usage.monthly),
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}
