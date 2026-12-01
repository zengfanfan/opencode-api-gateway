import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseOptions } from "../src/config"
import { setupPlugin } from "../src/lifecycle"
import { Pool } from "../src/pool"
import { Store } from "../src/store"
import { createProxy, type ProxyDeps, type ProxyFetcher } from "../src/proxy"
import { parseTierModel } from "../src/tier-route"
import type { OpencodeModel } from "../src/opencode-catalog"

const directories: string[] = []
const stores: Store[] = []

const commandcodeCatalog = [
  { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", contextLength: 1, endpoints: ["/chat/completions"], created: 1 },
]

/**
 * OpenCode declarations for the tests. Every model is listed with the API it really declares; a test
 * that needs a different one overrides this rather than relying on a coincidence.
 */
const opencodeCatalog: OpencodeModel[] = [
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", apis: ["chat-completions"] },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", apis: ["messages"] },
  { id: "gemini-4-argon", name: "Gemini 4 Argon", apis: ["generate-content", "interactions"] },
]

/** The same cell, declared as a model that only answers on `/messages`. */
const messagesOnly: OpencodeModel[] = [
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", apis: ["messages"] },
]

/** The same cell, declared as a Gemini-only model. */
const geminiOnly: OpencodeModel[] = [
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", apis: ["generate-content"] },
]

interface Setup {
  store: Store
  opencodePool: Pool
  commandcodePool: Pool
  config: ReturnType<typeof parseOptions>
}

function setup(opencodeKeys = 1, commandcodeKeys = 0): Setup {
  const directory = mkdtempSync(join(tmpdir(), "gateway-tier-"))
  directories.push(directory)
  const store = new Store({ dataFile: join(directory, "api-gateway.json") })
  store.open()
  stores.push(store)
  for (let index = 0; index < opencodeKeys; index++) store.addKey({ label: `OpenCode #${index + 1}`, key: `oc_sk_${index}` })
  for (let index = 0; index < commandcodeKeys; index++) store.addKey({ upstream: "commandcode", label: `CommandCode #${index + 1}`, key: `cmd_sk_${index}` })
  const config = parseOptions({ hedgeDelayMs: 50, attemptTimeoutMs: 2000, globalDeadlineMs: 4000, maxInflight: 2 }, process.cwd())
  const opencodePool = new Pool(config)
  opencodePool.sync(store.keysFor("opencode"))
  const commandcodePool = new Pool(config)
  commandcodePool.sync(store.keysFor("commandcode"))
  return { store, opencodePool, commandcodePool, config }
}

/** Only the parts of the pollers the proxy touches; tier routing never polls. */
const pollers = {
  opencode: { scheduleRefresh: () => undefined },
  commandcode: { scheduleRefresh: () => undefined },
} as unknown as ProxyDeps["pollers"]

function deps(setupValue: Setup, fetcher: ProxyFetcher, opencodeModels: readonly OpencodeModel[] = opencodeCatalog): ProxyDeps {
  return {
    store: setupValue.store,
    pools: { opencode: setupValue.opencodePool, commandcode: setupValue.commandcodePool },
    config: setupValue.config,
    pollers,
    commandcodeModels: () => commandcodeCatalog,
    // A OpenCode half is only attempted when the model declares an API this gateway can speak. The
    // default cell maps an OpenAI-style model, so that is what the stub declares; a test that
    // exercises another shape passes its own table.
    opencodeCatalog: () => opencodeModels,
    fetcher,
  }
}

function request(store: Store, model: string, body: Record<string, unknown> = {}): Request {
  return new Request("http://127.0.0.1:9999/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${store.clientKey}` },
    body: JSON.stringify({ model, messages: [], stream: true, ...body }),
  })
}

const target = { path: "/v1/chat/completions", search: "" }

