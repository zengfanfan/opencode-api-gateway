import { expect, test, jest } from "bun:test"
import { Availability } from "../src/availability"
import { dispatch } from "../src/dispatch"
import { settings } from "../src/settings"
import { fresh } from "../src/data/state"
import type { Catalog, Json, Reading, Transport } from "../src/domain"

const result = () => Response.json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] })
const event = (delta: Json) => "data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n"
const end = "data: [DONE]\n\n"
const broken = 'data: {"error":{"message":"bad"}}\n\n'
function fixture(transport: Transport) {
  const state = fresh()
  const readings = new Map<string, Reading>()
  for (const id of ["one", "two", "three"]) {
    state.keys.push({ id, label: id, key: id, createdAt: 0, upstream: id === "three" ? "commandcode" : "opencode" })
  }
  const pool = new Availability(key => readings.get(key.id), 2)
  pool.sync(state)
  const catalog: Catalog = { opencode: [], commandcode: [
    { id: "deepseek/deepseek-v4.1-flash", name: "flash", formats: ["chat"], efforts: [] },
  ] }
  const config = { ...settings({}), hedgeDelayMs: 10, postCommitIdleTimeoutMs: 50 }
  const calls: Array<{ url: string; headers: Headers; body: Json }> = []
  const run = (values: Json = {}, signal?: AbortSignal) => dispatch(
    new Request("http://127.0.0.1/v1/chat/completions", { headers: { "x-opencode-session-id": "shared" }, signal }),
    { model: "haiku", messages: [{ role: "user", content: "hi" }], ...values }, "chat", {
      state, pool, catalog, settings: config, billing() {},
      transport(url, init) {
        calls.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) })
        return transport(url, init)
      },
    })
  return { calls, run, pool, state, readings, config, catalog }
}

test("official variant effort, 429 then invalid key then CommandCode, no session header leaked", async () => {
  const f = fixture(async url => url.includes("commandcode") ? result() : new Response(null, { status: f.calls.length === 1 ? 429 : 401 }))
  const response = await f.run({ reasoning_effort: "max" })
  expect(response.status).toBe(200)
  expect(f.calls.map(call => call.headers.get("authorization"))).toEqual(["Bearer one", "Bearer two", "Bearer three"])
  expect(f.calls[0].headers.get("x-opencode-session")).toBe("shared")
  expect(f.calls[2].headers.has("x-opencode-session")).toBe(false)
  expect(f.calls[0].body.reasoning_effort).toBe("max")
  expect(f.pool.status(f.state.keys[0])).toBe("limited")
  expect(f.pool.status(f.state.keys[1])).toBe("invalid")
  expect(await response.text()).toContain("ok")
})

test("all rate limited gives the shortest retry delay", async () => {
  const f = fixture(async () => new Response(null, { status: 429, headers: { "retry-after": f.calls.length === 2 ? "15" : "30" } }))
  const response = await f.run()
  expect(response.status).toBe(429)
  expect(response.headers.get("retry-after")).toBe("15")
  await f.run()
  expect(f.calls).toHaveLength(3)
})

test("credentials are retried with workspace only on OpenCode 401", async () => {
  const f = fixture(async () => f.calls.length === 1 ? new Response(null, { status: 401 }) : result())
  f.state.keys[0].workspaceID = "work"
  expect((await f.run()).status).toBe(200)
  expect(f.calls[0].headers.has("x-opencode-org-id")).toBe(false)
  expect(f.calls[1].headers.get("x-opencode-org-id")).toBe("work")
})

test.each([400, 404, 302])("terminal status %i never leaks errors or retries", async status => {
  const f = fixture(async () => new Response("real-secret", { status }))
  expect(await (await f.run()).text()).not.toContain("real-secret")
  expect(f.calls).toHaveLength(1)
})

test("a failed reasoning prefix is discarded before failover", async () => {
  const f = fixture(async () => new Response(f.calls.length === 1
    ? event({ reasoning_content: "private" }) + broken : event({ content: "answer" }) + end))
  const text = await (await f.run({ stream: true })).text()
  expect(text).toContain("answer")
  expect(text).not.toContain("private")
  expect(f.calls).toHaveLength(2)
})

