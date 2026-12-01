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

function setup(keys = 1) {
  const directory = mkdtempSync(join(tmpdir(), "gateway-redact-"))
  directories.push(directory)
  const store = new Store({ dataFile: join(directory, "api-gateway.json") })
  store.open()
  stores.push(store)
  for (let index = 0; index < keys; index++) store.addKey({ label: `OpenCode #${index + 1}`, key: `oc_sk_secret_${index}` })
  const config = parseOptions({ hedgeDelayMs: 50, attemptTimeoutMs: 2000, globalDeadlineMs: 4000, maxInflight: 1 })
  const opencodePool = new Pool(config)
  opencodePool.sync(store.keysFor("opencode"))
  const commandcodePool = new Pool(config)
  return { store, opencodePool, commandcodePool, config }
}

const pollers = { opencode: { scheduleRefresh: () => undefined }, commandcode: { scheduleRefresh: () => undefined } } as unknown as ProxyDeps["pollers"]

function deps(value: ReturnType<typeof setup>, fetcher: ProxyFetcher): ProxyDeps {
  return { store: value.store, pools: { opencode: value.opencodePool, commandcode: value.commandcodePool }, config: value.config, pollers, commandcodeModels: () => [], fetcher }
}

afterEach(() => {
  for (const store of stores.splice(0)) store.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("key redaction", () => {
  test("an upstream error that quotes the key is scrubbed before it reaches the caller", async () => {
    // This is the `finalFailure` message branch: every candidate retried (a stream error before any
    // visible content), so the reply is rebuilt from the last error message rather than forwarded
    // as bytes. That path bypassed redactBytes and echoed the key back verbatim.
    const value = setup(1)
    const proxy = createProxy(
      deps(value, async () =>
        new Response('data: {"error":{"message":"Incorrect API key provided: oc_sk_secret_0"}}\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      ),
    )
    const response = await proxy(
      new Request("http://127.0.0.1:9999/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${value.store.clientKey}` },
        body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: true }),
      }),
      { path: "/v1/chat/completions", search: "" },
    )
    const text = await response.text()
    // The branch really was taken, so the assertion below is about the code it claims to cover.
    expect(text).toContain("All gateway candidates failed")
    expect(text).not.toContain("oc_sk_secret_0")
    expect(text).toContain("[redacted]")
  })
})
