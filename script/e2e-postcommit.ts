// Real OpenCode 2.3.2 end-to-end checks for AC15b.
//
// Starts a real `opencode serve`, loads this plugin from the workspace, and points the gateway at
// a local fake upstream through the test-only OPENCODE_API_GATEWAY_TEST_UPSTREAM switch. The run
// drives a real session through the real provider/hook path, so it catches integration breaks that
// unit tests cannot see.
//
// Run from this package directory: bun script/e2e-postcommit.ts
import { strict as assert } from "node:assert"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Store } from "../src/store"
import { OPENCODE_PROVIDER_ID } from "../src/provider"
import { OpenCode } from "../../../client/src/promise/index.ts"

const PACKAGE = process.env.PLUGIN_PACKAGE ?? resolve(import.meta.dir, "..")
const CLI = resolve(import.meta.dir, "../../../cli/src/index.ts")
const MODEL = "opencode-api-gateway/haiku"
const PASSWORD = "gateway-e2e-password"
const PROMPT = "Reply with exactly: hello gateway"
const TITLE_FRAME = "Here is the first message of the conversation"
// Shared so each run reuses Bun's transpiler cache instead of rebuilding it in a throwaway root.
const CACHE = join(tmpdir(), "opencode-gateway-e2e-cache")

type Scenario = "success" | "failover" | "postcommit"
type MainRequest = { path: string; key: string }

function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = server.port!
  server.stop(true)
  return port
}

function chunk(model: string, delta: object, finish: string | null): Uint8Array {
  return new TextEncoder().encode(
    `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
  )
}

function text(text: string): Uint8Array {
  return chunk("deepseek-v4.1-flash", { role: "assistant", content: text }, null)
}

function finish(): Uint8Array {
  return new TextEncoder().encode(
    `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "deepseek-v4.1-flash", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
  )
}

function usage(): Response {
  const meter = { percent: 0, status: "ok", resetsAt: "2026-12-01T00:00:00Z" }
  return Response.json({ usage: { rolling: meter, weekly: meter, monthly: meter } })
}

function responsesStream(textValue: string, error: boolean): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const frame = (type: string, data: object) =>
    encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(frame("response.output_item.added", { output_index: 0, item: { type: "message", id: "msg_1", content: [] } }))
      controller.enqueue(
        frame("response.output_text.delta", { output_index: 0, item_id: "msg_1", delta: textValue }),
      )
      if (!error) {
        controller.enqueue(
          frame("response.output_item.done", {
            output_index: 0,
            item: { type: "message", id: "msg_1", content: [{ type: "output_text", text: textValue }] },
          }),
        )
        controller.enqueue(frame("response.completed", { response: { id: "resp_1", status: "completed", output: [] } }))
        controller.close()
        return
      }
      setTimeout(() => {
        controller.enqueue(encoder.encode('event: error\ndata: {"type":"error","status":500,"error":{"type":"api_error","message":"post commit boom"}}\n\n'))
        controller.close()
      }, 100)
    },
  })
}

function upstream(scenario: Scenario) {
  const requests: MainRequest[] = []
  const servers: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = await request.text()
      const path = url.pathname
      if (path.endsWith("/usage")) return usage()
      const key = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "")
      const auth = { path, key }
      servers.push(`${path} ${key}`)
      const isResponses = path.includes("/responses")
      const main = body.includes(PROMPT) && !body.includes(TITLE_FRAME)
      // Titles reuse the session model; keep them out of the main request assertions.
      if (!main) {
        return new Response(isResponses ? responsesStream("test title", false) : new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(text("test title"))
            controller.enqueue(finish())
            controller.close()
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      requests.push(auth)
      if (scenario === "failover" && key === "oc_sk_test_a") {
        return Response.json({ error: { message: "pre commit boom", type: "server_error" } }, { status: 500 })
      }
      if (scenario === "postcommit") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(text("hello before error"))
              setTimeout(() => {
                controller.enqueue(new TextEncoder().encode('data: {"error":{"code":500,"message":"post commit boom"}}\n\n'))
                controller.close()
              }, 100)
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        )
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(text("hello from fake upstream"))
            controller.enqueue(finish())
            controller.close()
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  return { server, requests, servers }
}

