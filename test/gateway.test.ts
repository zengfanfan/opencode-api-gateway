import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Gateway } from "../src/gateway"
import { parseOptions } from "../src/config"
import { Pool } from "../src/pool"
import { Store } from "../src/store"
import { defaultTiers } from "../src/tiers"
import { UsagePoller } from "../src/usage"
import type { AdminContext } from "../src/admin"
import type { GatewayInfo, ProviderStatus } from "../src/status"
import type { ProxyTarget } from "../src/routing"

const directories: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

function tempStore(options: { failMarker?: boolean } = {}): { store: Store; directory: string } {
  const directory = mkdtempSync(join(tmpdir(), "gateway-http-"))
  directories.push(directory)
  const store = new Store({
    dataFile: join(directory, "api-gateway.json"),
    hooks: options.failMarker
      ? {
          beforeMarkerWrite: () => {
            throw new Error("marker denied")
          },
        }
      : undefined,
  })
  store.open()
  return { store, directory }
}

function ctx(store: Store, canRetry = false): AdminContext {
  const config = parseOptions({}, process.cwd())
  const pool = new Pool(config)
  pool.sync(store.keysFor("opencode"))
  const commandcodePool = new Pool(config)
  commandcodePool.sync(store.keysFor("commandcode"))
  const poller = new UsagePoller({
    store,
    pool,
    config,
    fetcher: async () =>
      new Response(
        JSON.stringify({
          usage: {
            rolling: { status: "ok", percent: 12, resetsAt: new Date(Date.now() + 60_000).toISOString() },
            weekly: { status: "ok", percent: 5, resetsAt: new Date(Date.now() + 60_000).toISOString() },
            monthly: { status: "ok", percent: 1, resetsAt: new Date(Date.now() + 60_000).toISOString() },
          },
        }),
        { status: 200 },
      ),
  })
  const pollers = {
    opencode: poller,
    commandcode: new UsagePoller({ store, pool: commandcodePool, config, upstream: "commandcode", fetcher: async () => new Response("{}", { status: 404 }) }),
  }
  poller.stop()
  pollers.commandcode.stop()
  let recovered = 0
  let gateway: Gateway | undefined
  const context: AdminContext = {
    store,
    pools: { opencode: pool, commandcode: commandcodePool },
    pollers,
    catalog: {
      refresh: async () => undefined,
      status: () => ({ models: 0, fetchedAt: 0, error: null, stale: true }),
    },
    config,
    port: () => gateway?.port ?? 0,
    gatewayInfo: (): GatewayInfo => ({ port: gateway?.port ?? 0, owner: true, reused: false, watchdog: false }),
    providerStatus: (): ProviderStatus => ({
      sourceFound: true,
      registered: store.available,
      error: null,
      skippedModels: [],
      catalog: { models: 0, fetchedAt: 0, error: null, stale: true },
      models: { opencode: [], commandcode: [] },
    }),
    initializing: () => false,
    canRetryStore: () => canRetry,
    afterStoreRecovered: () => {
      recovered++
    },
    onKeysChanged: () => {},
    probePlan: () => {},
  }
  return Object.assign(context, {
    attach(value: Gateway) {
      gateway = value
    },
    recovered: () => recovered,
  })
}

