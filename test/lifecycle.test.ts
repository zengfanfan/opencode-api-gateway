import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Context } from "@opencode/plugin/promise/plugin"
import type { ProviderEditor } from "@opencode/plugin/promise/provider"
import { Store } from "../src/store"
import { OPENCODE_PROVIDER_ID } from "../src/provider"
import {
  lifecycleSnapshotForTests,
  resetLifecycleForTests,
  setLifecycleGraceForTests,
  setupPlugin,
} from "../src/lifecycle"
import { currentGeneration, setGenerationForTests } from "../src/lifecycle-state"

const directories: string[] = []
const extraServers: Bun.Server<unknown>[] = []

function dataFile(): string {
  const directory = mkdtempSync(join(tmpdir(), "gateway-lifecycle-"))
  directories.push(directory)
  return join(directory, "api-gateway.json")
}

function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = server.port!
  server.stop(true)
  return port
}

function model() {
  return {
    id: "m1",
    modelID: "m1",
    providerID: OPENCODE_PROVIDER_ID,
    name: "m1",
    type: "chat",
    settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [],
    time: { released: 1 },
    cost: [{ input: 1, output: 1, cache: { read: 0, write: 0 } }],
    status: "active",
    enabled: true,
    limit: { context: 1000, output: 1000 },
  }
}

function fakeContext(directory = ""): {
  ctx: Context
  providers: Map<string, { info: any; models: Map<string, any> }>
  hooks: Array<(event: any) => void>
  stats: { reloads: number }
} {
  const providers = new Map<string, { info: any; models: Map<string, any> }>()
  providers.set(OPENCODE_PROVIDER_ID, {
    info: {
      id: OPENCODE_PROVIDER_ID,
      name: "OpenCode",
      activation: "enabled",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "https://opencode.ai/inference/go/openai/v1", apiKey: "source" },
    },
    models: new Map([["m1", model()]]),
  })
  const transforms: Array<(editor: ProviderEditor) => void> = []
  const hooks: Array<(event: any) => void> = []
  const stats = { reloads: 0 }
  const editor: ProviderEditor = {
    list: () => [...providers.values()].map((item) => ({ provider: item.info, models: item.models })),
    get: (id) => {
      const item = providers.get(id)
      return item ? { provider: item.info, models: item.models } : undefined
    },
    add: (input) => {
      providers.set(input.info.id, { info: input.info, models: new Map(input.models.map((item) => [item.id, item])) })
    },
    update: (id, update) => {
      const item = providers.get(id)
      if (item) update(item.info)
    },
    remove: (id) => {
      providers.delete(id)
    },
    models: {
      set: (id, models) => {
        const item = providers.get(id)
        if (item) item.models = new Map(models.map((value) => [value.id, value]))
      },
      update: () => undefined,
      remove: () => undefined,
    },
  }
  const ctx = {
    location: { directory },
    options: {},
    provider: {
      transform: async (callback: (value: ProviderEditor) => void) => {
        transforms.push(callback)
        callback(editor)
        return {
          dispose: async () => {
            const index = transforms.indexOf(callback)
            if (index >= 0) transforms.splice(index, 1)
          },
        }
      },
      reload: async () => {
        stats.reloads++
        for (const callback of [...transforms]) callback(editor)
      },
    },
    session: {
      hook: async (_name: string, callback: (event: any) => void) => {
        hooks.push(callback)
        return {
          dispose: async () => {
            const index = hooks.indexOf(callback)
            if (index >= 0) hooks.splice(index, 1)
          },
        }
      },
    },
  } as unknown as Context
  return { ctx, providers, hooks, stats }
}

