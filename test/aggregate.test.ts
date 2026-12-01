import { describe, expect, test } from "bun:test"
import { parseOptions } from "../src/config"
import { Pool, type Meter, type Usage } from "../src/pool"
import type { Clock, TimerHandle } from "../src/clock"

class FixedClock implements Clock {
  time = 1_000_000
  now(): number {
    return this.time
  }
  setInterval(): TimerHandle {
    return 0 as unknown as TimerHandle
  }
  clearInterval(): void {}
  setTimeout(): TimerHandle {
    return 0 as unknown as TimerHandle
  }
  clearTimeout(): void {}
  async sleep(): Promise<void> {}
}

function meter(percent: number): Meter {
  return { percent, limited: false, resetsAt: 0 }
}

function usage(rolling: number, weekly: number, monthly: number): Usage {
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

const config = parseOptions({}, process.cwd())

describe("aggregate contract", () => {
  test("matches the documented two-key example", () => {
    const pool = new Pool(config, new FixedClock())
    pool.sync(records(2))
    pool.setUsage("key_0", usage(42, 18, 30))
    pool.setUsage("key_1", usage(20, 10, 15))
    const value = pool.aggregate()
    expect(value.rolling).toEqual({ percent: 31, remaining: 69 })
    expect(value.weekly).toEqual({ percent: 14, remaining: 86 })
    expect(value.monthly).toEqual({ percent: 22.5, remaining: 77.5 })
  })

  test("limited counts as 100 and invalid keys leave the denominator", () => {
    const pool = new Pool(config, new FixedClock())
    pool.sync(records(3))
    pool.setUsage("key_0", usage(40, 0, 0))
    pool.setUsage("key_1", { rolling: { percent: 100, limited: true, resetsAt: 0 }, weekly: meter(50), monthly: meter(50) })
    pool.setUsage("key_2", usage(90, 90, 90))
    pool.markInvalid("key_2")
    const value = pool.aggregate()
    expect(value.keys).toBe(2)
    expect(value.total).toBe(3)
    expect(value.available).toBe(1)
    expect(value.rolling).toEqual({ percent: 70, remaining: 30 })
    expect(value.weekly).toEqual({ percent: 25, remaining: 75 })
  })
})
