import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Clock, TimerHandle } from "../src/clock"
import { parseOptions } from "../src/config"
import type { OpencodeModel } from "../src/opencode-catalog"
import { PlanProbe, planProbeCandidates } from "../src/plan-probe"
import { Pool } from "../src/pool"
import { Store } from "../src/store"

const directories: string[] = []
const stores: Store[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) await store.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function makePool(key = "oc_sk_one", clock?: Clock) {
  const directory = mkdtempSync(join(tmpdir(), "gateway-plan-"))
  directories.push(directory)
  const store = new Store({ dataFile: join(directory, "api-gateway.json") })
  stores.push(store)
  expect(store.open()).toBe(true)
  const record = store.addKey({ label: "One", key })
  const config = parseOptions({}, process.cwd())
  const pool = new Pool(config, clock)
  pool.sync(store.keysFor("opencode"))
  return { pool, keyID: record.id }
}

class TestClock implements Clock {
  time = 1_000_000_000
  private readonly intervals = new Map<number, () => void>()
  private next = 1

  now(): number {
    return this.time
  }
  setInterval(callback: () => void): TimerHandle {
    const id = this.next++
    this.intervals.set(id, callback)
    return id as unknown as TimerHandle
  }
  clearInterval(handle: TimerHandle): void {
    this.intervals.delete(handle as unknown as number)
  }
  setTimeout(): TimerHandle {
    return 0 as unknown as TimerHandle
  }
  clearTimeout(): void {}
  async sleep(ms: number): Promise<void> {
    this.time += ms
  }
  fire(): void {
    for (const callback of this.intervals.values()) callback()
  }
}

function model(id: string, inputPrice: number, outputPrice: number, extra: Partial<OpencodeModel> = {}): OpencodeModel {
  return { id, name: id, apis: ["chat-completions"], inputPrice, outputPrice, context: 1_000_000, type: "chat", ...extra }
}

const CATALOG: OpencodeModel[] = [
  model("beam-contributor", 0, 0, { training: true }),
  model("hy4-flash", 0.07, 0.281),
  model("claude-haiku-5-5", 0.1, 0.5),
  model("mimo-v2.6-flash", 0.14, 0.28),
  model("deepseek-v4.1-flash", 0.15, 0.6),
]

describe("plan probe candidates", () => {
  test("keeps the cheapest paid chat models and drops free, training, and unpriced ones", () => {
    const picked = planProbeCandidates([
      ...CATALOG,
      model("free-chat", 0, 0),
      model("trainer", 0.01, 0.01, { training: true }),
      model("no-price", 0, 0, { inputPrice: undefined, outputPrice: undefined }),
      model("image", 0.01, 0.01, { type: "image" }),
    ])
    expect(picked.map((item) => item.id)).toEqual(["hy4-flash", "claude-haiku-5-5", "mimo-v2.6-flash"])
  })

  test("scores input as ten times heavier than output", () => {
    const picked = planProbeCandidates([
      model("cheap-output", 0.2, 0.01),
      model("cheap-input", 0.1, 1),
      model("middle", 0.15, 0.2),
    ])
    expect(picked.map((item) => item.id)).toEqual(["middle", "cheap-input", "cheap-output"])
  })
})

