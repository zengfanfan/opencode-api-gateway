import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseOptions } from "../src/config"
import { Pool } from "../src/pool"
import { Store } from "../src/store"
import { createProxy, type ProxyDeps, type ProxyFetcher } from "../src/proxy"

const directories: string[] = []
const stores: Store[] = []

function setup(opencodeKeys = 1, commandcodeKeys = 0) {
  const directory = mkdtempSync(join(tmpdir(), "gateway-units-"))
  directories.push(directory)
  const store = new Store({ dataFile: join(directory, "api-gateway.json") })
  store.open()
  stores.push(store)
  for (let index = 0; index < opencodeKeys; index++) store.addKey({ label: `OpenCode #${index + 1}`, key: `oc_sk_${index}` })
  for (let index = 0; index < commandcodeKeys; index++) store.addKey({ upstream: "commandcode", label: `CommandCode #${index + 1}`, key: `cmd_sk_${index}` })
  const config = parseOptions({ hedgeDelayMs: 50, attemptTimeoutMs: 2000, globalDeadlineMs: 4000, maxInflight: 2 })
  const opencodePool = new Pool(config)
  opencodePool.sync(store.keysFor("opencode"))
  const commandcodePool = new Pool(config)
  commandcodePool.sync(store.keysFor("commandcode"))
  return { store, opencodePool, commandcodePool, config }
}

const pollers = { opencode: { scheduleRefresh: () => undefined }, commandcode: { scheduleRefresh: () => undefined } } as unknown as ProxyDeps["pollers"]

function deps(value: ReturnType<typeof setup>, fetcher: ProxyFetcher): ProxyDeps {
  return {
    store: value.store,
    pools: { opencode: value.opencodePool, commandcode: value.commandcodePool },
    config: value.config,
    pollers,
    // A cell mapped to a CommandCode model is only attempted when the catalog knows that model.
    commandcodeModels: () => [{ id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek", contextLength: 1, endpoints: ["/chat/completions"], created: 1 }],
    // Same for OpenCode: the cell is only attempted when the model declares an API we can speak.
    opencodeCatalog: () => [{ id: "deepseek-v4.1-flash", name: "DeepSeek", apis: ["chat-completions"] }],
    fetcher,
  }
}

const sse = () => new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })

afterEach(() => {
  for (const store of stores.splice(0)) store.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("tier endpoints", () => {
  test("a tier serves the Responses API too", async () => {
    // The gateway re-expresses the body for the mapped model, so a tier works on every base.
    const value = setup(1)
    const proxy = createProxy(deps(value, async () => sse()))
    const response = await proxy(
      new Request("http://127.0.0.1:9999/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${value.store.clientKey}` },
        body: JSON.stringify({ model: "opus", input: "hi", stream: true }),
      }),
      { path: "/v1/responses", search: "" },
    )
    expect(response.status).toBe(200)
  })

  test("a tier rejects Gemini streaming instead of downgrading it", async () => {
    const value = setup(1)
    const fetcher: ProxyFetcher = async () => sse()
    const proxy = createProxy(deps(value, fetcher))
    // The tier path is what must refuse the downgrade, so it is addressed by tier name. The
    // internal `/inference/*` path is a plain forwarder and keeps streaming as it always did.
    const path = "/v1/models/opus:streamGenerateContent"
    // Reflect.construct because the node Request typings here reject the (url, init) overload.
    const googleRequest = Reflect.construct(globalThis.Request, [
      `http://127.0.0.1:9999${path}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": value.store.clientKey },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      },
    ]) as Request
    const response = await proxy(googleRequest, { path, search: "?alt=sse" })
    expect(response.status).toBe(400)
  })

  test("the removed Gemini prefix answers 404 instead of forwarding upstream", async () => {
    const value = setup(1)
    const seen: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        seen.push((input as Request).url)
        return sse()
      }),
    )
    const path = "/google/v1beta/models/opus:generateContent"
    const request = Reflect.construct(globalThis.Request, [
      `http://127.0.0.1:9999${path}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": value.store.clientKey },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      },
    ]) as Request
    const response = await proxy(request, { path, search: "" })
    expect(response.status).toBe(404)
    expect(seen).toEqual([])
  })

  test("an action the gateway does not serve is refused without touching an upstream", async () => {
    const value = setup(1)
    const seen: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        seen.push((input as Request).url)
        return sse()
      }),
    )
    for (const path of ["/v1/embeddings", "/v1/completions", "/anthropic/v1/messages/count_tokens"]) {
      const request = new Request(`http://127.0.0.1:9999${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${value.store.clientKey}` },
        body: JSON.stringify({ model: "opus", input: "hi" }),
      })
      const response = await proxy(request, { path, search: "" })
      expect(response.status).toBe(400)
      expect(((await response.json()) as any).error.type).toBe("UnsupportedFeature")
    }
    expect(seen).toEqual([])
  })
})

describe("upstream isolation", () => {
  test("CommandCode never receives OpenCode session headers", async () => {
    const value = setup(0, 1)
    const seen: Headers[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        seen.push((input as Request).headers)
        return sse()
      }),
    )
    value.store.tiers.haiku.low.commandcode = { id: "deepseek/deepseek-v4.1-flash", effort: null }
    await proxy(
      new Request("http://127.0.0.1:9999/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${value.store.clientKey}`,
          "x-opencode-session": "ses_secret",
          "x-opencode-session-id": "ses_secret",
        },
        body: JSON.stringify({ model: "haiku", messages: [{ role: "user", content: "hi" }], stream: true }),
      }),
      { path: "/v1/chat/completions", search: "" },
    )
    expect(seen[0]!.get("x-opencode-session")).toBeNull()
    expect(seen[0]!.get("x-opencode-session-id")).toBeNull()
  })
})