async function status(port: number): Promise<number | undefined> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/health`)).status
  } catch {
    return undefined
  }
}

afterEach(async () => {
  for (const server of extraServers.splice(0)) await server.stop(true)
  await resetLifecycleForTests()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("plugin lifecycle", () => {
  test("starts the gateway, registers the provider and hook, and stops after grace", async () => {
    setLifecycleGraceForTests(60)
    const file = dataFile()
    const port = freePort()
    const fake = fakeContext()
    const cleanup = await setupPlugin(fake.ctx, { port, dataFile: file })
    await Bun.sleep(100)
    expect(await status(port)).toBe(200)
    const snapshot = lifecycleSnapshotForTests()
    expect(snapshot.servers).toHaveLength(1)
    expect(snapshot.servers[0]!.owner).toBe(true)
    expect(snapshot.registrations).toBe(1)
    expect(fake.providers.has("opencode-api-gateway")).toBe(true)
    expect(fake.hooks).toHaveLength(1)

    cleanup()
    await Bun.sleep(20)
    expect(await status(port)).toBe(200)
    await Bun.sleep(120)
    expect(await status(port)).toBeUndefined()
    expect(lifecycleSnapshotForTests().servers).toHaveLength(0)
    expect(lifecycleSnapshotForTests().stores).toHaveLength(0)
  })

  test("reuses the same port and dataFile and tracks refs", async () => {
    setLifecycleGraceForTests(60)
    const file = dataFile()
    const port = freePort()
    const fake = fakeContext()
    const first = await setupPlugin(fake.ctx, { port, dataFile: file })
    const second = await setupPlugin(fake.ctx, { port, dataFile: file })
    await Bun.sleep(100)
    expect(lifecycleSnapshotForTests().servers[0]!.refs).toBe(2)
    expect(lifecycleSnapshotForTests().registrations).toBe(2)
    first()
    await Bun.sleep(20)
    expect(await status(port)).toBe(200)
    second()
    await Bun.sleep(120)
    expect(await status(port)).toBeUndefined()
  })

  test("a hot-reloaded plugin context replaces stale registrations", async () => {
    setLifecycleGraceForTests(60)
    const file = dataFile()
    const port = freePort()
    const first = fakeContext()
    const cleanup1 = await setupPlugin(first.ctx, { port, dataFile: file })
    await Bun.sleep(100)
    expect(first.providers.has("opencode-api-gateway")).toBe(true)
    expect(first.hooks).toHaveLength(1)

    const second = fakeContext()
    const cleanup2 = await setupPlugin(second.ctx, { port, dataFile: file })
    await Bun.sleep(100)
    expect(lifecycleSnapshotForTests().registrations).toBe(1)
    expect(second.providers.has("opencode-api-gateway")).toBe(true)
    expect(second.hooks).toHaveLength(1)
    expect(await status(port)).toBe(200)

    cleanup1()
    await Bun.sleep(20)
    expect(await status(port)).toBe(200)
    expect(second.providers.has("opencode-api-gateway")).toBe(true)

    cleanup2()
    await Bun.sleep(120)
    expect(await status(port)).toBeUndefined()
  })

  test("a reload replaces the server from the new module", async () => {
    setLifecycleGraceForTests(60)
    const file = dataFile()
    const port = freePort()
    const firstGeneration = currentGeneration()
    const first = fakeContext()
    const cleanup1 = await setupPlugin(first.ctx, { port, dataFile: file })
    await Bun.sleep(100)
    expect(lifecycleSnapshotForTests().servers[0]!.generation).toBe(firstGeneration)
    expect(await status(port)).toBe(200)

    // OpenCode re-evaluates the module on an edit, so the reloaded code carries a new generation.
    setGenerationForTests(`${firstGeneration}-reloaded`)
    const second = fakeContext()
    const cleanup2 = await setupPlugin(second.ctx, { port, dataFile: file })
    await Bun.sleep(200)

    // The port moved to the new generation instead of answering from the old module.
    const servers = lifecycleSnapshotForTests().servers
    expect(servers).toHaveLength(1)
    expect(servers[0]!.generation).toBe(`${firstGeneration}-reloaded`)
    expect(servers[0]!.owner).toBe(true)
    expect(await status(port)).toBe(200)
    expect(second.providers.has("opencode-api-gateway")).toBe(true)

    cleanup1()
    cleanup2()
    await Bun.sleep(120)
  })

  test("a key change reloads every registered location", async () => {
    setLifecycleGraceForTests(60)
    const file = dataFile()
    const port = freePort()
    const first = fakeContext("D:/location-a")
    const second = fakeContext("D:/location-b")
    const cleanup1 = await setupPlugin(first.ctx, { port, dataFile: file })
    const cleanup2 = await setupPlugin(second.ctx, { port, dataFile: file })
    await Bun.sleep(300)
    expect(lifecycleSnapshotForTests().registrations).toBe(2)
    first.stats.reloads = 0
    second.stats.reloads = 0
    const added = await fetch(`http://127.0.0.1:${port}/admin/keys`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ upstream: "commandcode", label: "CommandCode", key: "cmd_sk_test" }),
    })
    expect(added.status).toBe(201)
    await Bun.sleep(200)
    expect(first.stats.reloads).toBeGreaterThan(0)
    expect(second.stats.reloads).toBeGreaterThan(0)
    cleanup1()
    cleanup2()
  })

  test("a hand-edited data file refreshes the keyed catalog", async () => {
    setLifecycleGraceForTests(60)
    const file = dataFile()
    const port = freePort()
    const fake = fakeContext()
    const realFetch = globalThis.fetch
    let catalogFetches = 0
    // Only the OpenCode model list needs a key; count that URL and leave every other request alone.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes("/inference/go/openai/v1/models")) {
        catalogFetches++
        return Response.json({ data: [{ id: "m1", name: "m1", api: { "chat-completions": {} } }] })
      }
      return realFetch(input, init)
    }) as typeof fetch
    try {
      const cleanup = await setupPlugin(fake.ctx, { port, dataFile: file })
      await Bun.sleep(100)
      // With no key the catalog has nothing to ask with, so it never calls the models route.
      expect(catalogFetches).toBe(0)

      // Simulate an editor writing the first key into the file, bypassing the admin API.
      const data = JSON.parse(readFileSync(file, "utf8"))
      data.keys.push({ id: "key_hand", label: "Hand", key: "oc_sk_hand", upstream: "opencode", createdAt: Date.now() })
      writeFileSync(file, JSON.stringify(data))

      // The page polls /usage every 5 seconds; that snapshot must apply the edit and refresh the list.
      const usage = (await (await fetch(`http://127.0.0.1:${port}/usage`)).json()) as any
      expect(usage.keys).toHaveLength(1)
      expect(catalogFetches).toBeGreaterThan(0)
      cleanup()
    } finally {
      globalThis.fetch = realFetch
    }
  }, 20_000)

  test("rejects a different dataFile on the same port", async () => {
    const port = freePort()
    const fake = fakeContext()
    await setupPlugin(fake.ctx, { port, dataFile: dataFile() })
    await expect(setupPlugin(fake.ctx, { port, dataFile: dataFile() })).rejects.toThrow()
  })

  test("reuses a compatible gateway owned by another process", async () => {
    setLifecycleGraceForTests(60)
    const file = dataFile()
    const preopen = new Store({ dataFile: file })
    preopen.open()
    const clientKeyHash = preopen.clientKeyHash
    const dataFileHash = preopen.key
    await preopen.dispose()

    const fakeServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        Response.json({
          ok: true,
          service: "opencode-api-gateway",
          clientKeyHash,
          dataFileHash,
          initializing: false,
        }),
    })
    extraServers.push(fakeServer)
    const port = fakeServer.port!
    const fake = fakeContext()
    const cleanup = await setupPlugin(fake.ctx, { port, dataFile: file })
    await Bun.sleep(100)
    const snapshot = lifecycleSnapshotForTests()
    expect(snapshot.servers[0]!.owner).toBe(false)
    expect(snapshot.servers[0]!.reused).toBe(true)
    expect(snapshot.activePort).toBe(port)
    expect(snapshot.pollers).toBe(0)
    expect(fake.providers.has("opencode-api-gateway")).toBe(true)
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200)
    cleanup()
    await Bun.sleep(120)
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200)
  })

  test("keeps a second port alive when one port stops", async () => {
    setLifecycleGraceForTests(60)
    const file = dataFile()
    const portA = freePort()
    const portB = freePort()
    const fake = fakeContext()
    const cleanupA = await setupPlugin(fake.ctx, { port: portA, dataFile: file })
    const cleanupB = await setupPlugin(fake.ctx, { port: portB, dataFile: file })
    await Bun.sleep(100)
    const snapshot = lifecycleSnapshotForTests()
    expect(snapshot.servers).toHaveLength(2)
    expect(snapshot.stores).toHaveLength(1)
    expect(snapshot.pollers).toBe(1)
    expect(snapshot.activePort).toBe(portB)

    cleanupA()
    await Bun.sleep(120)
    expect(await status(portA)).toBeUndefined()
    expect(await status(portB)).toBe(200)
    expect(lifecycleSnapshotForTests().servers).toHaveLength(1)
    expect(lifecycleSnapshotForTests().pollers).toBe(1)
    cleanupB()
    await Bun.sleep(120)
    expect(await status(portB)).toBeUndefined()
  })

  test("waits for a starting gateway before comparing hashes", async () => {
    setLifecycleGraceForTests(60)
    const file = dataFile()
    const preopen = new Store({ dataFile: file })
    preopen.open()
    const clientKeyHash = preopen.clientKeyHash
    const dataFileHash = preopen.key
    await preopen.dispose()

    let polls = 0
    const fakeServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        polls++
        if (polls < 3) {
          return Response.json({
            ok: true,
            service: "opencode-api-gateway",
            clientKeyHash: null,
            dataFileHash,
            initializing: true,
          })
        }
        return Response.json({ ok: true, service: "opencode-api-gateway", clientKeyHash, dataFileHash, initializing: false })
      },
    })
    extraServers.push(fakeServer)
    const fake = fakeContext()
    const cleanup = await setupPlugin(fake.ctx, { port: fakeServer.port!, dataFile: file })
    const snapshot = lifecycleSnapshotForTests()
    expect(polls).toBeGreaterThanOrEqual(3)
    expect(snapshot.servers[0]!.reused).toBe(true)
    expect(snapshot.servers[0]!.owner).toBe(false)
    expect(snapshot.registrations).toBe(1)
    await Bun.sleep(100)
    expect(fake.providers.has("opencode-api-gateway")).toBe(true)
    cleanup()
  })

  test("keeps serving when the store cannot open and recovers on retry", async () => {
    setLifecycleGraceForTests(60)
    const directory = mkdtempSync(join(tmpdir(), "gateway-lifecycle-lock-"))
    directories.push(directory)
    const file = join(directory, "api-gateway.json")
    const child = join(directory, "hold-lock.ts")
    writeFileSync(
      child,
      [
        'import { Database } from "bun:sqlite"',
        "const db = new Database(process.argv[2] + '.lock.db', { create: true })",
        'db.exec("PRAGMA journal_mode=DELETE")',
        'db.exec("CREATE TABLE IF NOT EXISTS mutex(id INTEGER PRIMARY KEY)")',
        'db.exec("BEGIN IMMEDIATE")',
        'console.log("held")',
        "await Bun.sleep(3000)",
        'db.exec("COMMIT")',
        "db.close()",
      ].join("\n"),
    )
    const proc = Bun.spawn([process.execPath, child, file], { stdout: "pipe", stderr: "pipe" })
    const reader = proc.stdout.getReader()
    const first = await reader.read()
    reader.releaseLock()
    expect(new TextDecoder().decode(first.value)).toContain("held")

    const port = freePort()
    const fake = fakeContext()
    const cleanup = await setupPlugin(fake.ctx, { port, dataFile: file })
    const before = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as any
    expect(before.initializing).toBe(false)
    expect(before.clientKeyHash).toBeNull()
    expect(before.store.available).toBe(false)
    expect(before.store.retryable).toBe(true)
    expect(before.provider.registered).toBe(false)
    expect(fake.providers.has("opencode-api-gateway")).toBe(false)
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200)

    expect(await proc.exited).toBe(0)
    const retry = await fetch(`http://127.0.0.1:${port}/admin/store/retry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    expect(retry.status).toBe(200)
    await Bun.sleep(60)
    const after = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as any
    expect(after.store.available).toBe(true)
    expect(after.clientKeyHash).toBeTruthy()
    expect(after.provider.registered).toBe(true)
    expect(fake.providers.has("opencode-api-gateway")).toBe(true)
    expect(lifecycleSnapshotForTests().pollers).toBe(1)
    cleanup()
  }, 20_000)
})