async function start(
  store: Store,
  canRetry = false,
  proxy: (request: Request, target: ProxyTarget) => Promise<Response> = async (request) =>
    new Response(`proxied ${request.method}`, { status: 200 }),
): Promise<{ gateway: Gateway; context: AdminContext & { recovered: () => number } }> {
  const context = ctx(store, canRetry)
  const gateway = new Gateway({ port: 0, admin: context, proxy })
  ;(context as unknown as { attach: (g: Gateway) => void }).attach(gateway)
  cleanups.push(() => gateway.stop(true))
  cleanups.push(() => store.dispose())
  return { gateway, context: context as never }
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function base(gateway: Gateway): string {
  return `http://127.0.0.1:${gateway.port}`
}

describe("gateway routes", () => {
  test("serves health, config, usage, and the page", async () => {
    const { store } = tempStore()
    const { gateway } = await start(store)
    store.addKey({ label: "OpenCode #1", key: "oc_sk_sentinel_123456" })
    const health = await fetch(`${base(gateway)}/health`).then((response) => response.json() as Promise<any>)
    expect(health.ok).toBe(true)
    expect(health.port).toBe(gateway.port)
    expect(health.dataFileHash).toHaveLength(16)
    expect(health.clientKeyHash).toHaveLength(16)

    const config = await fetch(`${base(gateway)}/admin/config`).then((response) => response.json() as Promise<any>)
    expect(config.clientKey).toStartWith("sk-gateway-")
    expect(config.baseURLs.openai).toBe(`http://127.0.0.1:${gateway.port}/v1`)
    expect(config.baseURLs.anthropic).toBe(`http://127.0.0.1:${gateway.port}/anthropic/v1`)
    expect(config.baseURLs.gemini).toBe(`http://127.0.0.1:${gateway.port}/google/v1beta`)
    expect(config.gateway.owner).toBe(true)
    // The page reads tiers cheapest to most capable and strengths weakest to strongest.
    expect(config.tierMeta.tiers.map((tier: any) => tier.id)).toEqual(["haiku", "sonnet", "opus"])
    expect(config.tierMeta.strengths.map((item: any) => item.id)).toEqual(["low", "medium", "high"])

    const usage = await fetch(`${base(gateway)}/usage`).then((response) => response.json() as Promise<any>)
    expect(usage.keys[0].masked).toBe("oc_s\u2022\u2022\u2022\u20223456")
    expect(usage.keys[0].upstream).toBe("opencode")
    // No usage poll ran in this test, so every window is unknown rather than zero.
    expect(usage.combined.rolling).toBeNull()
    expect(usage.combined.weekly).toBeNull()
    expect(usage.combined.monthly).toBeNull()
    expect(JSON.stringify(usage)).not.toContain("oc_sk_sentinel_123456")

    const page = await fetch(`${base(gateway)}/`)
    expect(page.status).toBe(200)
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'")
    expect(await page.text()).toContain("OpenCode API Gateway")
  })

  test("the event stream sends usage and then only what changes", async () => {
    const { store } = tempStore()
    const { gateway, context } = await start(store)
    const key = store.addKey({ label: "one", key: "oc_sk_one" })
    const response = await fetch(`${base(gateway)}/events`)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    /** One `data:` payload; the stream is quiet when nothing changed, so a read waits for real news. */
    const next = async (): Promise<any> => {
      while (true) {
        const end = buffer.indexOf("\n\n")
        if (end >= 0) {
          const raw = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          if (raw.startsWith(":")) continue
          return JSON.parse(raw.replace(/^data: /, ""))
        }
        const { value, done } = await reader.read()
        if (done) throw new Error("stream closed")
        buffer += decoder.decode(value, { stream: true })
      }
    }
    try {
      const first = await next()
      expect(first.keys[0].masked).toContain("\u2022")
      expect(JSON.stringify(first)).not.toContain("oc_sk_one")
      expect(first.combined.rolling).toBeNull()
      const now = Date.now()
      context.pools.opencode.sync(store.keysFor("opencode"))
      context.pools.opencode.setUsage(key.id, {
        rolling: { percent: 42, limited: false, resetsAt: now + 60_000 },
        weekly: { percent: 0, limited: false, resetsAt: 0 },
        monthly: { percent: 0, limited: false, resetsAt: 0 },
      })
      const second = await next()
      expect(second.keys[0].usage.rolling.percent).toBe(42)
      expect(second.combined.rolling.percent).toBe(42)
    } finally {
      await reader.cancel()
    }
  }, 15_000)

  test("a reload swaps the handlers without dropping the listening port", async () => {
    const { store } = tempStore()
    const { gateway } = await start(store)
    const port = gateway.port
    // The same check the reload path performs: new handlers on the bound socket.
    const context = ctx(store)
    const replacement: AdminContext = {
      ...context,
      providerStatus: () => ({
        sourceFound: true,
        registered: true,
        error: null,
        skippedModels: [],
        catalog: { models: 7, fetchedAt: 0, error: null, stale: false },
        models: { opencode: [], commandcode: [] },
      }),
    }
    gateway.update(replacement, async () => new Response("reloaded", { status: 200 }))

    expect(gateway.port).toBe(port)
    const health = await fetch(`${base(gateway)}/health`).then((response) => response.json() as Promise<any>)
    expect(health.provider.registered).toBe(true)
    const config = await fetch(`${base(gateway)}/admin/config`).then((response) => response.json() as Promise<any>)
    // The replacement context reports seven models; the old one reported zero.
    expect(config.provider.catalog.models).toBe(7)
    const proxied = await fetch(`${base(gateway)}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${store.clientKey}` },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [] }),
    })
    expect(await proxied.text()).toBe("reloaded")
  })

  test("combined quota reports the nearest reset for each window", async () => {
    const { store } = tempStore()
    const { gateway, context } = await start(store)
    const first = store.addKey({ label: "one", key: "oc_sk_one" })
    const second = store.addKey({ label: "two", key: "oc_sk_two" })
    const pool = context.pools.opencode
    pool.sync(store.keysFor("opencode"))
    const now = Date.now()
    const meter = (percent: number, resetsAt: number) => ({ percent, limited: false, resetsAt })
    pool.setUsage(first.id, {
      rolling: meter(10, now + 60_000),
      weekly: meter(10, now + 300_000),
      monthly: meter(10, now + 900_000),
    })
    pool.setUsage(second.id, {
      rolling: meter(20, now + 120_000),
      weekly: meter(20, now + 60_000),
      monthly: meter(20, now + 600_000),
    })
    const usage = await fetch(`${base(gateway)}/usage`).then((response) => response.json() as Promise<any>)
    // Each window shows when the first key in it frees quota, not an arbitrary key's reset.
    expect(usage.combined.rolling).toEqual({ percent: 15, remaining: 85, resetsAt: now + 60_000 })
    expect(usage.combined.weekly).toEqual({ percent: 15, remaining: 85, resetsAt: now + 60_000 })
    expect(usage.combined.monthly).toEqual({ percent: 15, remaining: 85, resetsAt: now + 600_000 })
  })

  test("adds, reorders, and deletes keys", async () => {
    const { store } = tempStore()
    const { gateway } = await start(store)
    const add = (label: string, key: string) =>
      fetch(`${base(gateway)}/admin/keys`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label, key }),
      })
    const first = await add("one", "oc_sk_one")
    expect(first.status).toBe(201)
    const firstBody = (await first.json()) as any
    const second = await add("two", "oc_sk_two")
    const secondBody = (await second.json()) as any
    const duplicate = await add("dup", "oc_sk_one")
    expect(duplicate.status).toBe(409)

    const order = await fetch(`${base(gateway)}/admin/keys/order`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [secondBody.key.id, firstBody.key.id] }),
    })
    expect(order.status).toBe(200)
    expect(store.snapshot().keys.map((item) => item.id)).toEqual([secondBody.key.id, firstBody.key.id])

    // The page shows both pools in one list, so a CommandCode key has to be movable past a OpenCode
    // key. Before this the handler defaulted a missing `upstream` to "opencode" and the move was lost.
    const commandcodeKey = store.addKey({ upstream: "commandcode", label: "commandcode one", key: "cmd_sk_one" })
    const mixed = await fetch(`${base(gateway)}/admin/keys/order`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [commandcodeKey.id, secondBody.key.id, firstBody.key.id] }),
    })
    expect(mixed.status).toBe(200)
    expect(store.snapshot().keys.map((item) => item.id)).toEqual([commandcodeKey.id, secondBody.key.id, firstBody.key.id])
    // Removed again so the rest of this test still sees only its own OpenCode keys.
    store.removeKey(commandcodeKey.id)

    const remove = await fetch(`${base(gateway)}/admin/keys/${firstBody.key.id}`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    expect(remove.status).toBe(200)
    expect(store.keys.map((item) => item.label)).toEqual(["two"])
  })

  test("edits a key in place, and refuses to move it to the other platform", async () => {
    const { store } = tempStore()
    const { gateway } = await start(store)
    const added = (await (
      await fetch(`${base(gateway)}/admin/keys`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "one", key: "oc_sk_one" }),
      })
    ).json()) as any
    const id = added.key.id
    const patch = (body: unknown) =>
      fetch(`${base(gateway)}/admin/keys/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })

    const renamed = await patch({ label: "renamed" })
    expect(renamed.status).toBe(200)
    expect(((await renamed.json()) as any).key.label).toBe("renamed")
    expect(store.keys[0]!.label).toBe("renamed")

    // An empty secret keeps the current one; the page never shows it.
    expect((await patch({ label: "renamed", key: "" })).status).toBe(200)
    expect(store.keys[0]!.key).toBe("oc_sk_one")

    const rotated = await patch({ key: "oc_sk_two" })
    expect(rotated.status).toBe(200)
    expect(store.keys[0]!.key).toBe("oc_sk_two")

    // A secret another key already has is a conflict, not a silent duplicate.
    store.addKey({ label: "other", key: "oc_sk_three" })
    expect((await patch({ key: "oc_sk_three" })).status).toBe(409)

    // Moving a key between platforms is add-and-delete, so it is rejected rather than ignored.
    expect((await patch({ upstream: "commandcode" })).status).toBe(400)
    expect(store.keys[0]!.upstream).toBe("opencode")

    expect((await patch({ label: "  " })).status).toBe(400)
    expect((await fetch(`${base(gateway)}/admin/keys/key_missing`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "x" }),
    })).status).toBe(404)
  })

  test("keeps OpenCode and CommandCode keys in separate pools", async () => {
    const { store } = tempStore()
    const { gateway, context } = await start(store)
    const add = (body: unknown) =>
      fetch(`${base(gateway)}/admin/keys`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    expect((await add({ label: "opencode", key: "oc_sk_go" })).status).toBe(201)
    expect((await add({ label: "commandcode", key: "cmd_cc", upstream: "commandcode" })).status).toBe(201)

    const usage = (await fetch(`${base(gateway)}/usage`).then((response) => response.json())) as any
    expect(usage.keys.map((item: any) => [item.label, item.upstream])).toEqual([
      ["opencode", "opencode"],
      ["commandcode", "commandcode"],
    ])
    // CommandCode never answered here, so one key has no usage data.
    expect(usage.combined.rolling).toBeNull()
    expect(usage.combined.unknown).toBe(2)

    const admin = context as unknown as { pools: { opencode: Pool; commandcode: Pool } }
    expect(admin.pools.opencode.list().map((item) => item.key)).toEqual(["oc_sk_go"])
    expect(admin.pools.commandcode.list().map((item) => item.key)).toEqual(["cmd_cc"])

    const health = (await fetch(`${base(gateway)}/health`).then((response) => response.json())) as any
    expect(health.keys).toBe(2)
    // Status only: the per-key breakdown moved out of /health, which is now small enough to poll.
    expect(health.upstreams).toBeUndefined()
    expect(health.provider.models).toBeUndefined()
    expect(health.provider.catalog).toBeUndefined()
    expect(JSON.stringify(health).length).toBeLessThanOrEqual(1024)
  })

  test("a partial tier save keeps the field it did not send", async () => {
    const { store } = tempStore()
    const { gateway } = await start(store)
    const save = (body: unknown) =>
      fetch(`${base(gateway)}/admin/tiers`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    const before = store.tiers.opus.low
    expect(before).toEqual({
      opencode: { id: "deepseek-v4.1-flash", effort: "low" },
      commandcode: { id: "deepseek/deepseek-v4.1-flash", effort: "low" },
    })

    // Only `opencode`: the CommandCode mapping must survive, or one edit silently erases the fallback.
    const partial = (await (
      await save({ tier: "opus", strength: "low", opencode: { id: "claude-haiku-5-5", effort: "high" } })
    ).json()) as any
    expect(partial.tiers.opus.low).toEqual({
      opencode: { id: "claude-haiku-5-5", effort: "high" },
      commandcode: { id: "deepseek/deepseek-v4.1-flash", effort: "low" },
    })

    // An explicit null still clears it.
    const cleared = (await (
      await save({ tier: "opus", strength: "low", opencode: { id: "claude-haiku-5-5", effort: "high" }, commandcode: null })
    ).json()) as any
    expect(cleared.tiers.opus.low).toEqual({ opencode: { id: "claude-haiku-5-5", effort: "high" }, commandcode: { id: null, effort: null } })
  })

  test("a model saved without an effort keeps the cell's previous effort", async () => {
    const { store } = tempStore()
    const { gateway } = await start(store)
    const save = (body: unknown) =>
      fetch(`${base(gateway)}/admin/tiers`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    // Choosing a different model through a script that only sends the id must not lose the effort.
    const result = (await (await save({ tier: "opus", strength: "high", opencode: "claude-haiku-5-5" })).json()) as any
    expect(result.tiers.opus.high.opencode).toEqual({ id: "claude-haiku-5-5", effort: "max" })
  })

  test("renames a tier's label and rejects a label that would collide", async () => {
    const { store } = tempStore()
    const { gateway } = await start(store)
    const rename = (body: unknown) =>
      fetch(`${base(gateway)}/admin/tier-labels`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })

    const ok = (await (await rename({ tier: "sonnet", label: "Mid" })).json()) as any
    expect(ok.tierLabels.sonnet).toBe("Mid")
    expect(store.tierLabels.sonnet).toBe("Mid")
    // The stored mapping must not have moved: a label is display only.
    expect(store.tiers.sonnet).toEqual(defaultTiers().sonnet)

    // A label is display only, so any language is fine; only an empty or duplicate one is refused.
    expect((await rename({ tier: "sonnet", label: "  " })).status).toBe(400)
    expect((await rename({ tier: "opus", label: "Mid" })).status).toBe(400)
    expect((await rename({ tier: "opus", label: "便宜档" })).status).toBe(200)
    expect((await rename({ tier: "nope", label: "Fine" })).status).toBe(400)
    expect(store.tierLabels.opus).toBe("便宜档")

    // Putting the default back is always allowed.
    const back = (await (await rename({ tier: "sonnet", label: "Sonnet" })).json()) as any
    expect(back.tierLabels.sonnet).toBe("Sonnet")
  })

  test("rejects non-json admin writes and bad paths", async () => {
    const { store } = tempStore()
    const { gateway } = await start(store)
    const form = await fetch(`${base(gateway)}/admin/keys`, { method: "POST", body: "label=x" })
    expect(form.status).toBe(415)
    const bad = await fetch(`${base(gateway)}/%252e%252e/secret`)
    expect(bad.status).toBe(400)
  })

  test("serves a degraded health response when the store is unavailable", async () => {
    const { store } = tempStore({ failMarker: true })
    const { gateway } = await start(store, true)
    const health = await fetch(`${base(gateway)}/health`).then((response) => response.json() as Promise<any>)
    expect(health.ok).toBe(false)
    expect(health.clientKeyHash).toBeNull()
    expect(health.store.retryable).toBe(true)
    const usage = await fetch(`${base(gateway)}/usage`)
    expect(usage.status).toBe(503)
  })

  test("returns 409 for retry when the lifecycle gate rejects it", async () => {
    const { store } = tempStore({ failMarker: true })
    const { gateway } = await start(store, false)
    const response = await fetch(`${base(gateway)}/admin/store/retry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    expect(response.status).toBe(409)
  })

  test("routes short protocol paths to the proxy with the rewritten target", async () => {
    const { store } = tempStore()
    store.addKey({ label: "OpenCode #1", key: "oc_sk_proxy" })
    const seen: Array<{ path: string; search: string }> = []
    const { gateway } = await start(store, false, async (_request, target) => {
      seen.push(target)
      return Response.json({ path: target.path, search: target.search })
    })
    const response = await fetch(`${base(gateway)}/v1/chat/completions?key=local&x=1`, {
      method: "POST",
      headers: { authorization: `Bearer ${store.clientKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [] }),
    })
    expect(response.status).toBe(200)
    expect(seen).toEqual([
      {
        path: "/v1/chat/completions",
        search: "?key=local&x=1",
      },
    ])
  })

  test("keeps a proxied response alive beyond Bun's default idle timeout", async () => {
    const { store } = tempStore()
    store.addKey({ label: "OpenCode #1", key: "oc_sk_slow" })
    const { gateway } = await start(store, false, async () => {
      const encoder = new TextEncoder()
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode("a"))
            setTimeout(() => {
              controller.enqueue(encoder.encode("b"))
              controller.close()
            }, 11_000)
          },
        }),
        { status: 200, headers: { "content-type": "text/plain" } },
      )
    })
    const response = await fetch(`${base(gateway)}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${store.clientKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [] }),
    })
    expect(await response.text()).toBe("ab")
  }, 20_000)
})
