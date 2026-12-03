import { describe, expect, test } from "bun:test"
import { fetchGoCatalog, OpencodeCatalog } from "../src/opencode-catalog"
import { opencodeProtocolFor } from "../src/tier-route"

/** A models page in the shape OpenCode really returns: `api` is an object keyed by API name. */
function page(models: Array<{ id: string; api?: Record<string, unknown> }>) {
  return Response.json({
    object: "list",
    data: models.map((model) => ({ id: model.id, name: model.id, object: "model", api: model.api })),
  })
}

describe("the OpenCode model catalog", () => {
  test("reads the declared API names off each model", async () => {
    const models = await fetchGoCatalog(
      async () =>
        page([
          { id: "deepseek-v4.1-flash", api: { "chat-completions": { base_url: "x", sdk: null, capabilities: {} } } },
          { id: "claude-haiku-5-5", api: { messages: { base_url: "y", sdk: null, capabilities: {} } } },
          { id: "gemini-4-argon", api: { "generate-content": {}, interactions: {} } },
        ]),
      "oc_sk_test",
    )
    expect(models.map((model) => model.id)).toEqual(["deepseek-v4.1-flash", "claude-haiku-5-5", "gemini-4-argon"])
    expect(models[0]!.apis).toEqual(["chat-completions"])
    expect(models[2]!.apis).toEqual(["generate-content", "interactions"])
  })

  test("a model that declares nothing is kept, with no APIs", async () => {
    // Kept rather than dropped: "exists but declares nothing usable" and "does not exist" are
    // different states, and only the caller knows which one should be hidden.
    const models = await fetchGoCatalog(async () => page([{ id: "silent-model" }]), "oc_sk_test")
    expect(models).toEqual([{ id: "silent-model", name: "silent-model", apis: [] }])
  })

  test("sends the key, because the OpenCode list is not public", async () => {
    let seen: string | undefined
    await fetchGoCatalog(async (_input, init) => {
      seen = new Headers(init?.headers).get("authorization") ?? undefined
      return page([])
    }, "oc_sk_secret")
    expect(seen).toBe("Bearer oc_sk_secret")
  })

  test("a failed fetch keeps the previous answer instead of emptying the list", async () => {
    let fail = false
    const catalog = new OpencodeCatalog({
      key: () => "oc_sk_test",
      fetcher: async () => {
        if (fail) return new Response("nope", { status: 500 })
        return page([{ id: "deepseek-v4.1-flash", api: { "chat-completions": {} } }])
      },
    })
    catalog.start()
    await catalog.refresh()
    expect(catalog.current()).toHaveLength(1)
    fail = true
    await catalog.refresh()
    expect(catalog.current()).toHaveLength(1)
    expect(catalog.status().error).toContain("500")
    catalog.stop()
  })

  test("without a key it never asks, and reports itself stale", async () => {
    let calls = 0
    const catalog = new OpencodeCatalog({
      key: () => undefined,
      fetcher: async () => {
        calls++
        return page([])
      },
    })
    catalog.start()
    await catalog.refresh()
    expect(calls).toBe(0)
    expect(catalog.status().stale).toBe(true)
    catalog.stop()
  })

  test("starts fetching once a key appears", async () => {
    // This is the startup order that emptied the page: the catalog starts before the store is
    // active, so its first refresh has no key. A later refresh must pick it up.
    let key: string | undefined
    const catalog = new OpencodeCatalog({
      key: () => key,
      fetcher: async () => page([{ id: "deepseek-v4.1-flash", api: { "chat-completions": {} } }]),
    })
    catalog.start()
    await catalog.refresh()
    expect(catalog.current()).toHaveLength(0)

    key = "oc_sk_later"
    await catalog.refresh()
    expect(catalog.current().map((model) => model.id)).toEqual(["deepseek-v4.1-flash"])
    catalog.stop()
  })
})

describe("the protocol a declaration implies", () => {
  test("maps each declared API onto the shape the gateway sends", () => {
    expect(opencodeProtocolFor(["chat-completions"])).toBe("openai")
    expect(opencodeProtocolFor(["messages"])).toBe("anthropic")
    expect(opencodeProtocolFor(["generate-content"])).toBe("google")
  })

  test("declaring several always resolves to the same one", () => {
    // The order in the JSON must not decide the endpoint: a request has to be reproducible.
    expect(opencodeProtocolFor(["generate-content", "interactions"])).toBe("google")
    expect(opencodeProtocolFor(["interactions", "generate-content"])).toBe("google")
    expect(opencodeProtocolFor(["messages", "chat-completions"])).toBe("anthropic")
    expect(opencodeProtocolFor(["chat-completions", "messages"])).toBe("anthropic")
  })

  test("declaring nothing usable means the model cannot be called", () => {
    expect(opencodeProtocolFor([])).toBeUndefined()
    expect(opencodeProtocolFor(["interactions"])).toBeUndefined()
    expect(opencodeProtocolFor(["something-new"])).toBeUndefined()
  })
})
