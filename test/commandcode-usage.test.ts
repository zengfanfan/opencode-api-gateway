import { afterEach, describe, expect, test } from "bun:test"
import { CommandcodeUsageReader, fetchCcUsage } from "../src/commandcode-usage"
import type { Fetcher } from "../src/usage"

const ORG = "org_123"
const SINCE = "2026-11-01T00:00:00.000Z"
const PERIOD_START = Date.parse(SINCE)
/** When the current billing period ends; the credits payload never carries this. */
const UNTIL = "2026-12-01T00:00:00.000Z"
const PERIOD_END = Date.parse(UNTIL)

const whoami = JSON.stringify({ org: { id: ORG, login: "zeng" } })
const credits = JSON.stringify({
  credits: {
    planId: "individual-pro",
    monthlyCredits: 12.5,
    purchasedCredits: 3,
    freeCredits: 1.5,
  },
  // The real response keeps the window limits at the body root, next to `credits`.
  windowLimits: {
    fiveHour: { used: 2, cap: 20, resetAt: 1_800_000 },
    weekly: { used: 9, cap: 50, resetAt: 1_900_000 },
  },
})
const subscription = JSON.stringify({
  data: { planId: "individual-pro", status: "active", currentPeriodStart: SINCE, currentPeriodEnd: UNTIL },
})
const summary = JSON.stringify({ totalCost: 5 })

function makeFetcher(overrides: Record<string, () => Response> = {}): Fetcher {
  return async (input) => {
    const url = new URL(String(input))
    if (overrides[url.pathname]) return overrides[url.pathname]!()
    if (url.pathname === "/alpha/whoami") return new Response(whoami, { status: 200 })
    if (url.pathname === "/alpha/billing/credits") return new Response(credits, { status: 200 })
    if (url.pathname === "/alpha/billing/subscriptions") return new Response(subscription, { status: 200 })
    if (url.pathname === "/alpha/usage/summary") return new Response(summary, { status: 200 })
    return new Response("not found", { status: 404 })
  }
}

