import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseOptions } from "../src/config"
import { Pool } from "../src/pool"
import { Store } from "../src/store"
import { UsagePoller } from "../src/usage"
import { createProxy, type ProxyDeps, type ProxyFetcher } from "../src/proxy"
import { routeFor } from "../src/routing"

const directories: string[] = []
const stores: Store[] = []
const pollers: UsagePoller[] = []

const commandcodeCatalog = [
  {
    id: "deepseek/deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    contextLength: 1_000_000,
    endpoints: ["/chat/completions"],
    created: 1,
  },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", contextLength: 1_000_000, endpoints: ["/messages"], created: 1 },
]

interface Setup {
  store: Store
  pool: Pool
  commandcodePool: Pool
  config: import("../src/config").Config
  poller: UsagePoller
  commandcodePoller: UsagePoller
}

function setup(keys = 2, options: Record<string, unknown> = {}, commandcodeKeys = 0): Setup {
  const directory = mkdtempSync(join(tmpdir(), "gateway-proxy-"))
  directories.push(directory)
  const store = new Store({ dataFile: join(directory, "api-gateway.json") })
  stores.push(store)
  expect(store.open()).toBe(true)
  for (let index = 0; index < keys; index++) store.addKey({ label: `OpenCode #${index + 1}`, key: `oc_sk_${index}` })
  for (let index = 0; index < commandcodeKeys; index++) {
    store.addKey({ upstream: "commandcode", label: `CommandCode #${index + 1}`, key: `cmd_sk_${index}` })
  }
  const config = parseOptions(
    {
      hedgeDelayMs: 500,
      attemptTimeoutMs: 5_000,
      reasoningBudgetMs: 5_000,
      globalDeadlineMs: 10_000,
      maxInflight: 2,
      postCommitIdleTimeoutMs: 0,
      ...options,
    },
    process.cwd(),
  )
  const pool = new Pool(config)
  pool.sync(store.keysFor("opencode"))
  const commandcodePool = new Pool(config)
  commandcodePool.sync(store.keysFor("commandcode"))
  const poller = new UsagePoller({
    store,
    pool,
    config,
    fetcher: async () => new Response("{}", { status: 200 }),
  })
  const commandcodePoller = new UsagePoller({
    store,
    pool: commandcodePool,
    config,
    upstream: "commandcode",
    fetcher: async () => new Response("{}", { status: 200 }),
  })
  poller.stop()
  commandcodePoller.stop()
  pollers.push(poller, commandcodePoller)
  return { store, pool, commandcodePool, config, poller, commandcodePoller }
}

function deps(setup: Setup, fetcher: ProxyFetcher): ProxyDeps {
  return {
    store: setup.store,
    pools: { opencode: setup.pool, commandcode: setup.commandcodePool },
    config: setup.config,
    pollers: { opencode: setup.poller, commandcode: setup.commandcodePoller },
    commandcodeModels: () => commandcodeCatalog,
    fetcher,
  }
}

function target(path = "/inference/go/openai/v1/chat/completions", search = "") {
  if (!routeFor(path, search)) throw new Error(`no route for ${path}`)
  return { path, search }
}

function request(store: Store, body: unknown = { model: "model-a", messages: [] }, headers: Record<string, string> = {}) {
  return new Request("http://127.0.0.1:9999/inference/go/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${store.clientKey}`,
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

function upstreamKey(request: Request): string {
  const auth = request.headers.get("authorization") ?? ""
  return auth.startsWith("Bearer ") ? auth.slice(7) : request.headers.get("x-api-key") ?? ""
}

function sse(parts: string[], headers: Record<string, string> = {}): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream", ...headers } })
}

function openSse(parts: string[], keepOpen: boolean): { response: Response; push: (part: string) => void; close: () => void } {
  const encoder = new TextEncoder()
  let controller: ReadableStreamDefaultController<Uint8Array>
  let closed = false
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value
      for (const part of parts) value.enqueue(encoder.encode(part))
      if (!keepOpen) {
        closed = true
        value.close()
      }
    },
  })
  return {
    response: new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    push: (part: string) => {
      if (closed) return
      controller.enqueue(encoder.encode(part))
    },
    close: () => {
      if (closed) return
      closed = true
      try {
        controller.close()
      } catch {
        // already closed
      }
    },
  }
}

