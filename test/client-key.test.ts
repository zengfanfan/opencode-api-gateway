import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClientKeyHook } from "../src/client-key"
import { Store } from "../src/store"

const directories: string[] = []
const stores: Store[] = []

function tempStore(): Store {
  const directory = mkdtempSync(join(tmpdir(), "gateway-hook-"))
  directories.push(directory)
  const store = new Store({ dataFile: join(directory, "api-gateway.json") })
  store.open()
  stores.push(store)
  return store
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function event(url: string, headers: Record<string, string> = {}) {
  return {
    sessionID: "ses" as any,
    agent: "agent" as any,
    model: { id: "model", providerID: "opencode-api-gateway" } as any,
    kind: "primary" as const,
    request: new Request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" }),
  }
}

function deps(store: Store, port: number | undefined = 19891) {
  return {
    activePort: () => port,
    activeStoreKey: () => store.key,
    store: (key: string | undefined) => (key === store.key ? store : undefined),
  }
}

describe("client key hook", () => {
  test("injects the current client key per protocol and removes other auth", () => {
    const store = tempStore()
    const hook = createClientKeyHook(deps(store))
    const openai = event("http://127.0.0.1:19891/inference/go/openai/v1/chat/completions", {
      authorization: "Bearer placeholder",
      "x-api-key": "old",
    })
    hook(openai)
    expect(openai.request.headers.get("authorization")).toBe(`Bearer ${store.clientKey}`)
    expect(openai.request.headers.get("x-api-key")).toBeNull()

    const anthropic = event("http://127.0.0.1:19891/inference/go/anthropic/v1/messages", {
      authorization: "Bearer placeholder",
    })
    hook(anthropic)
    expect(anthropic.request.headers.get("x-api-key")).toBe(store.clientKey)
    expect(anthropic.request.headers.get("authorization")).toBeNull()

    const google = event("http://127.0.0.1:19891/inference/go/google/v1beta/models/x:streamGenerateContent")
    hook(google)
    expect(google.request.headers.get("x-goog-api-key")).toBe(store.clientKey)
  })

  test("injects Bearer for both CommandCode protocol paths", () => {
    const store = tempStore()
    const hook = createClientKeyHook(deps(store))
    const openai = event("http://127.0.0.1:19891/inference/commandcode/openai/v1/chat/completions", {
      authorization: "Bearer placeholder",
    })
    hook(openai)
    expect(openai.request.headers.get("authorization")).toBe(`Bearer ${store.clientKey}`)
    expect(openai.request.headers.get("x-goog-api-key")).toBeNull()

    const anthropic = event("http://127.0.0.1:19891/inference/commandcode/anthropic/v1/messages", {
      "x-api-key": "old",
    })
    hook(anthropic)
    expect(anthropic.request.headers.get("authorization")).toBe(`Bearer ${store.clientKey}`)
    expect(anthropic.request.headers.get("x-api-key")).toBeNull()
  })

  test("ignores other origins, unknown paths, and an unavailable store", () => {
    const store = tempStore()
    const hook = createClientKeyHook(deps(store))
    const other = event("http://127.0.0.1:1234/inference/go/openai/v1/chat/completions", { authorization: "Bearer keep" })
    hook(other)
    expect(other.request.headers.get("authorization")).toBe("Bearer keep")

    const admin = event("http://127.0.0.1:19891/admin/config", { authorization: "Bearer keep" })
    hook(admin)
    expect(admin.request.headers.get("authorization")).toBe("Bearer keep")

    store.stop()
    const failed = new Store({
      dataFile: join(mkdtempSync(join(tmpdir(), "gateway-hook-fail-")), "api-gateway.json"),
      hooks: {
        beforeMarkerWrite: () => {
          throw new Error("denied")
        },
      },
    })
    stores.push(failed)
    failed.open()
    const unavailableHook = createClientKeyHook({
      activePort: () => 19891,
      activeStoreKey: () => failed.key,
      store: () => failed,
    })
    const unavailable = event("http://127.0.0.1:19891/inference/go/openai/v1/chat/completions", { authorization: "Bearer keep" })
    unavailableHook(unavailable)
    expect(unavailable.request.headers.get("authorization")).toBe("Bearer keep")
  })

  test("follows the active port and does not inject into the old port", () => {
    const store = tempStore()
    let port: number | undefined = 19891
    const hook = createClientKeyHook({
      activePort: () => port,
      activeStoreKey: () => store.key,
      store: () => store,
    })
    const old = event("http://127.0.0.1:19891/inference/go/openai/v1/chat/completions", { authorization: "Bearer old" })
    port = 19892
    hook(old)
    expect(old.request.headers.get("authorization")).toBe("Bearer old")

    const current = event("http://127.0.0.1:19892/inference/go/openai/v1/chat/completions", { authorization: "Bearer old" })
    hook(current)
    expect(current.request.headers.get("authorization")).toBe(`Bearer ${store.clientKey}`)
  })
})