describe("CommandCode usage", () => {
  test("maps the account windows into the shared usage shape", async () => {
    const result = await fetchCcUsage("cmd_key", makeFetcher())
    expect(result.orgID).toBe(ORG)
    expect(result.usage.rolling?.percent).toBe(10)
    expect(result.usage.rolling?.limited).toBe(false)
    expect(result.usage.rolling?.resetsAt).toBe(1_800_000)
    expect(result.usage.weekly?.percent).toBe(18)
    // 5 spent of 5 spent + 17 remaining.
    expect(result.usage.monthly?.percent).toBeCloseTo(22.7, 1)
    // The monthly reset is the billing period end: the credits payload has no reset of its own.
    expect(result.usage.monthly?.resetsAt).toBe(PERIOD_END)
    expect(result.note).toBe("Pro plan · $17.00 credits left")
  })

  test("shows the plan the subscription names, not a shorter plan it happens to start with", async () => {
    const result = await fetchCcUsage("cmd_key", makeFetcher({
      "/alpha/billing/subscriptions": () =>
        new Response(JSON.stringify({ data: { planId: "individual-goat", status: "active", currentPeriodStart: SINCE, currentPeriodEnd: UNTIL } }), { status: 200 }),
    }))
    expect(result.note).toBe("Goat plan · $17.00 credits left")
  })

  test("every plan id is read as itself, so a future plan needs no code change", async () => {
    const planNote = async (planId: string) => {
      const result = await fetchCcUsage("cmd_key", makeFetcher({
        "/alpha/billing/subscriptions": () =>
          new Response(JSON.stringify({ data: { planId, status: "active", currentPeriodStart: SINCE, currentPeriodEnd: UNTIL } }), { status: 200 }),
      }))
      return result.note
    }
    expect(await planNote("individual-go")).toBe("Go plan · $17.00 credits left")
    expect(await planNote("individual-go-v1")).toBe("Go plan · $17.00 credits left")
    expect(await planNote("individual-ultra")).toBe("Ultra plan · $17.00 credits left")
    expect(await planNote("teams-pro")).toBe("Teams Pro plan · $17.00 credits left")
    expect(await planNote("individual-hyper")).toBe("Hyper plan · $17.00 credits left")
  })

  test("a monthly window with no period end reports no reset instead of a date", async () => {
    // Inventing one would show a countdown to a time nobody promised.
    const result = await fetchCcUsage(
      "cmd_key",
      makeFetcher({
        "/alpha/billing/subscriptions": () =>
          new Response(JSON.stringify({ data: { planId: "individual-pro", status: "active", currentPeriodStart: SINCE } }), { status: 200 }),
      }),
    )
    expect(result.usage.monthly?.percent).toBeCloseTo(22.7, 1)
    expect(result.usage.monthly?.resetsAt).toBe(0)
  })

  test("keeps a window unknown instead of inventing a percentage", async () => {
    const emptyWindows = JSON.stringify({
      credits: { monthlyCredits: 0, purchasedCredits: 0, freeCredits: 0 },
    })
    const result = await fetchCcUsage("cmd_key", makeFetcher({
      "/alpha/billing/credits": () => new Response(emptyWindows, { status: 200 }),
      "/alpha/usage/summary": () => new Response("{}", { status: 404 }),
    }))
    expect(result.usage.rolling).toBeNull()
    expect(result.usage.weekly).toBeNull()
    expect(result.usage.monthly).toBeNull()
    expect(result.note).toBe("Pro plan · $0.00 credits left")
  })

  test("reads window limits from the body root as well as from credits", async () => {
    const nested = JSON.stringify({
      credits: {
        monthlyCredits: 10,
        purchasedCredits: 0,
        freeCredits: 0,
        windowLimits: {
          fiveHour: { used: 5, cap: 10, resetAt: 1_700_000 },
          weekly: { used: 10, cap: 10, resetAt: 1_750_000 },
        },
      },
    })
    const result = await fetchCcUsage("cmd_key", makeFetcher({
      "/alpha/billing/credits": () => new Response(nested, { status: 200 }),
    }))
    expect(result.usage.rolling?.percent).toBe(50)
    expect(result.usage.weekly?.limited).toBe(true)
  })

  test("works without the billing period, so the monthly window stays null", async () => {
    const result = await fetchCcUsage("cmd_key", makeFetcher({
      "/alpha/billing/subscriptions": () => new Response("{}", { status: 200 }),
    }))
    expect(result.usage.rolling?.percent).toBe(10)
    expect(result.usage.monthly).toBeNull()
    expect(result.note).toBe("$17.00 credits left")
  })

  test("reports a rejected key as an http error, not as valid usage", async () => {
    const result = fetchCcUsage("cmd_key", makeFetcher({
      "/alpha/whoami": () => new Response("nope", { status: 401 }),
    }))
    await expect(result).rejects.toMatchObject({ kind: "http", status: 401 })
  })

  test("refuses redirects", async () => {
    const result = fetchCcUsage("cmd_key", makeFetcher({
      "/alpha/whoami": () => new Response(null, { status: 302, headers: { location: "https://example.com" } }),
    }))
    await expect(result).rejects.toMatchObject({ kind: "http" })
  })

  test("treats a non-json body as a parse error", async () => {
    const result = fetchCcUsage("cmd_key", makeFetcher({
      "/alpha/billing/credits": () => new Response("<html>", { status: 200 }),
    }))
    await expect(result).rejects.toMatchObject({ kind: "parse" })
  })

  test("never echoes the key in an error message", async () => {
    const fetcher: Fetcher = async (input) => {
      const url = new URL(String(input))
      return new Response(`bad ${url.search}`, { status: 500 })
    }
    const error = await fetchCcUsage("cmd_secret_value", fetcher).then(
      () => new Error("expected a failure"),
      (value: Error) => value,
    )
    expect(error.message).not.toContain("cmd_secret_value")
  })

  test("one account snapshot serves every key of the same account", async () => {
    let calls = 0
    const fetcher: Fetcher = async (input) => {
      calls++
      return makeFetcher()(input)
    }
    const reader = new CommandcodeUsageReader(fetcher)
    await reader.read("key_a", "cmd_a")
    const before = calls
    await reader.read("key_b", "cmd_b")
    // The second key still resolves its own org once, but credits/subscription/summary are reused.
    expect(calls - before).toBe(1)
  })

  test("a failed key backs off and is retried after the backoff window", async () => {
    let now = 1_000
    const clock = {
      now: () => now,
      setTimeout: (() => 0) as unknown as typeof setTimeout,
      clearTimeout: () => undefined,
      setInterval: (() => 0) as unknown as typeof setInterval,
      clearInterval: () => undefined,
    }
    const reader = new CommandcodeUsageReader(makeFetcher(), clock as never)
    reader.fail("key_a")
    expect(reader.cooling("key_a")).toBe(true)
    now += 11 * 60 * 1000
    expect(reader.cooling("key_a")).toBe(false)
  })
})