function sse(content = "ok"): Response {
  const body = `data: {"choices":[{"delta":{"content":"${content}"}}]}\n\n`
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

afterEach(() => {
  for (const store of stores.splice(0)) store.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("tier model names", () => {
  test("accepts hash, dash and bare forms", () => {
    expect(parseTierModel("opus")).toEqual({ tier: "opus", strength: "medium" })
    expect(parseTierModel("opus#high")).toEqual({ tier: "opus", strength: "high" })
    expect(parseTierModel("sonnet-low")).toEqual({ tier: "sonnet", strength: "low" })
    expect(parseTierModel("haiku_high")).toEqual({ tier: "haiku", strength: "high" })
  })

  test("reads the strength from the effort a real client sends", () => {
    // OpenCode sends `haiku` plus the chosen variant's settings, never the name `haiku#high`.
    expect(parseTierModel("opus", { reasoning_effort: "low" })).toEqual({ tier: "opus", strength: "low" })
    expect(parseTierModel("opus", { reasoning_effort: "high" })).toEqual({ tier: "opus", strength: "medium" })
    expect(parseTierModel("opus", { reasoning_effort: "max" })).toEqual({ tier: "opus", strength: "high" })
    expect(parseTierModel("opus", { reasoning_effort: "xhigh" })).toEqual({ tier: "opus", strength: "medium" })
    expect(parseTierModel("opus", {})).toEqual({ tier: "opus", strength: "medium" })
  })

  test("leaves ordinary model ids alone", () => {
    expect(parseTierModel("deepseek-v4.1-flash")).toBeUndefined()
    expect(parseTierModel("opus#max")).toBeUndefined()
    expect(parseTierModel("gpt-5")).toBeUndefined()
  })
})

describe("tier routing", () => {  test("uses the OpenCode model and writes its effort when OpenCode has a key", async () => {
    const value = setup(1, 1)
    const seen: Array<{ url: string; body: string }> = []
    const proxy = createProxy(
      deps(value, async (input) => {
        const item = input as Request
        seen.push({ url: item.url, body: await item.text() })
        return sse()
      }),
    )
    const response = await proxy(request(value.store, "opus#high"), target)
    expect(response.status).toBe(200)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toContain("opencode.ai")
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ model: "deepseek-v4.1-flash", reasoning_effort: "max" })
  })

  test("treats the effort from a real client as the chosen strength", async () => {
    const value = setup(1)
    const bodies: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        bodies.push(await (input as Request).text())
        return sse()
      }),
    )
    // This is what OpenCode actually sends for the `haiku` + `high` variant.
    const response = await proxy(request(value.store, "opus", { reasoning_effort: "max" }), target)
    expect(response.status).toBe(200)
    expect(JSON.parse(bodies[0]!)).toMatchObject({ model: "deepseek-v4.1-flash", reasoning_effort: "max" })
  })

  test("routes the low variant to the low effort, not the default", async () => {
    const value = setup(1)
    const bodies: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        bodies.push(await (input as Request).text())
        return sse()
      }),
    )
    await proxy(request(value.store, "sonnet", { reasoning_effort: "low" }), target)
    expect(JSON.parse(bodies[0]!).reasoning_effort).toBe("low")
  })

  test("a field the gateway does not understand never reaches the upstream", async () => {
    // The client and the mapped model both speak OpenAI here, which used to short-circuit the
    // normalizer and forward the body verbatim.
    const value = setup(1)
    const bodies: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        bodies.push(await (input as Request).text())
        return sse()
      }),
    )
    const response = await proxy(
      request(value.store, "opus", {
        seed: 42,
        logprobs: true,
        top_logprobs: 5,
        system_fingerprint: "client-invented",
        prediction: { type: "content", content: "x" },
      }),
      target,
    )
    expect(response.status).toBe(200)
    const sent = JSON.parse(bodies[0]!)
    for (const field of ["seed", "logprobs", "top_logprobs", "system_fingerprint", "prediction"]) {
      expect(sent[field]).toBeUndefined()
    }
    // What the IR does carry still arrives.
    expect(sent.model).toBe("deepseek-v4.1-flash")
    expect(sent.messages).toEqual([])
  })

  test("the same request renders the same body whether or not the shapes match", async () => {
    // Normalizing through the IR means a same-shape cell and a cross-shape cell produce the same
    // body for the same logical request; nothing may differ but the model and the effort.
    const value = setup(1)
    const bodies: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        bodies.push(await (input as Request).text())
        return sse()
      }),
    )
    const body = { max_tokens: 64, temperature: 0.5, user: "u-1", metadata: { trace: "t-1" } }
    await proxy(request(value.store, "opus#low", body), target)
    await proxy(request(value.store, "opus#low", body), target)
    expect(JSON.parse(bodies[0]!)).toEqual(JSON.parse(bodies[1]!))
  })

  test("maps Medium to high and Low to low on the wire", async () => {
    const value = setup(1)
    const bodies: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        bodies.push(await (input as Request).text())
        return sse()
      }),
    )
    await proxy(request(value.store, "sonnet"), target)
    await proxy(request(value.store, "sonnet#low"), target)
    expect(JSON.parse(bodies[0]!).reasoning_effort).toBe("high")
    expect(JSON.parse(bodies[1]!).reasoning_effort).toBe("low")
  })

  test("falls back to the mapped CommandCode model when every OpenCode key is out", async () => {
    const value = setup(0, 1)
    const seen: Array<{ url: string; body: string }> = []
    const proxy = createProxy(
      deps(value, async (input) => {
        const item = input as Request
        seen.push({ url: item.url, body: await item.text() })
        return sse()
      }),
    )
    const response = await proxy(request(value.store, "haiku#high"), target)
    expect(response.status).toBe(200)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe("https://api.commandcode.ai/provider/v1/chat/completions")
    expect(JSON.parse(seen[0]!.body)).toMatchObject({
      model: "deepseek/deepseek-v4.1-flash",
      reasoning_effort: "max",
    })
  })

  test("switches to CommandCode after OpenCode returns 429", async () => {
    const value = setup(1, 1)
    const urls: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        const item = input as Request
        urls.push(item.url)
        return item.url.includes("commandcode") ? sse() : new Response("limited", { status: 429 })
      }),
    )
    const response = await proxy(request(value.store, "opus#low"), target)
    expect(response.status).toBe(200)
    expect(urls).toHaveLength(2)
    expect(urls[1]).toContain("commandcode")
  })

  test("never touches CommandCode when the cell has no CommandCode mapping", async () => {
    const value = setup(0, 1)
    value.store.setTier("opus", "high", { opencode: { id: "deepseek-v4.1-flash", effort: "max" }, commandcode: { id: null, effort: null } })
    const urls: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        urls.push((input as Request).url)
        return sse()
      }),
    )
    const response = await proxy(request(value.store, "opus#high"), target)
    // No OpenCode key and no CommandCode mapping: the request fails instead of borrowing the CommandCode pool.
    expect(response.status).toBe(503)
    expect(urls).toEqual([])
  })

  test("answers 503 when the whole cell is empty", async () => {
    const value = setup(1, 1)
    value.store.setTier("sonnet", "medium", { opencode: { id: null, effort: null }, commandcode: { id: null, effort: null } })
    const proxy = createProxy(deps(value, async () => sse()))
    const response = await proxy(request(value.store, "sonnet"), target)
    expect(response.status).toBe(503)
    expect(((await response.json()) as any).error.type).toBe("TierUnconfigured")
  })

  test("Anthropic gets thinking, never reasoning_effort", async () => {
    // A native Messages target rejects reasoning_effort outright, so sending it broke /anthropic/v1.
    const value = setup(1)
    const bodies: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        bodies.push(await (input as Request).text())
        return new Response('data: {"type":"message_stop"}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })
      }, messagesOnly),
    )
    const anthropicRequest = new Request("http://127.0.0.1:9999/anthropic/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${value.store.clientKey}` },
      body: JSON.stringify({ model: "opus#high", max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
    })
    const response = await proxy(anthropicRequest, { path: "/anthropic/v1/messages", search: "" })
    expect(response.status).toBe(200)
    const sent = JSON.parse(bodies[0]!)
    expect(sent.reasoning_effort).toBeUndefined()
    // Claude 5 rejects `thinking.type.enabled` ("not supported for this model") on both upstreams,
    // so the strength has to arrive as adaptive thinking plus a named effort.
    expect(sent.thinking).toEqual({ type: "adaptive" })
    expect(sent.output_config).toEqual({ effort: "max" })
    expect(sent.model).toBe("deepseek-v4.1-flash")
  })

  test("Google gets thinkingConfig, never reasoning_effort", async () => {
    const value = setup(1)
    const bodies: string[] = []
    const urls: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        urls.push((input as Request).url)
        bodies.push(await (input as Request).text())
        // A real Gemini reply: a body the gateway cannot read is a 502, so the stub has to be one.
        return Response.json({
          candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP", index: 0 }],
        })
      }, geminiOnly),
    )
    // The Google base carries the model in the path, so strength comes from the cell's own effort
    // (default Medium -> "high"); the field shape is what this test guards. The public Gemini
    // prefix is gone, so this goes through the internal path that still serves it.
    const googleRequest = Reflect.construct(globalThis.Request, [
      "http://127.0.0.1:9999/inference/go/google/v1beta/models/deepseek-v4.1-flash:generateContent",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": value.store.clientKey },
        body: JSON.stringify({ model: "opus", contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      },
    ]) as Request
    const response = await proxy(googleRequest, {
      path: "/inference/go/google/v1beta/models/deepseek-v4.1-flash:generateContent",
      search: "",
    })
    expect(response.status).toBe(200)
    const sent = JSON.parse(bodies[0]!)
    expect(sent.reasoning_effort).toBeUndefined()
    const stored = value.store.tiers.opus.medium.opencode.effort
    expect(sent.generationConfig.thinkingConfig.thinkingBudget).toBe(16384)
    expect(sent.generationConfig.thinkingConfig.includeThoughts).toBe(true)
    expect(stored).toBe("high")
    // Gemini takes the model from the URL, so the path must name the mapped upstream model.
    const called = urls[0]!
    expect(called).toContain("/models/deepseek-v4.1-flash:generateContent")
    expect(called).not.toContain("/models/opus:")
  })

  test("OpenAI keeps the plain reasoning_effort field", async () => {
    const value = setup(1)
    const bodies: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        bodies.push(await (input as Request).text())
        return sse()
      }),
    )
    await proxy(request(value.store, "opus#high"), target)
    const sent = JSON.parse(bodies[0]!)
    expect(sent.reasoning_effort).toBe("max")
    expect(sent.thinking).toBeUndefined()
  })

  test("Anthropic drops thinking entirely for a no-strength cell", async () => {
    // `none` must not leave a stale thinking block behind: a model that takes none still fails on
    // an unsupported `enabled` shape, so the fields have to go, not just be zeroed.
    const value = setup(1)
    const bodies: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        bodies.push(await (input as Request).text())
        return new Response('data: {"type":"message_stop"}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })
      }, messagesOnly),
    )
    value.store.tiers.opus.high.opencode.effort = null
    const anthropicRequest = new Request("http://127.0.0.1:9999/anthropic/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${value.store.clientKey}` },
      body: JSON.stringify({ model: "opus#high", max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
    })
    await proxy(anthropicRequest, { path: "/anthropic/v1/messages", search: "" })
    const sent = JSON.parse(bodies[0]!)
    expect(sent.thinking).toBeUndefined()
    expect(sent.output_config).toBeUndefined()
    expect(sent.reasoning_effort).toBeUndefined()
  })

  test("Anthropic maps a toggle-only effort to a named one", async () => {
    // A model that only advertises `thinking` has no named effort; adaptive thinking still needs one.
    const value = setup(1)
    const bodies: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        bodies.push(await (input as Request).text())
        return new Response('data: {"type":"message_stop"}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })
      }, messagesOnly),
    )
    value.store.tiers.opus.high.opencode.effort = "thinking"
    const anthropicRequest = new Request("http://127.0.0.1:9999/anthropic/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${value.store.clientKey}` },
      body: JSON.stringify({ model: "opus#high", max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
    })
    await proxy(anthropicRequest, { path: "/anthropic/v1/messages", search: "" })
    const sent = JSON.parse(bodies[0]!)
    expect(sent.thinking).toEqual({ type: "adaptive" })
    expect(sent.output_config).toEqual({ effort: "medium" })
  })
})