interface Prepared {
  root: string
  project: string
  dataFile: string
  gatewayPort: number
  upstreamPort: number
  env: Record<string, string>
}

async function prepare(scenario: Scenario, upstreamPort: number): Promise<Prepared> {
  const root = mkdtempSync(join(tmpdir(), `opencode-gateway-e2e-${scenario}-`))
  const project = join(root, "project")
  const dataFile = join(root, "data", "api-gateway.json")
  mkdirSync(project, { recursive: true })
  mkdirSync(join(root, "data"), { recursive: true })
  mkdirSync(join(root, "xdg", "config"), { recursive: true })
  mkdirSync(join(root, "xdg", "data"), { recursive: true })
  mkdirSync(join(root, "xdg", "state"), { recursive: true })
  mkdirSync(CACHE, { recursive: true })
  const store = new Store({ dataFile })
  assert.equal(store.open(), true)
  store.addKey({ label: "OpenCode #1", key: "oc_sk_test_a" })
  store.addKey({ label: "OpenCode #2", key: "oc_sk_test_b" })
  await store.dispose()
  const gatewayPort = freePort()
  writeFileSync(
    join(project, "opencode.json"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        plugins: [{ package: PACKAGE, options: { port: gatewayPort, dataFile } }],
        provider: {
          [OPENCODE_PROVIDER_ID]: {
            name: "Test OpenCode",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { apiKey: "source", baseURL: "https://opencode.ai/inference/go/openai/v1" },
          },
        },
      },
      null,
      2,
    ),
  )
  return {
    root,
    project,
    dataFile,
    gatewayPort,
    upstreamPort,
    env: {
      PWD: project,
      OPENCODE_PASSWORD: PASSWORD,
      XDG_CONFIG_HOME: join(root, "xdg", "config"),
      XDG_DATA_HOME: join(root, "xdg", "data"),
      XDG_CACHE_HOME: CACHE,
      XDG_STATE_HOME: join(root, "xdg", "state"),
      OPENCODE_API_GATEWAY_TEST: "1",
      OPENCODE_API_GATEWAY_TEST_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    },
  }
}

