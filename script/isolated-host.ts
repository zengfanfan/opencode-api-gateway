import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { Vault } from "../src/data"

const checkout = resolve(process.argv[2] ?? join(import.meta.dir, "../.."))
const cli = join(checkout, "packages/cli/src/index.ts")
const file = (path: string) => pathToFileURL(path).href
const provider = "opencode-api-gateway"
const model = provider + "/haiku"

type Call = { auth: string; path: string; payload: string }
type Fixture = {
  base: string
  clientKey: string
  requests: Call[]
  run(prompt: string): Promise<{ code: number; out: string; error: string }>
}

function freePort() {
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = listener.port!
  listener.stop(true)
  return port
}

function stream(text: string, failed: boolean, readFile?: string) {
  const chunk = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({
    id: "chatcmpl-fixture", model: "deepseek-v4.1-flash", object: "chat.completion.chunk", created: 1,
    system_fingerprint: "fixture-private", choices: [{ index: 0, delta, finish_reason }],
  }) + "\n\n"
  const first = chunk(readFile ? {
    role: "assistant", tool_calls: [{
      index: 0, type: "function", id: "call_fixture",
      function: { name: "read", arguments: JSON.stringify({ path: readFile }) },
    }],
  } : { role: "assistant", content: text }, null)
  const tail = failed ? 'data: {"error":{"message":"fixture-private","code":500}}\n\n'
    : chunk({}, readFile ? "tool_calls" : "stop") + "data: [DONE]\n\n"
  return new Response(first + tail, { headers: { "content-type": "text/event-stream" } })
}

function upstream(requests: Call[], toolFile: string) {
  return Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path.endsWith("/usage")) return Response.json({ usage: { rolling: { percent: 22 } } })
      if (path.endsWith("/models")) return Response.json({ data: [
        { id: "deepseek-v4.1-flash", api: { "chat-completions": {} } },
      ] })
      if (path.startsWith("/alpha/")) return Response.json({ credits: {}, windowLimits: { fiveHour: { used: 1, cap: 2 } } })
      const payload = await request.text()
      if (!payload.includes("E2E-") || payload.includes("Here is the first message of the conversation")) {
        return stream("Fixture title", false)
      }
      const auth = request.headers.get("authorization") ?? ""
      requests.push({ path, auth, payload })
      if (payload.includes("E2E-switch") && auth === "Bearer oc_test_first") return new Response(null, { status: 429 })
      if (payload.includes("E2E-tool") && !payload.includes("call_fixture")) return stream("", false, toolFile)
      return stream("fixture answer", payload.includes("E2E-late"))
    },
  })
}

function environment(root: string, password: string) {
  const env: Record<string, string> = {}
  for (const key of ["PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "LANG"]) {
    if (process.env[key]) env[key] = process.env[key]!
  }
  return {
    ...env, HOME: root, USERPROFILE: root, TEMP: root, TMP: root, PWD: root, OPENCODE_TEST_HOME: root,
    XDG_DATA_HOME: join(root, "data"), XDG_CONFIG_HOME: join(root, "config"),
    XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"),
    OPENCODE_CONFIG_DIR: join(root, "config/opencode"), OPENCODE_PASSWORD: password,
    OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1",
    HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost",
  }
}

export async function exercise(check: (fixture: Fixture) => Promise<void>) {
  const requests: Call[] = []
  const root = mkdtempSync(join(tmpdir(), "gateway-isolated-"))
  const mock = upstream(requests, join(root, "sample.txt"))
  const password = crypto.randomUUID()
  const options = { cwd: join(checkout, "packages/cli"), env: environment(root, password), stdout: "pipe", stderr: "pipe" } as const
  const preload = join(root, "network.ts")
  const command = [process.execPath, "--preload", preload, cli]
  let stop: (() => Promise<void>) | undefined
  try {
    assert.ok(await Bun.file(cli).exists(), "Pass the OpenCode checkout path as an argument")
    writeFileSync(join(root, "sample.txt"), "fixture-content-037")
    const port = freePort()
    const dataFile = join(root, "vault.json")
    const vault = new Vault(dataFile)
    const clientKey = vault.read().clientKey
    for (const key of ["oc_test_first", "oc_test_second", "cmd_test_third"]) {
      const upstream = key.startsWith("cmd") ? "commandcode" : "opencode"
      vault.change("POST", "/admin/keys", { label: key.slice(-4), key, upstream })
    }
    const directory = join(root, "fixture")
    mkdirSync(directory)
    writeFileSync(preload, `
      const local = globalThis.fetch
      globalThis.fetch = Object.assign((request, init) => {
        const url = new URL(request instanceof Request ? request.url : request)
        if (!["127.0.0.1","localhost"].includes(url.hostname)) return Promise.reject(new Error("Offline fixture"))
        return local(request, init)
      }, local)
    `)
    writeFileSync(join(directory, "index.ts"), `
      import { Plugin } from ${JSON.stringify(file(join(checkout, "packages/plugin/src/promise/index.ts")))}
      import { attach } from ${JSON.stringify(file(resolve(import.meta.dir, "../src/host.ts")))}
      export default Plugin.define({
        id: "opencode-api-gateway",
        setup(ctx) {
          return attach(ctx, ctx.options, (url, init) =>
            fetch("http://127.0.0.1:${mock.port}" + new URL(url).pathname, init))
        }
      })
    `)
    writeFileSync(join(root, "opencode.json"), JSON.stringify({
      plugins: [{ package: directory, options: { port, dataFile } }],
    }))
    const server = Bun.spawn([...command, "serve", "--stdio", "--port", "0"], { ...options, stdin: "pipe" })
    const diagnostics = new Response(server.stderr).text()
    stop = async () => {
      if (server.exitCode === null) server.kill()
      await server.exited
      await diagnostics
    }
    const startup = setTimeout(() => server.kill(), 30000)
    const reader = server.stdout.getReader()
    let ready = ""
    try {
      while (!ready.includes("\n")) {
        const chunk = await reader.read()
        if (chunk.done) throw new Error("CLI exited during startup: " + (await diagnostics).slice(-1200))
        ready += new TextDecoder().decode(chunk.value)
      }
    } finally {
      clearTimeout(startup)
      reader.releaseLock()
    }
    const endpoint = JSON.parse(ready.split("\n")[0]!).url
    const { OpenCode } = await import(file(join(checkout, "packages/client/src/promise/index.ts")))
    const api = OpenCode.make({ baseUrl: endpoint, headers: {
      authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64"),
    } })
    const location = { directory: root }
    await api.location.get({ location })
    const base = "http://127.0.0.1:" + port
    const deadline = Date.now() + 20000
    while (true) {
      const models = await api.model.list({ location })
      const ids = models.data.filter((m: { providerID: string }) => m.providerID === provider)
      if (ids.length === 3) break
      if (Date.now() >= deadline) throw new Error("Expected three registered gateway models")
      await Bun.sleep(100)
    }
    async function run(prompt: string) {
      const child = Bun.spawn([...command, "run", "--server", endpoint, "--title", "Gateway fixture",
        "--model", model, prompt], { ...options, stdin: "ignore" })
      const timer = setTimeout(() => child.kill(), 30000)
      try {
        const [code, out, error] = await Promise.all([
          child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ])
        return { code, out, error }
      } finally {
        clearTimeout(timer)
        if (child.exitCode === null) child.kill()
        await child.exited
      }
    }
    await check({ base, clientKey, requests, run })
  } finally {
    await stop?.()
    await mock.stop(true)
    rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
  }
}