test("visible output prevents replay and sanitizes a late error", async () => {
  const f = fixture(async () => new Response(event({ content: "started" }) + broken))
  const text = await (await f.run({ stream: true })).text()
  expect(text).toContain("started")
  expect(text).toContain("invalid_request_error")
  expect(text).not.toContain("bad")
  expect(f.calls).toHaveLength(1)
})

test("a hedge aborts the slow key, then affinity honors the winner", async () => {
  let stopped = false
  const f = fixture(async (_, init) => {
    if (f.calls.length !== 1) return result()
    return new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => {
      stopped = true
      reject(new Error("cancel"))
    }))
  })
  expect((await f.run()).status).toBe(200)
  expect(stopped).toBe(true)
  await f.run()
  expect(f.calls[2].headers.get("authorization")).toBe("Bearer two")
})

test("provider tool with ambiguous execution is never raced or replayed", async () => {
  const f = fixture(async () => {
    await Bun.sleep(25)
    throw new Error("connection lost")
  })
  expect((await f.run({ tools: [{ type: "web_search" }] })).status).toBe(502)
  expect(f.calls).toHaveLength(1)
})

test("embedded quota errors exclude the key, and expired credentials can recover", async () => {
  const f = fixture(async () => Response.json({ error: { code: 429, message: "limit" } }))
  expect((await f.run()).status).toBe(429)
  const first = f.state.keys[0]
  const last = f.state.keys[2]
  jest.useFakeTimers()
  try {
    f.pool.mark(first, "m", 401)
    f.pool.mark(last, "m", 402)
    expect(f.pool.status(last)).toBe("invalid")
    jest.advanceTimersByTime(301000)
    expect(f.pool.status(last)).toBe("unknown")
    expect(f.pool.status(first)).toBe("unknown")
  } finally {
    jest.useRealTimers()
  }
})

test("client abort ends pending work without another attempt", async () => {
  const controller = new AbortController()
  const f = fixture(async (_, init) => new Promise<Response>((_, reject) =>
    init.signal!.addEventListener("abort", () => reject(new Error("cancel")))))
  const pending = f.run({}, controller.signal)
  controller.abort()
  expect((await pending).status).toBe(499)
  expect(f.calls).toHaveLength(1)
})

test("unknown windows are omitted, CommandCode quota is informational, OpenCode uses headroom", () => {
  const f = fixture(async () => result())
  const reading = (percent: number): Reading => ({ updatedAt: 10, usage: {
    rolling: { percent, limited: percent === 100, resetsAt: 0 }, monthly: null, weekly: null,
  } })
  f.readings.set("one", reading(99))
  f.readings.set("three", reading(100))
  expect(f.pool.candidates(f.state.keys, "opencode", "m", "")[0].id).toBe("two")
  expect(f.pool.candidates(f.state.keys, "commandcode", "m", "")[0].id).toBe("three")
  const summary = f.pool.snapshot(f.state.keys)
  expect(summary.combined.rolling?.percent).toBe(99.5)
  expect(summary.combined.weekly).toBeNull()
})

test("a stalled stream emits a non-retryable error, cancels upstream and never switches", async () => {
  let canceled = false
  const f = fixture(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(event({ content: "first" })))
    },
    cancel() { canceled = true },
  })))
  const response = await f.run({ stream: true })
  const value = await response.text()
  expect(value).toContain("first")
  expect(value).toContain("invalid_request_error")
  expect(f.calls).toHaveLength(1)
  expect(canceled).toBe(true)
})

test("every tier and strength selects the requested model and effort on the wire", async () => {
  const f = fixture(async () => result())
  for (const tier of ["haiku", "sonnet", "opus"] as const) {
    for (const strength of ["low", "medium", "high"] as const) {
      const signal = { low: "low", medium: "high", high: "max" }[strength]
      const id = tier + "-" + strength
      f.state.tiers[tier][strength].opencode = { id, effort: strength }
      expect((await f.run({ model: tier, reasoning_effort: signal })).status).toBe(200)
      expect(f.calls.at(-1)?.body).toMatchObject({ model: id, reasoning_effort: strength })
    }
  }
})
