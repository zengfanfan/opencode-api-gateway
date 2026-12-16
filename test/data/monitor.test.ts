import { afterEach, expect, jest, test } from "bun:test"
import { Monitor } from "../../src/data"
import { fresh } from "../../src/data/state"
import type { Key, Transport } from "../../src/domain"

const primary: Key = { id: "key_a", key: "first", label: "Primary", upstream: "opencode", createdAt: 1 }
const secondary: Key = { id: "key_b", key: "second", label: "Secondary", upstream: "commandcode", createdAt: 2 }
const state = (...keys: Key[]) => ({ ...fresh(), keys })
const usage = (percent: number) => Response.json({ usage: { rolling: { percent }, weekly: { percent }, monthly: { percent } } })
let monitor: Monitor
afterEach(() => {
  monitor?.stop()
  jest.useRealTimers()
})

test("both usage feeds refresh without leaking credentials or stale results", async () => {
  let percent = 30
  let fail = false
  let balances = 0
  const requests: string[] = []
  const transport: Transport = async (url, init) => {
    const path = new URL(url).pathname
    const auth = new Headers(init.headers).get("authorization")
    requests.push(String(init.redirect))
    if (path.endsWith("/models")) return Response.json({ data: [] })
    if (url.startsWith("https://opencode.ai/")) {
      expect(auth).toBe("Bearer first")
      return usage(percent)
    }
    expect(auth).not.toBe("Bearer first")
    if (fail) return new Response("secret failure", { status: 401 })
    if (path.endsWith("whoami")) return Response.json({ org: { id: "my org" } })
    expect(new URL(url).searchParams.get("orgId")).toBe("my org")
    if (path.endsWith("credits")) {
      balances++
      return Response.json({ credits: { monthlyCredits: 9 }, windowLimits: { fiveHour: { cap: 10, used: 2 } } })
    }
    if (path.endsWith("subscriptions")) return Response.json({ data: {
      planId: "individual-goat-v2", status: "active", currentPeriodStart: 1000, currentPeriodEnd: 2000,
    } })
    return Response.json({ data: { totalCost: 3 } })
  }
  monitor = new Monitor(transport, () => {}, 60)
  monitor.sync(state(primary, secondary, { ...secondary, key: "third", id: "key_c" }))
  await monitor.refresh()
  expect(balances).toBe(1)
  expect(monitor.get(primary)?.usage?.rolling?.percent).toBe(30)
  expect(monitor.get(secondary)?.usageNote).toBe("Goat plan · $9.00 credits left")
  expect(monitor.get(secondary)?.usage).toEqual({
    rolling: { percent: 20, limited: false, resetsAt: 0 }, weekly: null,
    monthly: { percent: 25, limited: false, resetsAt: 2000 },
  })
  fail = true
  percent = 42
  await monitor.refresh()
  expect(monitor.get(primary)?.usage?.rolling?.percent).toBe(42)
  expect(monitor.get(secondary)?.invalid).toBe(false)
  expect(monitor.get(secondary)?.error).toBe("Usage unavailable")
  fail = false
  await monitor.refresh()
  expect(monitor.get(secondary)?.error).toBeUndefined()
  expect(new Set(requests)).toEqual(new Set(["manual"]))
})

test("replacing a key invalidates delayed responses; stopping cancels scheduled polls", async () => {
  const pending = Promise.withResolvers<Response>()
  const next = { ...primary, key: "replacement" }
  monitor = new Monitor(async (url, init) => {
    if (url.endsWith("/models")) return Response.json({ data: [] })
    return new Headers(init.headers).get("authorization") === "Bearer first" ? pending.promise : usage(17)
  }, () => {}, 60)
  monitor.sync(state(primary))
  const old = monitor.refresh()
  monitor.sync(state(next))
  await monitor.refresh()
  pending.resolve(usage(99))
  await old
  monitor.billing(primary, "go")
  expect(monitor.get(primary)).toBeUndefined()
  expect(monitor.get(next)?.usage?.weekly?.percent).toBe(17)
  expect(monitor.get(next)?.billingSource).toBeUndefined()
  monitor.stop()
  expect(monitor.get(next)).toBeUndefined()
})

test("one token per probe, cheapest paid non-training candidates first and no retry after billing", async () => {
  jest.useFakeTimers()
  const model = (id: string, price: number, training = false) => ({
    id, api: { "chat-completions": {} }, limit: { context: 8000 }, go: { training },
    cost: { text: { input: { price }, output: { price } } },
  })
  const calls: string[] = []
  monitor = new Monitor(async (url, init) => {
    if (url.endsWith("/models")) return Response.json({ data: [
      model("expensive", 10), model("training", 1, true), model("free", 0), model("cheap", 2),
    ] })
    if (url.endsWith("/usage")) return usage(10)
    const body = JSON.parse(String(init.body))
    calls.push(body.model)
    expect(body.max_tokens).toBe(1)
    expect(new Headers(init.headers).get("x-opencode-session")).toBeTruthy()
    if (calls.length === 1) return new Response(null, { status: 400 })
    return Response.json({ usage: { opencode: { billing_source: "go-plus" } } })
  }, () => {}, 60)
  monitor.sync(state(primary))
  await monitor.refresh()
  await monitor.refresh()
  jest.advanceTimersByTime(14_999)
  expect(calls).toEqual(["cheap"])
  jest.advanceTimersByTime(1)
  await monitor.refresh()
  expect(calls).toEqual(["cheap", "expensive"])
  expect(monitor.get(primary)?.billingSource).toBe("go-plus")
  monitor.billing(primary, "balance")
  jest.advanceTimersByTime(60_000)
  await monitor.refresh()
  expect(calls).toHaveLength(2)
  expect(monitor.get(primary)?.billingSource).toBe("balance")
})



