import { describe, expect, test } from "bun:test"
import { parseOptions } from "../src/config"
import { Pool } from "../src/pool"
import type { StoredKey } from "../src/store-file"

const config = parseOptions({}, process.cwd())

function key(upstream: "opencode" | "commandcode", value: string): StoredKey {
  return { id: "k1", label: "one", key: value, upstream, createdAt: 0 }
}

function usage(percent: number) {
  return {
    rolling: { percent, limited: false, resetsAt: 0 },
    weekly: null,
    monthly: null,
  }
}

describe("informational usage", () => {
  test("does not clear a real rate-limit cooldown", () => {
    const pool = new Pool(config)
    pool.sync([key("commandcode", "cmd_one")])
    pool.markRateLimited("k1", 60)
    expect(pool.list()[0]!.lastStatus).toBe("limited")

    pool.setUsage("k1", usage(1), "OpenCode plan · $10.00 credits left", false)
    expect(pool.list()[0]!.lastStatus).toBe("limited")
    expect(pool.select("model-a").kind).toBe("limited")
  })

  test("does not clear an invalid key", () => {
    const pool = new Pool(config)
    pool.sync([key("commandcode", "cmd_one")])
    pool.markInvalid("k1", 60)

    pool.setUsage("k1", usage(1), undefined, false)
    expect(pool.list()[0]!.lastStatus).toBe("invalid")
    expect(pool.select("model-a").kind).toBe("unusable")
  })

  test("authoritative usage still clears cooldowns", () => {
    const pool = new Pool(config)
    pool.sync([key("opencode", "oc_sk_one")])
    pool.markRateLimited("k1", 60)

    pool.setUsage("k1", usage(5), undefined, true)
    expect(pool.list()[0]!.lastStatus).toBe("ok")
    expect(pool.select("model-a").kind).toBe("selected")
  })

  test("a missing window is omitted, not shown as zero", () => {
    const pool = new Pool(config)
    pool.sync([key("commandcode", "cmd_one")])
    pool.setUsage("k1", { rolling: null, weekly: null, monthly: null }, undefined, false)

    const aggregate = pool.aggregate()
    expect(aggregate.rolling).toBeNull()
    expect(aggregate.weekly).toBeNull()
    expect(aggregate.monthly).toBeNull()
    expect(aggregate.keys).toBe(1)
  })
})
