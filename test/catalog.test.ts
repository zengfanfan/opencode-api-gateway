import { describe, expect, test } from "bun:test"
import { CommandcodeCatalog, fetchCatalog, type CommandcodeModel } from "../src/catalog"
import type { Clock, TimerHandle } from "../src/clock"

class FakeClock implements Clock {
  time = 1_000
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

const payload = {
  object: "list",
  data: [
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", created: 1, context_length: 1_000_000, supported_endpoints: ["/messages"] },
    {
      id: "deepseek/deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      created: 2,
      context_length: 1_000_000,
      supported_endpoints: ["/chat/completions", "/messages"],
    },
    { id: "bad", name: "Bad", created: 3, context_length: 0, supported_endpoints: [] },
    { id: "deepseek/deepseek-v4.1-flash", name: "Duplicate", created: 4, context_length: 1, supported_endpoints: [] },
  ],
}

describe("fetchCatalog", () => {
  test("parses the public list, dedupes ids, and sends no credentials", async () => {
    const seen: Array<{ url: string; headers: Headers; redirect?: RequestInit["redirect"] }> = []
    const models = await fetchCatalog(async (input, init) => {
      seen.push({ url: String(input), headers: new Headers(init?.headers), redirect: init?.redirect })
      return Response.json(payload)
    })
    expect(models).toEqual([
      {
        id: "claude-haiku-5-5",
        name: "Claude Haiku 5.5",
        contextLength: 1_000_000,
        endpoints: ["/messages"],
        created: 1,
      },
      {
        id: "deepseek/deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        contextLength: 1_000_000,
        endpoints: ["/chat/completions", "/messages"],
        created: 2,
      },
    ])
    expect(seen[0]!.url).toBe("https://api.commandcode.ai/provider/v1/models")
    expect(seen[0]!.headers.get("authorization")).toBeNull()
    expect(seen[0]!.redirect).toBe("manual")
  })

  test("rejects redirects and non-200 responses", async () => {
    await expect(fetchCatalog(async () => new Response(null, { status: 302 }))).rejects.toThrow("redirect")
    await expect(fetchCatalog(async () => new Response("nope", { status: 500 }))).rejects.toThrow("500")
  })
})

describe("CommandcodeCatalog", () => {
  function fixed(models: readonly CommandcodeModel[]): () => Response {
    return () =>
      Response.json({
        object: "list",
        data: models.map((item) => ({
          id: item.id,
          name: item.name,
          created: item.created,
          context_length: item.contextLength,
          supported_endpoints: item.endpoints,
        })),
      })
  }

  test("refreshes on start, every hour, and keeps the old models on failure", async () => {
    const clock = new FakeClock()
    let calls = 0
    let fail = false
    let notified = 0
    const catalog = new CommandcodeCatalog({
      clock,
      notify: () => notified++,
      fetcher: async () => {
        calls++
        if (fail) return new Response("down", { status: 503 })
        return fixed([{ id: "m1", name: "M1", contextLength: 1000, endpoints: ["/chat/completions"], created: 1 }])()
      },
    })
    catalog.start()
    await catalog.refresh()
    expect(calls).toBe(1)
    expect(catalog.current().map((item) => item.id)).toEqual(["m1"])
    expect(catalog.status()).toMatchObject({ models: 1, error: null, stale: false })

    clock.advance(60 * 60 * 1000)
    await catalog.refresh()
    expect(calls).toBe(2)

    fail = true
    await catalog.refresh()
    expect(catalog.current().map((item) => item.id)).toEqual(["m1"])
    expect(catalog.status().error).toContain("503")
    expect(notified).toBe(2)
    catalog.stop()
  })

  test("stop aborts an in-flight refresh without notifying", async () => {
    let aborted = false
    let notified = 0
    const catalog = new CommandcodeCatalog({
      notify: () => notified++,
      fetcher: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true
            reject(new Error("aborted"))
          })
        }),
    })
    catalog.start()
    await Bun.sleep(0)
    catalog.stop()
    await Bun.sleep(0)
    expect(aborted).toBe(true)
    expect(notified).toBe(0)
  })
})