test("scheduled polls follow changes, avoid duplicates, and stop on cancellation", async () => {
  jest.useFakeTimers()
  let calls = 0
  const next = () => Promise.withResolvers<void>()
  let changed = next()
  monitor = new Monitor(async url => {
    if (url.endsWith("/models")) return Response.json({ data: [] })
    return usage(++calls)
  }, () => {
    if (monitor.get(primary)?.usage?.rolling?.percent === calls) changed.resolve()
  }, 60)
  monitor.sync(state(primary))
  await monitor.refresh()
  expect(calls).toBe(1)
  for (const count of [2, 3]) {
    changed = next()
    monitor.sync(state({ ...primary, label: "new" }))
    jest.advanceTimersByTime(60_000)
    await changed.promise
    expect(monitor.get(primary)?.usage?.rolling?.percent).toBe(count)
  }
  monitor.stop()
  jest.advanceTimersByTime(120_000)
  expect(calls).toBe(3)
})

test("a billing probe has three retries at 15s intervals, then pauses for the hour", async () => {
  jest.useFakeTimers()
  const attempts: number[] = []
  const start = Date.now()
  monitor = new Monitor(async (url, init) => {
    if (url.endsWith("/models")) return Response.json({ data: [{
      id: "paid", type: "chat", limit: { context: 9000 },
      cost: { text: { input: { price: 1 }, output: { price: 1 } } },
    }] })
    if (init.method === "POST") {
      attempts.push(Date.now() - start)
      return new Response(null, { status: 500 })
    }
    return usage(42)
  }, () => {}, 60)
  monitor.sync(state(primary))
  await monitor.refresh()
  await monitor.refresh()
  for (let attempt = 1; attempt <= 4; attempt++) {
    jest.advanceTimersByTime(15_000)
    await monitor.refresh()
  }
  expect(attempts).toEqual([0, 15_000, 30_000, 45_000])
  jest.advanceTimersByTime(3_585_000)
  await monitor.refresh()
  expect(attempts.at(-1)).toBe(3_645_000)
})

test("workspace fallback and catalog recovery use the correct key and API", async () => {
  const key = { ...primary, workspaceID: "my-team" }
  const seen: string[] = []
  monitor = new Monitor(async (url, init) => {
    if (url.endsWith("/models")) return Response.json({ data: [{
      id: "example", api: { messages: {}, "generate-content": {}, responses: {} },
      context_length: 2048, supported_endpoints: ["/chat/completions", "/messages"],
    }] })
    const header = new Headers(init.headers).get("x-opencode-org-id")
    seen.push(header ?? "")
    return header ? usage(23) : new Response(null, { status: 403 })
  }, () => {}, 60)
  monitor.sync(state())
  await monitor.refresh()
  expect(monitor.catalog.commandcode[0]?.formats).toEqual(["chat", "messages"])
  monitor.sync(state(key))
  await monitor.refresh()
  expect(monitor.catalog.opencode[0]?.formats).toEqual(["messages", "responses", "google"])
  expect(monitor.get(key)?.usage?.monthly?.percent).toBe(23)
  expect(seen).toEqual(["", "my-team"])
})

test("a rejected profile lookup still permits personal billing; a failed read can recover", async () => {
  const urls: string[] = []
  let denied = true
  monitor = new Monitor(async url => {
    urls.push(url)
    if (url.endsWith("/models")) return Response.json({ data: [] })
    if (url.endsWith("/billing/credits") && !denied) {
      return Response.json({ credits: { monthlyCredits: 8 }, windowLimits: { weekly: { used: 3, cap: 4 } } })
    }
    return new Response(null, { status: 401 })
  }, () => {}, 60)
  monitor.sync(state(secondary))
  await monitor.refresh()
  expect(monitor.get(secondary)?.invalid).toBe(false)
  expect(monitor.get(secondary)?.error).toBe("Usage unavailable")
  denied = false
  await monitor.refresh()
  expect(monitor.get(secondary)?.usage?.weekly?.percent).toBe(75)
  expect(monitor.get(secondary)?.invalid).toBeFalsy()
  expect(monitor.get(secondary)?.error).toBeUndefined()
  expect(urls.filter(url => url.endsWith("/billing/credits"))).toHaveLength(2)
  expect(urls.some(url => url.includes("orgId="))).toBe(false)
})