describe("plan probe", () => {
  test("reads billing_source from the response and stops at the first success", async () => {
    const { pool, keyID } = makePool()
    const calls: string[] = []
    const clock = new TestClock()
    const probe = new PlanProbe({
      pool,
      catalog: () => CATALOG,
      clock,
      fetcher: async (_input, init) => {
        calls.push(String(init?.body))
        return Response.json({ usage: { opencode: { billing_source: "go" } } })
      },
    })
    probe.probe(keyID)
    await Bun.sleep(20)
    expect(pool.views()[0]!.billingSource).toBe("go")
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain("reply with the single word: ok")
    expect(calls[0]).toContain('"max_tokens":1')
  })

  test("walks to the next candidate after 15 seconds", async () => {
    const { pool, keyID } = makePool()
    const clock = new TestClock()
    const models: string[] = []
    const probe = new PlanProbe({
      pool,
      catalog: () => CATALOG,
      clock,
      fetcher: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { model: string }
        models.push(body.model)
        return body.model === "hy4-flash"
          ? new Response("no", { status: 400 })
          : Response.json({ usage: { opencode: { billing_source: "go-plus" } } })
      },
    })
    probe.probe(keyID)
    await Bun.sleep(30)
    expect(models).toEqual(["hy4-flash", "claude-haiku-5-5"])
    expect(clock.time).toBe(1_000_000_000 + 15_000)
    expect(pool.views()[0]!.billingSource).toBe("go-plus")
  })

  test("fetches the public Go list when the shared catalog is empty", async () => {
    const { pool, keyID } = makePool()
    const clock = new TestClock()
    let posts = 0
    const probe = new PlanProbe({
      pool,
      catalog: () => [],
      clock,
      fetcher: async (_input, init) => {
        if ((init?.method ?? "GET") === "GET") {
          return Response.json({
            data: [
              {
                id: "hy4-flash",
                name: "hy4",
                type: "chat",
                cost: { text: { input: { price: 0.07 }, output: { price: 0.281 } } },
                limit: { context: 1_000_000 },
                go: { training: false },
              },
            ],
          })
        }
        posts++
        return Response.json({ usage: { opencode: { billing_source: "go" } } })
      },
    })
    probe.probe(keyID)
    await Bun.sleep(30)
    expect(posts).toBe(1)
    expect(pool.views()[0]!.billingSource).toBe("go")
  })

  test("stops on a rejected key and marks a workspace without Go", async () => {
    const { pool, keyID } = makePool()
    const clock = new TestClock()
    let calls = 0
    const invalid = new PlanProbe({
      pool,
      catalog: () => CATALOG,
      clock,
      fetcher: async () => {
        calls++
        return new Response("no", { status: 401 })
      },
    })
    invalid.probe(keyID)
    await Bun.sleep(20)
    expect(calls).toBe(1)
    expect(pool.views()[0]!.billingSource).toBeNull()

    const noGo = new PlanProbe({
      pool,
      catalog: () => CATALOG,
      clock,
      fetcher: async () => new Response("no", { status: 403 }),
    })
    noGo.probe(keyID)
    await Bun.sleep(20)
    expect(pool.views()[0]!.billingSource).toBe("none")
  })

  test("waits for one idle hour and any traffic postpones it", async () => {
    const clock = new TestClock()
    const { pool, keyID } = makePool("oc_sk_one", clock)
    let calls = 0
    const probe = new PlanProbe({
      pool,
      catalog: () => CATALOG,
      clock,
      fetcher: async () => {
        calls++
        return Response.json({ usage: { opencode: { billing_source: "go" } } })
      },
    })
    // A request just went through, so the key is not idle.
    pool.markAttempt(keyID)
    probe.start()
    await Bun.sleep(20)
    expect(calls).toBe(0)

    clock.time += 60 * 60 * 1000 - 1
    clock.fire()
    await Bun.sleep(20)
    expect(calls).toBe(0)

    clock.time += 2
    clock.fire()
    await Bun.sleep(20)
    expect(calls).toBe(1)

    // After a probe the next one is an hour away, even if the key stays idle.
    clock.fire()
    await Bun.sleep(20)
    expect(calls).toBe(1)
    probe.stop()
  })

  test("a new key is probed immediately even when the last probe is recent", async () => {
    const { pool, keyID } = makePool()
    const clock = new TestClock()
    let calls = 0
    const probe = new PlanProbe({
      pool,
      catalog: () => CATALOG,
      clock,
      fetcher: async () => {
        calls++
        return Response.json({ usage: { opencode: { billing_source: "go" } } })
      },
    })
    probe.probe(keyID)
    await Bun.sleep(20)
    probe.probe(keyID)
    await Bun.sleep(20)
    expect(calls).toBe(2)
  })
})
