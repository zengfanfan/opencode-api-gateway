import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseOptions } from "../src/config"
import { Pool, type Usage } from "../src/pool"
import { Store } from "../src/store"
import {
  UsageError,
  UsagePoller,
  fetchUsage,
  parseUsage,
  type Fetcher,
} from "../src/usage"
import type { Clock, TimerHandle } from "../src/clock"

class FakeClock implements Clock {
  time = 1_000_000
  private handlers = new Map<number, { callback: () => void; ms: number; due: number; repeat: boolean }>()
  private next = 1

  now(): number {
    return this.time
  }

  setInterval(callback: () => void, ms: number): TimerHandle {
    const id = this.next++
    this.handlers.set(id, { callback, ms, due: this.time + ms, repeat: true })
    return id as unknown as TimerHandle
  }

  clearInterval(handle: TimerHandle): void {
    this.handlers.delete(handle as unknown as number)
  }

  setTimeout(callback: () => void, ms: number): TimerHandle {
    const id = this.next++
    this.handlers.set(id, { callback, ms, due: this.time + ms, repeat: false })
    return id as unknown as TimerHandle
  }

  clearTimeout(handle: TimerHandle): void {
    this.handlers.delete(handle as unknown as number)
  }

  async sleep(): Promise<void> {}

  advance(ms: number): void {
    this.time += ms
    for (const [id, handler] of [...this.handlers]) {
      if (this.time < handler.due) continue
      if (handler.repeat) handler.due = this.time + handler.ms
      else this.handlers.delete(id)
      handler.callback()
    }
  }
}

const directories: string[] = []
const stores: Store[] = []

function tempStore(): Store {
  const directory = mkdtempSync(join(tmpdir(), "gateway-usage-"))
  directories.push(directory)
  const store = new Store({ dataFile: join(directory, "api-gateway.json") })
  stores.push(store)
  expect(store.open()).toBe(true)
  return store
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const payload = JSON.stringify({
  usage: {
    rolling: { status: "ok", percent: 42, resetsAt: "2026-11-28T03:00:00.000Z" },
    weekly: { status: "ok", percent: 18, resetsAt: "2026-12-01T00:00:00.000Z" },
    monthly: { status: "rate-limited", percent: 100, resetsAt: "2026-12-28T00:00:00.000Z" },
  },
})

describe("usage parsing", () => {
  test("parses the three meters and clamps percent", () => {
    const usage = parseUsage(payload)
    expect(usage?.rolling.percent).toBe(42)
    expect(usage?.monthly.limited).toBe(true)
    expect(usage?.weekly.resetsAt).toBe(Date.parse("2026-12-01T00:00:00.000Z"))
  })

  test("rejects incomplete or non-json payloads", () => {
    expect(parseUsage("not json")).toBeUndefined()
    expect(parseUsage(JSON.stringify({ usage: { rolling: { percent: 1 } } }))).toBeUndefined()
  })
})

describe("usage fetch", () => {
  test("retries with x-opencode-org-id after 401 when a workspace is configured", async () => {
    const headers: Array<Record<string, string>> = []
    const fetcher: Fetcher = async (_input, init) => {
      headers.push(init?.headers as Record<string, string>)
      if (headers.length === 1) return new Response("nope", { status: 401 })
      return new Response(payload, { status: 200 })
    }
    const usage = await fetchUsage("oc_sk_test", "wrk_1", fetcher)
    expect(usage.rolling.percent).toBe(42)
    expect(headers[0]!["x-opencode-org-id"]).toBeUndefined()
    expect(headers[1]!["x-opencode-org-id"]).toBe("wrk_1")
  })

  test("surfaces retry-after on 429", async () => {
    const fetcher: Fetcher = async () => new Response("", { status: 429, headers: { "retry-after": "12" } })
    await expect(fetchUsage("oc_sk_test", undefined, fetcher)).rejects.toMatchObject({
      kind: "http",
      status: 429,
      retryAfterSeconds: 12,
    })
  })
})

describe("usage poller", () => {
  test("updates the pool and records failures without dropping usage", async () => {
    const store = tempStore()
    store.addKey({ label: "one", key: "oc_sk_one" })
    store.addKey({ label: "two", key: "oc_sk_two" })
    const pool = new Pool(parseOptions({}, process.cwd()))
    pool.sync(store.keys)
    const fetcher: Fetcher = async (_input, init) => {
      const auth = (init?.headers as Record<string, string>).authorization
      if (auth === "Bearer oc_sk_one") return new Response(payload, { status: 200 })
      return new Response("denied", { status: 401 })
    }
    const poller = new UsagePoller({ store, pool, config: parseOptions({}, process.cwd()), fetcher })
    await poller.refreshAll()
    expect(pool.get(store.keys[0]!.id)?.usage?.rolling?.percent).toBe(42)
    expect(pool.get(store.keys[1]!.id)?.lastStatus).toBe("invalid")
    expect(pool.get(store.keys[1]!.id)?.usage).toBeUndefined()
  })

  test("network errors keep the previous usage and only set an error", async () => {
    const store = tempStore()
    store.addKey({ label: "one", key: "oc_sk_one" })
    const pool = new Pool(parseOptions({}, process.cwd()))
    pool.sync(store.keys)
    const id = store.keys[0]!.id
    pool.setUsage(id, {
      rolling: { percent: 10, limited: false, resetsAt: 0 },
      weekly: { percent: 10, limited: false, resetsAt: 0 },
      monthly: { percent: 10, limited: false, resetsAt: 0 },
    })
    const poller = new UsagePoller({
      store,
      pool,
      config: parseOptions({}, process.cwd()),
      fetcher: async () => {
        throw new Error("offline")
      },
    })
    await poller.refreshAll()
    expect(pool.get(id)?.usage?.rolling?.percent).toBe(10)
    expect(pool.get(id)?.usageError).toBe("offline")
  })

  test("manual refresh is throttled for five seconds", async () => {
    const clock = new FakeClock()
    const store = tempStore()
    const pool = new Pool(parseOptions({}, process.cwd()), clock)
    const poller = new UsagePoller({
      store,
      pool,
      config: parseOptions({}, process.cwd()),
      clock,
      fetcher: async () => new Response(payload, { status: 200 }),
    })
    await poller.manualRefresh()
    await expect(poller.manualRefresh()).rejects.toBeInstanceOf(UsageError)
    clock.advance(5_001)
    await poller.manualRefresh()
  })

  test("scheduled refresh runs after the ten second debounce", async () => {
    const clock = new FakeClock()
    const store = tempStore()
    store.addKey({ label: "one", key: "oc_sk_one" })
    const pool = new Pool(parseOptions({}, process.cwd()), clock)
    pool.sync(store.keys)
    let calls = 0
    const poller = new UsagePoller({
      store,
      pool,
      config: parseOptions({}, process.cwd()),
      clock,
      fetcher: async () => {
        calls++
        return new Response(payload, { status: 200 })
      },
    })
    poller.scheduleRefresh(store.keys[0]!.id)
    clock.advance(9_999)
    expect(calls).toBe(0)
    clock.advance(1)
    await Bun.sleep(5)
    expect(calls).toBe(1)
  })
})