async function startServer(prepared: Prepared) {
  const proc = Bun.spawn([process.execPath, CLI, "serve", "--stdio", "--port", "0"], {
    cwd: resolve(import.meta.dir, "../../../cli"),
    env: { ...process.env, ...prepared.env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const reader = proc.stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let endpoint: string | undefined
  while (!endpoint) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    for (const line of buffer.split("\n")) {
      if (!line.trim()) continue
      const ready = JSON.parse(line) as { url?: unknown }
      if (typeof ready.url === "string") {
        endpoint = ready.url
        break
      }
    }
  }
  reader.releaseLock()
  assert.ok(endpoint, "opencode serve did not print its endpoint")
  return { proc, url: endpoint.replace(/\/$/, "") }
}

function client(url: string) {
  return OpenCode.make({
    baseUrl: url,
    headers: { authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}` },
  })
}

async function runCli(prepared: Prepared, url: string, timeoutMs = 20_000) {
  const proc = Bun.spawn(
    [process.execPath, CLI, "run", "--server", url, "--auto", "--model", MODEL, PROMPT],
    {
      cwd: resolve(import.meta.dir, "../../../cli"),
      env: { ...process.env, ...prepared.env },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const stdout = new Response(proc.stdout).text()
  const stderr = new Response(proc.stderr).text()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill("SIGKILL")
  }, timeoutMs)
  const code = await proc.exited
  clearTimeout(timer)
  return { code, stdout: await stdout, stderr: await stderr, timedOut }
}

function requestSignature(requests: MainRequest[]): string[] {
  return requests.map((item) => `${item.path} ${item.key}`)
}

async function main() {
  const failures: string[] = []
  const scenarios: Scenario[] = process.env.ONLY
    ? [process.env.ONLY as Scenario]
    : ["success", "failover", "postcommit"]
  for (const scenario of scenarios) {
    const fake = upstream(scenario)
    const prepared = await prepare(scenario, fake.server.port!)
    const { proc: server, url } = await startServer(prepared)
    let passed = false
    try {
      const api = client(url)
      const location = { directory: prepared.project }
      await api.location.get({ location })
      let ready = false
      for (let attempt = 0; attempt < 150; attempt++) {
        const models = await api.model.list({ location })
        ready = models.data.some((model) => `${model.providerID}/${model.id}` === MODEL)
        if (ready) break
        await Bun.sleep(100)
      }
      assert.ok(ready, "gateway model not registered in the real provider registry")
      const health = (await (await fetch(`http://127.0.0.1:${prepared.gatewayPort}/health`)).json()) as any
      assert.equal(health.provider.registered, true)
      assert.equal(health.store.available, true)
      assert.ok(health.clientKeyHash)

      const run = await runCli(prepared, url)
      // A late retry would land within this window; the gateway must not retry after visible content.
      await Bun.sleep(1_500)
      const mainRequests = requestSignature(fake.requests)
      const mainCount = mainRequests.length
      assert.equal(run.timedOut, false, `opencode run did not exit for ${scenario}`)
      if (scenario === "success") {
        assert.equal(run.code, 0, run.stderr)
        assert.match(run.stdout, /hello from fake upstream/)
        assert.equal(mainCount, 1, `expected one main request, got ${JSON.stringify(mainRequests)}`)
        assert.equal(fake.requests[0]!.key, "oc_sk_test_a")
      }
      if (scenario === "failover") {
        assert.equal(run.code, 0, run.stderr)
        assert.equal((run.stdout.match(/hello from fake upstream/g) ?? []).length, 1)
        assert.deepEqual(mainRequests, [
          "/inference/go/openai/v1/chat/completions oc_sk_test_a",
          "/inference/go/openai/v1/chat/completions oc_sk_test_b",
        ])
      }
      if (scenario === "postcommit") {
        assert.equal(run.code, 1)
        assert.match(run.stdout, /hello before error/)
        assert.match(run.stderr, /upstream error after commit/)
        assert.doesNotMatch(run.stdout, /post commit boom/)
        assert.doesNotMatch(run.stderr, /post commit boom/)
        assert.equal(mainCount, 1, `post-commit error retried: ${JSON.stringify(mainRequests)}`)
        const sessions = await api.session.list({ location, limit: 1, order: "desc" })
        assert.ok(sessions.data[0], "no session recorded")
        const messages = await api.message.list({ sessionID: sessions.data[0].id, limit: 10, order: "desc" })
        const flat = JSON.stringify(messages.data)
        assert.match(flat, /"outcome":"failed"/)
        assert.match(flat, /provider\.invalid-request/)
        assert.match(flat, /invalid_request_error/)
        assert.match(flat, /upstream error after commit/)
      }
      console.log(`PASS ${scenario}: ${mainCount} main request(s) ${JSON.stringify(mainRequests)}`)
      passed = true
    } catch (error) {
      failures.push(scenario)
      console.error(`FAIL ${scenario}:`, error)
      console.error("all upstream requests:", fake.servers)
      console.error("temp dir kept:", prepared.root)
    } finally {
      server.kill()
      await Promise.race([server.exited, Bun.sleep(2_000)])
      fake.server.stop(true)
    }
    if (passed) rmSync(prepared.root, { recursive: true, force: true })
  }
  if (failures.length) {
    console.error(`failed scenarios: ${failures.join(", ")}`)
    process.exit(1)
  }
  console.log("all post-commit e2e scenarios passed")
}

await main()