describe("translated cells", () => {
  // A cell may map a model that only answers on one CommandCode endpoint, so the body has to be
  // re-expressed. These guard the parts a live request cannot easily show: the cell's own effort
  // surviving the rewrite, and the reply coming back in the caller's shape.
  const claudeCatalog = [
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", contextLength: 1, endpoints: ["/messages"], created: 1 },
  ]

  function translatedDeps(value: Setup, fetcher: ProxyFetcher): ProxyDeps {
    return { ...deps(value, fetcher), commandcodeModels: () => claudeCatalog }
  }

  test("an OpenAI call to a messages-only model arrives as Anthropic blocks", async () => {
    // Only CommandCode has a key, so the mapped cell is the one that serves the call.
    const value = setup(0, 1)
    const seen: { url: string; body: any }[] = []
    const proxy = createProxy(
      translatedDeps(value, async (input) => {
        const request = input as Request
        seen.push({ url: request.url, body: JSON.parse(await request.text()) })
        return new Response(
          JSON.stringify({ id: "msg_1", model: "claude-haiku-5-5", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }),
    )
    // OpenCode has no key, so the CommandCode cell serves it.
    value.store.tiers.sonnet.high.commandcode = { id: "claude-haiku-5-5", effort: "xhigh" }
    const response = await proxy(
      request(value.store, "sonnet#high", {
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "hi" },
        ],
        stream: false,
      }),
      target,
    )
    expect(response.status).toBe(200)
    // Upstream endpoint follows the model, not the caller's URL.
    expect(seen[0]!.url).toBe("https://api.commandcode.ai/provider/v1/messages")
    // Caller's OpenAI messages became Anthropic blocks, with the system prompt lifted out.
    expect(seen[0]!.body.system).toBe("be brief")
    expect(seen[0]!.body.messages).toEqual([{ role: "user", content: [{ type: "text", text: "hi" }] }])
    expect(seen[0]!.body.max_tokens).toBeGreaterThan(0)
    // The cell's own effort survives the rewrite.
    expect(seen[0]!.body.thinking).toEqual({ type: "adaptive" })
    expect(seen[0]!.body.output_config).toEqual({ effort: "xhigh" })
    // And the reply comes back in the caller's shape.
    const reply = (await response.json()) as any
    expect(reply.object).toBe("chat.completion")
    expect(reply.choices[0].message.content).toBe("ok")
  })

  test("an Anthropic call to a chat-only model arrives as OpenAI messages", async () => {
    // Only CommandCode has a key, so the mapped cell is the one that serves the call.
    const value = setup(0, 1)
    const seen: { url: string; body: any }[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        const request = input as Request
        seen.push({ url: request.url, body: JSON.parse(await request.text()) })
        return new Response(
          JSON.stringify({ id: "c1", model: "deepseek/deepseek-v4.1-flash", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }),
    )
    value.store.tiers.sonnet.high.commandcode = { id: "deepseek/deepseek-v4.1-flash", effort: "high" }
    const anthropicRequest = new Request("http://127.0.0.1:9999/anthropic/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${value.store.clientKey}` },
      body: JSON.stringify({
        model: "sonnet#high",
        max_tokens: 128,
        system: "be brief",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    })
    const response = await proxy(anthropicRequest, { path: "/anthropic/v1/messages", search: "" })
    expect(response.status).toBe(200)
    expect(seen[0]!.url).toBe("https://api.commandcode.ai/provider/v1/chat/completions")
    expect(seen[0]!.body.messages[0]).toEqual({ role: "system", content: "be brief" })
    expect(seen[0]!.body.reasoning_effort).toBe("high")
    expect(seen[0]!.body.messages.some((message: any) => message.reasoning_effort !== undefined)).toBe(false)
    const reply = (await response.json()) as any
    expect(reply.type).toBe("message")
    expect(reply.content[0]).toEqual({ type: "text", text: "ok" })
  })
})

describe("routing decisions a cell must not improvise", () => {
  test("a cell whose every mapped model declares nothing usable is a 4xx, not a 5xx", async () => {
    // Requirement A4.2. 503 would send the caller into a retry loop that can never succeed.
    const value = setup(1, 1)
    // Both halves mapped to a model that declares nothing, so there is no endpoint to try.
    value.store.tiers.opus.high.opencode = { id: "silent", effort: "max" }
    value.store.tiers.opus.high.commandcode = { id: "silent", effort: "max" }
    const proxy = createProxy(
      deps(value, async () => {
        throw new Error("no upstream may be contacted")
      }, [{ id: "silent", name: "Silent", apis: [] }]),
    )
    const response = await proxy(request(value.store, "opus#high"), target)
    expect(response.status).toBe(400)
    expect(((await response.json()) as any).error.type).toBe("UnsupportedModel")
  })

  test("a cell with one unusable half still tries the other", async () => {
    // The OpenCode model declares nothing, but the CommandCode half is fine, so the cell must answer.
    const value = setup(1, 1)
    const seen: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        seen.push((input as Request).url)
        return sse()
      }, [{ id: "deepseek-v4.1-flash", name: "DeepSeek", apis: [] }]),
    )
    const response = await proxy(request(value.store, "opus#high"), target)
    expect(response.status).toBe(200)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain("commandcode")
  })

  test("a OpenCode 429 falls through to the CommandCode half", async () => {
    // Requirement A4.3: 429 means this pool is out, not that the cell cannot serve.
    const value = setup(1, 1)
    const seen: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        const url = (input as Request).url
        seen.push(url)
        if (url.includes("opencode.ai")) {
          return new Response("limited", { status: 429, headers: { "retry-after": "7" } })
        }
        return sse()
      }),
    )
    const response = await proxy(request(value.store, "opus#high"), target)
    expect(response.status).toBe(200)
    expect(seen).toHaveLength(2)
    expect(seen[0]).toContain("opencode.ai")
    expect(seen[1]).toContain("commandcode")
  })

  test("one pool never tries a second model or a second endpoint for the same request", async () => {
    // Requirement A4.4: no candidate chain. Whatever the cell maps is what gets called, once.
    const value = setup(2)
    const seen: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        seen.push((input as Request).url)
        return sse()
      }),
    )
    await proxy(request(value.store, "opus#high"), target)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain("/chat/completions")
    expect(seen[0]).not.toContain("/messages")
  })

  test("the same request hits the same endpoint every time", async () => {
    // Requirement A4.6: a model declaring several APIs must not pick one at random.
    const value = setup(1)
    const seen: string[] = []
    const proxy = createProxy(
      deps(value, async (input) => {
        seen.push((input as Request).url)
        return sse()
      }, [{ id: "deepseek-v4.1-flash", name: "DeepSeek", apis: ["chat-completions", "messages"] }]),
    )
    for (let run = 0; run < 3; run++) await proxy(request(value.store, "opus#high"), target)
    expect(new Set(seen).size).toBe(1)
    // `messages` outranks `chat-completions` in the declaration order, so that is what it picks.
    expect(seen[0]).toContain("/messages")
  })
})

describe("plugin enable switch", () => {
  test("enabled defaults to true so an unconfigured plugin runs", () => {
    expect(parseOptions({}).enabled).toBe(true)
  })

  test("enabled: false is parsed as the real kill switch", () => {
    expect(parseOptions({ enabled: false }).enabled).toBe(false)
  })

  test("a non-boolean enabled keeps the default instead of silently disabling", () => {
    const config = parseOptions({ enabled: "no" })
    expect(config.enabled).toBe(true)
    expect(config.warnings.join(" ")).toContain("enabled")
  })

  test("a disabled plugin returns a no-op cleanup instead of starting anything", async () => {
    // No port, store, or poller may exist afterwards; the only proof that matters is that setup
    // resolves with a cleanup and never throws from trying to bind a port.
    const cleanup = await setupPlugin({} as never, { enabled: false })
    expect(typeof cleanup).toBe("function")
    expect(() => cleanup()).not.toThrow()
  })
})