afterEach(async () => {
  for (const poller of pollers.splice(0)) poller.stop()
  for (const store of stores.splice(0)) await store.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("proxy authentication", () => {
  test("rejects missing, wrong, and placeholder client keys", async () => {
    const setupValue = setup(1)
    const proxy = createProxy(deps(setupValue, async () => new Response("no", { status: 500 })))
    const missing = await proxy(
      new Request("http://127.0.0.1:9999/inference/go/openai/v1/chat/completions", { method: "POST", body: "{}" }),
      target(),
    )
    expect(missing.status).toBe(401)
    const wrong = await proxy(request(setupValue.store, {}, { authorization: "Bearer nope" }), target())
    expect(wrong.status).toBe(401)
    const placeholder = await proxy(
      request(setupValue.store, {}, { authorization: "Bearer opencode-api-gateway" }),
      target(),
    )
    expect(placeholder.status).toBe(401)
  })
})

describe("proxy upstream isolation", () => {
  test("routes by model on the single /v1 base and rewrites the upstream model", async () => {
    const setupValue = setup(1, {}, 1)
    const seen: Request[] = []
    const proxy = createProxy(
      deps(setupValue, async (input) => {
        seen.push(input as Request)
        return sse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'])
      }),
    )
    const response = await proxy(
      request(setupValue.store, { model: "commandcode-deepseek-deepseek-v4.1-flash", messages: [] }),
      { path: "/v1/chat/completions", search: "" },
    )
    expect(response.status).toBe(200)
    expect(seen[0]!.url).toBe("https://api.commandcode.ai/provider/v1/chat/completions")
    expect(await seen[0]!.text()).toContain('"model":"deepseek/deepseek-v4.1-flash"')
  })

  test("routes the unified Anthropic base to CommandCode messages", async () => {
    const setupValue = setup(1, {}, 1)
    const seen: Request[] = []
    const proxy = createProxy(
      deps(setupValue, async (input) => {
        seen.push(input as Request)
        return sse(['event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"ok"}}\n\n'])
      }),
    )
    const response = await proxy(
      request(setupValue.store, { model: "commandcode-claude-haiku-5-5", max_tokens: 1, messages: [] }),
      { path: "/anthropic/v1/messages", search: "" },
    )
    expect(response.status).toBe(200)
    expect(seen[0]!.url).toBe("https://api.commandcode.ai/provider/v1/messages")
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer cmd_sk_0")
    expect(await seen[0]!.text()).toContain('"model":"claude-haiku-5-5"')
  })

  test("routes CommandCode chat to its origin with Bearer and no OpenCode headers", async () => {
    const setupValue = setup(0, {}, 1)
    const seen: Request[] = []
    const proxy = createProxy(
      deps(setupValue, async (input) => {
        seen.push(input as Request)
        return sse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'])
      }),
    )
    const response = await proxy(
      request(setupValue.store, { model: "deepseek/deepseek-v4.1-flash", messages: [] }),
      target("/inference/commandcode/openai/v1/chat/completions", "?key=leak&x=1"),
    )
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("ok")
    const upstream = seen[0]!
    expect(upstream.url).toBe("https://api.commandcode.ai/provider/v1/chat/completions?x=1")
    expect(upstream.headers.get("authorization")).toBe("Bearer cmd_sk_0")
    expect(upstream.headers.get("x-api-key")).toBeNull()
    expect(upstream.headers.get("x-opencode-session")).toBeNull()
    expect(upstream.headers.get("x-opencode-org-id")).toBeNull()
    expect(await upstream.text()).toContain("deepseek/deepseek-v4.1-flash")
  })

  test("uses Bearer for CommandCode Anthropic messages", async () => {
    const setupValue = setup(0, {}, 1)
    const seen: Request[] = []
    const proxy = createProxy(
      deps(setupValue, async (input) => {
        seen.push(input as Request)
        return sse(['event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"ok"}}\n\n'])
      }),
    )
    const response = await proxy(
      request(
        setupValue.store,
        { model: "claude-haiku-5-5", max_tokens: 1, messages: [] },
        { authorization: "", "x-api-key": setupValue.store.clientKey! },
      ),
      target("/inference/commandcode/anthropic/v1/messages"),
    )
    expect(response.status).toBe(200)
    const upstream = seen[0]!
    expect(upstream.url).toBe("https://api.commandcode.ai/provider/v1/messages")
    expect(upstream.headers.get("authorization")).toBe("Bearer cmd_sk_0")
    expect(upstream.headers.get("x-api-key")).toBeNull()
    expect(upstream.headers.get("x-opencode-session")).toBeNull()
  })

  test("does not use the other pool when one upstream has no key", async () => {
    const setupValue = setup(0, {}, 1)
    const proxy = createProxy(deps(setupValue, async () => new Response("no", { status: 500 })))
    const opencode = await proxy(request(setupValue.store), target())
    expect(opencode.status).toBe(503)
    expect(await opencode.text()).toContain("No usable opencode.ai key")
    setupValue.commandcodePool.markRateLimited(setupValue.store.keysFor("commandcode")[0]!.id, 60)
    const commandcode = await proxy(request(setupValue.store, { model: "deepseek/deepseek-v4.1-flash" }), target("/inference/commandcode/openai/v1/chat/completions"))
    expect(commandcode.status).toBe(429)
    expect(await commandcode.text()).toContain("All commandcode.ai keys")
  })

  test("OpenCode usage polling never sees a CommandCode key", async () => {
    const setupValue = setup(2, {}, 1)
    const seen: string[] = []
    const poller = new UsagePoller({
      store: setupValue.store,
      pool: setupValue.pool,
      config: setupValue.config,
      fetcher: async (_input, init) => {
        seen.push(new Headers(init?.headers).get("authorization") ?? "")
        return new Response("{}", { status: 200 })
      },
    })
    await poller.refreshAll()
    poller.stop()
    expect(seen).toEqual(["Bearer oc_sk_0", "Bearer oc_sk_1"])
  })

  test("redacts every pool key and the client key from terminal errors", async () => {
    const setupValue = setup(0, {}, 1)
    const clientKey = setupValue.store.clientKey!
    const proxy = createProxy(
      deps(setupValue, async () =>
        Response.json({ error: { message: `bad ${clientKey} cmd_sk_0 oc_sk_other` } }, { status: 400 }),
      ),
    )
    const response = await proxy(
      request(setupValue.store, { model: "deepseek/deepseek-v4.1-flash" }),
      target("/inference/commandcode/openai/v1/chat/completions"),
    )
    expect(response.status).toBe(400)
    const text = await response.text()
    expect(text).not.toContain(clientKey)
    expect(text).not.toContain("cmd_sk_0")
    expect(text).not.toContain("oc_sk_other")
    expect(text).toContain("[redacted]")
  })
})

describe("billing source", () => {
  test("reads it from a JSON response", async () => {
    const setupValue = setup(1)
    const proxy = createProxy(
      deps(setupValue, async () =>
        Response.json({ usage: { prompt_tokens: 1, opencode: { billing_source: "go-plus" } } }),
      ),
    )
    const response = await proxy(request(setupValue.store), target())
    expect(response.status).toBe(200)
    await response.text()
    expect(setupValue.pool.views()[0]!.billingSource).toBe("go-plus")
  })

  test("reads it from the final stream chunk", async () => {
    const setupValue = setup(1)
    const proxy = createProxy(
      deps(setupValue, async () =>
        sse([
          'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"opencode":{"billing_source":"go"}}}\n\n',
          "data: [DONE]\n\n",
        ]),
      ),
    )
    const response = await proxy(request(setupValue.store), target())
    expect(response.status).toBe(200)
    await response.text()
    expect(setupValue.pool.views()[0]!.billingSource).toBe("go")
  })
})

describe("proxy failover", () => {  test("uses the real key, removes query credentials, and commits the first key", async () => {
    const setupValue = setup(2)
    const seen: Request[] = []
    const proxy = createProxy(
      deps(setupValue, async (input) => {
        seen.push(input as Request)
        return sse(['data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'])
      }),
    )
    const response = await proxy(
      new Request("http://127.0.0.1:9999/inference/go/openai/v1/chat/completions?key=local&x=1", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${setupValue.store.clientKey}` },
        body: JSON.stringify({ model: "model-a", messages: [] }),
      }),
      target("/inference/go/openai/v1/chat/completions", "?key=local&x=1"),
    )
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("hello")
    expect(seen).toHaveLength(1)
    expect(upstreamKey(seen[0]!)).toBe("oc_sk_0")
    expect(seen[0]!.url).not.toContain("key=")
    expect(seen[0]!.url).toContain("x=1")
  })

  test("maps x-opencode-session-id and supplies a session when absent", async () => {
    const setupValue = setup(1)
    const seen: Array<string | null> = []
    const proxy = createProxy(
      deps(setupValue, async (input) => {
        seen.push((input as Request).headers.get("x-opencode-session"))
        return sse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'])
      }),
    )
    const mapped = request(setupValue.store, { model: "m", messages: [] }, { "x-opencode-session-id": "ses_test" })
    await (await proxy(mapped, target())).text()
    const fresh = request(setupValue.store, { model: "m", messages: [] })
    await (await proxy(fresh, target())).text()
    expect(seen[0]).toBe("ses_test")
    expect(seen[1]).toBeTruthy()
    expect(seen[1]).not.toBe("ses_test")
  })

  test("switches keys after 401 and marks the first key invalid", async () => {
    const setupValue = setup(2)
    let calls = 0
    const proxy = createProxy(
      deps(setupValue, async (input) => {
        calls++
        if (upstreamKey(input as Request) === "oc_sk_0") return new Response("denied", { status: 401 })
        return sse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'])
      }),
    )
    const response = await proxy(request(setupValue.store), target())
    expect(response.status).toBe(200)
    expect(calls).toBe(2)
    expect(setupValue.pool.list()[0]!.lastStatus).toBe("invalid")
  })

  test("retries a 401 with x-opencode-org-id when a workspace is configured", async () => {
    const setupValue = setup(1)
    setupValue.store.removeKey(setupValue.store.keys[0]!.id)
    setupValue.store.addKey({ label: "OpenCode #1", key: "oc_sk_workspace", workspaceID: "wrk_1" })
    setupValue.pool.sync(setupValue.store.keys)
    const orgHeaders: Array<string | null> = []
    let calls = 0
    const proxy = createProxy(
      deps(setupValue, async (input) => {
        calls++
        orgHeaders.push((input as Request).headers.get("x-opencode-org-id"))
        if (calls === 1) return new Response("denied", { status: 401 })
        return sse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'])
      }),
    )
    const response = await proxy(request(setupValue.store), target())
    expect(response.status).toBe(200)
    expect(orgHeaders).toEqual([null, "wrk_1"])
  })

  test("returns 400 immediately without trying another key", async () => {
    const setupValue = setup(2)
    let calls = 0
    const proxy = createProxy(
      deps(setupValue, async () => {
        calls++
        return new Response('{"error":{"message":"bad request"}}', { status: 400, headers: { "content-type": "application/json" } })
      }),
    )
    const response = await proxy(request(setupValue.store), target())
    expect(response.status).toBe(400)
    expect(calls).toBe(1)
    expect(await response.text()).toContain("bad request")
  })

  test("returns 429 when every candidate is rate limited", async () => {
    const setupValue = setup(2)
    const proxy = createProxy(
      deps(setupValue, async () => new Response("limited", { status: 429, headers: { "retry-after": "7" } })),
    )
    const response = await proxy(request(setupValue.store), target())
    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("7")
    expect(setupValue.pool.list().every((key) => key.lastStatus === "limited")).toBe(true)
  })

  test("does not follow redirects", async () => {
    const setupValue = setup(1)
    const proxy = createProxy(
      deps(setupValue, async () => new Response(null, { status: 302, headers: { location: "https://evil.example" } })),
    )
    const response = await proxy(request(setupValue.store), target())
    expect(response.status).toBe(502)
  })
})

describe("proxy streaming", () => {
  test("buffers reasoning and commits on visible content", async () => {
    const setupValue = setup(1)
    let calls = 0
    const proxy = createProxy(
      deps(setupValue, async () => {
        calls++
        return sse([
          'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"visible"}}]}\n\n',
        ])
      }),
    )
    const response = await proxy(request(setupValue.store), target())
    const text = await response.text()
    expect(response.status).toBe(200)
    expect(response.headers.get("x-should-retry")).toBe("false")
    expect(text).toContain("thinking")
    expect(text).toContain("visible")
    expect(calls).toBe(1)
  })

  test("switches keys when the first stream errors before content", async () => {
    const setupValue = setup(2)
    const proxy = createProxy(
      deps(setupValue, async (input) => {
        if (upstreamKey(input as Request) === "oc_sk_0") {
          return sse([
            'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n',
            'data: {"error":{"code":500,"message":"boom"}}\n\n',
          ])
        }
        return sse(['data: {"choices":[{"delta":{"content":"second"}}]}\n\n'])
      }),
    )
    const response = await proxy(request(setupValue.store), target())
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("second")
  })

  test("retries a 200 JSON error body", async () => {
    const setupValue = setup(2)
    const proxy = createProxy(
      deps(setupValue, async (input) => {
        if (upstreamKey(input as Request) === "oc_sk_0") {
          return new Response('{"error":{"code":429,"message":"quota"}}', {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }
        return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } })
      }),
    )
    const response = await proxy(request(setupValue.store), target())
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('{"ok":true}')
  })

  test("serializes side-effect tool requests", async () => {
    const setupValue = setup(2)
    let calls = 0
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const proxy = createProxy(
      deps(setupValue, async () => {
        calls++
        await gate
        return sse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'])
      }),
    )
    const pending = proxy(
      request(setupValue.store, { model: "model-a", messages: [], tools: [{ type: "web_search" }] }),
      target(),
    )
    await Bun.sleep(80)
    expect(calls).toBe(1)
    release?.()
    const response = await pending
    expect(response.status).toBe(200)
    expect(await response.text()).toContain("ok")
  })

  test("emits a non-retry error event after the post-commit idle timeout", async () => {
    const setupValue = setup(1, { postCommitIdleTimeoutMs: 60 })
    const open = openSse(['data: {"choices":[{"delta":{"content":"start"}}]}\n\n'], true)
    const proxy = createProxy(deps(setupValue, async () => open.response))
    const response = await proxy(request(setupValue.store), target())
    const text = await response.text()
    expect(text).toContain("start")
    expect(text).toContain("idle timeout")
    open.close()
  })

  test("replaces a retryable upstream error after commit with a safe non-retry event", async () => {    const setupValue = setup(2)
    let calls = 0
    const open = openSse(
      [
        'data: {"choices":[{"delta":{"content":"start"}}]}\n\n',
        'data: {"error":{"code":500,"message":"boom"}}\n\n',
      ],
      true,
    )
    const proxy = createProxy(
      deps(setupValue, async () => {
        calls++
        return open.response
      }),
    )
    const response = await proxy(request(setupValue.store), target())
    const text = await response.text()
    expect(text).toContain("start")
    expect(text).toContain("upstream error after commit")
    expect(text).not.toContain("boom")
    expect(calls).toBe(1)
    open.close()
  })

  test("uses the Responses error shape after committing Responses output", async () => {
    const setupValue = setup(1)
    const open = openSse(
      [
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"msg_1","content":[]}}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"item_id":"msg_1","delta":"start"}\n\n',
      ],
      true,
    )
    const proxy = createProxy(deps(setupValue, async () => open.response))
    const response = await proxy(request(setupValue.store), target("/inference/go/openai/v1/responses"))
    setTimeout(() => {
      open.push('event: error\ndata: {"type":"error","status":500,"error":{"type":"api_error","message":"boom"}}\n\n')
      open.close()
    }, 50)
    const text = await response.text()
    expect(text).toContain("start")
    expect(text).toContain("event: error")
    expect(text).toContain('"status":400')
    expect(text).not.toContain("[DONE]")
    expect(text).not.toContain("boom")
  })

  test("hedges with the next key when the first only emits reasoning", async () => {
    const setupValue = setup(2, { hedgeDelayMs: 1_000 })
    const slow = openSse(['data: {"choices":[{"delta":{"reasoning_content":"slow-thinking"}}]}\n\n'], true)
    const seen: string[] = []
    const proxy = createProxy(
      deps(setupValue, async (input) => {
        seen.push(upstreamKey(input as Request))
        if (upstreamKey(input as Request) === "oc_sk_0") return slow.response
        return sse(['data: {"choices":[{"delta":{"content":"fast-visible"}}]}\n\n'])
      }),
    )
    const response = await proxy(request(setupValue.store), target())
    const text = await response.text()
    expect(text).toContain("fast-visible")
    expect(text).not.toContain("slow-thinking")
    expect(seen).toEqual(["oc_sk_0", "oc_sk_1"])
    slow.close()
  }, 10_000)

  test("does not launch a hedge after the first key commits", async () => {
    const setupValue = setup(2, { hedgeDelayMs: 1_000 })
    let calls = 0
    const proxy = createProxy(
      deps(setupValue, async () => {
        calls++
        return sse(['data: {"choices":[{"delta":{"content":"first"}}]}\n\n'])
      }),
    )
    const response = await proxy(request(setupValue.store), target())
    expect(await response.text()).toContain("first")
    await Bun.sleep(1_500)
    expect(calls).toBe(1)
  }, 10_000)

  test("a key that loses the race is not cooled down", async () => {
    // Committing one candidate aborts the rest. That abort used to be read as a network fault,
    // which cooled healthy keys down and drained the pool every time a slower sibling lost.
    const setupValue = setup(2, { hedgeDelayMs: 50 })
    const proxy = createProxy(
      deps(setupValue, async (input) => {
        const header = (input as Request).headers.get("authorization") ?? ""
        if (header.endsWith("oc_sk_0")) {
          await Bun.sleep(400)
          return sse(['data: {"choices":[{"delta":{"content":"slow"}}]}\n\n'])
        }
        return sse(['data: {"choices":[{"delta":{"content":"fast"}}]}\n\n'])
      }),
    )
    const response = await proxy(request(setupValue.store), target())
    expect(response.status).toBe(200)
    await response.text()
    const cooled = setupValue.pool
      .list()
      .filter((state) => state.cooldownUntil !== undefined && state.cooldownUntil > Date.now())
    expect(cooled.map((state) => state.label)).toEqual([])
    expect(setupValue.pool.candidates("m").length).toBe(2)
  }, 20_000)
})
