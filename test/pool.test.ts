import { afterEach, describe, expect, test } from "bun:test"
import { parseOptions, type Config } from "../src/config"
import { Pool, type Usage, type Meter } from "../src/pool"
import type { Clock, TimerHandle } from "../src/clock"

class FakeClock implements Clock {
  time = 1_000_000
  private handlers = new Map<number, { callback: () => void; ms: number }>()
  private next = 1

  now(): number {
    return this.time
  }

  setInterval(callback: () => void, ms: number): TimerHandle {
    const id = this.next++
    this.handlers.set(id, { callback, ms })
    return id as unknown as TimerHandle
  }

  clearInterval(handle: TimerHandle): void {
    this.handlers.delete(handle as unknown as number)
  }

  setTimeout(callback: () => void, ms: number): TimerHandle {
    return this.setInterval(callback, ms)
  }

  clearTimeout(handle: TimerHandle): void {
    this.clearInterval(handle)
  }

  async sleep(): Promise<void> {}

  advance(ms: number): void {
    this.time += ms
  }
}

const configs: Config[] = []

function config(): Config {
  const value = parseOptions({}, process.cwd())
  configs.push(value)
  return value
}

function meter(percent: number, overrides: Partial<Meter> = {}): Meter {
  return { percent, limited: false, resetsAt: 0, ...overrides }
}

function usage(rolling: number, weekly = 10, monthly = 20): Usage {
  return { rolling: meter(rolling), weekly: meter(weekly), monthly: meter(monthly) }
}

function records(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `key_${index}`,
    label: `OpenCode #${index + 1}`,
    key: `oc_sk_${index}`,
    upstream: "opencode" as const,
    createdAt: 1,
  }))
}

const clock = new FakeClock()

afterEach(() => {
  clock.time = 1_000_000
  configs.length = 0
})

describe("pool selection", () => {
  test("prefers the first key below headroom", () => {
    const pool = new Pool(config(), clock)
    pool.sync(records(2))
    pool.setUsage("key_0", usage(99))
    pool.setUsage("key_1", usage(10))
    expect(pool.select("model").kind).toBe("selected")
    const selection = pool.select("model")
    if (selection.kind !== "selected") throw new Error("expected selected")
    expect(selection.key.id).toBe("key_1")
  })

  test("a single key ignores headroom", () => {
    const pool = new Pool(config(), clock)
    pool.sync(records(1))
    pool.setUsage("key_0", usage(99))
    const selection = pool.select("model")
    if (selection.kind !== "selected") throw new Error("expected selected")
    expect(selection.key.id).toBe("key_0")
  })

  test("returns 429 with the earliest reset when every key is limited", () => {
    const pool = new Pool(config(), clock)
    pool.sync(records(2))
    pool.setUsage("key_0", { rolling: meter(100, { limited: true, resetsAt: clock.now() + 30_000 }), weekly: meter(100, { limited: true }), monthly: meter(100, { limited: true }) })
    pool.setUsage("key_1", { rolling: meter(100, { limited: true, resetsAt: clock.now() + 10_000 }), weekly: meter(100, { limited: true }), monthly: meter(100, { limited: true }) })
    const selection = pool.select("model")
    expect(selection).toEqual({ kind: "limited", retryAfterSeconds: 10 })
  })

  test("401/402 remove a key and 403 only cools the model", () => {
    const pool = new Pool(config(), clock)
    pool.sync(records(2))
    pool.markInvalid("key_0")
    expect(pool.select("model").kind).toBe("selected")
    pool.markNoGo("key_1")
    expect(pool.select("model")).toEqual({ kind: "unusable" })

    const other = new Pool(config(), clock)
    other.sync(records(2))
    other.markModelCooldown("key_0", "model", 600)
    const selection = other.select("model")
    if (selection.kind !== "selected") throw new Error("expected selected")
    expect(selection.key.id).toBe("key_1")
    const otherModel = other.select("another-model")
    if (otherModel.kind !== "selected") throw new Error("expected selected")
    expect(otherModel.key.id).toBe("key_0")
  })

  test("session binding sticks until the key becomes unavailable", () => {
    const pool = new Pool(config(), clock)
    pool.sync(records(2))
    pool.bind("session-1", "key_1")
    const first = pool.select("model", "session-1")
    if (first.kind !== "selected") throw new Error("expected selected")
    expect(first.key.id).toBe("key_1")
    pool.markInvalid("key_1")
    const next = pool.select("model", "session-1")
    if (next.kind !== "selected") throw new Error("expected selected")
    expect(next.key.id).toBe("key_0")
  })

  test("success clears cooldowns", () => {
    const pool = new Pool(config(), clock)
    pool.sync(records(1))
    pool.markTransient("key_0", 30)
    expect(pool.select("model").kind).toBe("unusable")
    pool.markSuccess("key_0", "model")
    expect(pool.select("model").kind).toBe("selected")
  })
})

describe("pool aggregation", () => {
  test("averages percentages with the documented example", () => {
    const pool = new Pool(config(), clock)
    pool.sync(records(2))
    pool.setUsage("key_0", usage(42, 18, 30))
    pool.setUsage("key_1", usage(20, 10, 15))
    const aggregate = pool.aggregate()
    expect(aggregate.keys).toBe(2)
    expect(aggregate.total).toBe(2)
    expect(aggregate.available).toBe(2)
    expect(aggregate.unknown).toBe(0)
    expect(aggregate.rolling).toEqual({ percent: 31, remaining: 69 })
    expect(aggregate.weekly).toEqual({ percent: 14, remaining: 86 })
    expect(aggregate.monthly).toEqual({ percent: 22.5, remaining: 77.5 })
  })

  test("limited counts as 100 and invalid/unavailable are excluded", () => {
    const pool = new Pool(config(), clock)
    pool.sync(records(3))
    pool.setUsage("key_0", usage(40))
    pool.setUsage("key_1", { rolling: meter(100, { limited: true }), weekly: meter(100, { limited: true }), monthly: meter(100, { limited: true }) })
    pool.setUsage("key_2", usage(80))
    pool.markInvalid("key_2")
    const aggregate = pool.aggregate()
    expect(aggregate.keys).toBe(2)
    expect(aggregate.total).toBe(3)
    expect(aggregate.available).toBe(1)
    expect(aggregate.rolling).toEqual({ percent: 70, remaining: 30 })
  })

  test("unknown keys are counted separately", () => {
    const pool = new Pool(config(), clock)
    pool.sync(records(2))
    const aggregate = pool.aggregate()
    expect(aggregate.unknown).toBe(2)
    expect(aggregate.available).toBe(2)
    expect(aggregate.keys).toBe(0)
    expect(aggregate.rolling).toBeNull()
  })

  test("expired cooldowns stop showing as limited or error", () => {
    const pool = new Pool(config(), clock)
    pool.sync(records(2))

    pool.markRateLimited("key_0", 60)
    expect(pool.views()[0]!.status).toBe("limited")
    clock.advance(61_000)
    expect(pool.views()[0]!.status).toBe("unknown")

    pool.markTransient("key_1", 30)
    expect(pool.views()[1]!.status).toBe("error")
    clock.advance(31_000)
    expect(pool.views()[1]!.status).toBe("unknown")

    pool.markInvalid("key_0", 300)
    expect(pool.views()[0]!.status).toBe("invalid")
    clock.advance(301_000)
    expect(pool.views()[0]!.status).toBe("unknown")
  })
})
