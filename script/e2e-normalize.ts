// End-to-end checks for the normalization work, against a real `opencode serve` and this plugin
// loaded from the workspace. The unit tests call the adapters directly, so a call site that
// forgets to pass something stays invisible to them; that happened twice already.
//
// The fake upstream is local, so nothing here talks to a real provider or spends anything.
// Run from this package directory: bun script/e2e-normalize.ts
import { strict as assert } from "node:assert"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Store } from "../src/store"
import { OPENCODE_PROVIDER_ID } from "../src/provider"

const PACKAGE = process.env.PLUGIN_PACKAGE ?? resolve(import.meta.dir, "..")
// The CLI only exists inside the monorepo; a standalone install points at the one on PATH.
const CLI = resolve(import.meta.dir, "../../../cli/src/index.ts")
const MONOREPO = await Bun.file(CLI).exists()
const PASSWORD = "gateway-e2e-password"
const MODEL = "opencode-api-gateway/haiku"

/** What the fake upstream received, so a check can assert on the wire instead of the reply. */
interface Received {
  path: string
  body: string
}

function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = server.port!
  server.stop(true)
  return port
}

function fakeUpstream() {
  const received: Received[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = await request.text()
      if (url.pathname.endsWith("/usage")) return Response.json({})
      // The OpenCode catalog is not part of what these checks exercise, and an empty list keeps the
      // gateway on its cold-catalog path, which must still serve.
      if (url.pathname.endsWith("/models")) return Response.json({ object: "list", data: [] })
      received.push({ path: url.pathname, body })
      return new Response(
        `data: ${JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: 1,
          model: "deepseek-v4.1-flash",
          // An upstream-only field: nothing may carry it to the client.
          system_fingerprint: "fp_upstream",
          choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null }],
        })}\n\ndata: ${JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion.chunk",
          created: 1,
          model: "deepseek-v4.1-flash",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  return { server, received }
}

async function prepare(upstreamPort: number) {
  const root = mkdtempSync(join(tmpdir(), "opencode-gateway-normalize-"))
  const project = join(root, "project")
  const dataFile = join(root, "data", "api-gateway.json")
  mkdirSync(project, { recursive: true })
  mkdirSync(join(root, "data"), { recursive: true })
  for (const name of ["config", "data", "state", "cache"]) mkdirSync(join(root, "xdg", name), { recursive: true })
  const store = new Store({ dataFile })
  assert.equal(store.open(), true)
  store.addKey({ label: "OpenCode #1", key: "oc_sk_test_a" })
  // One key per pool, which is the case where reordering only makes sense across pools.
  store.addKey({ upstream: "commandcode", label: "CommandCode #1", key: "cmd_sk_test_a" })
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
    gatewayPort,
    env: {
      PWD: project,
      OPENCODE_PASSWORD: PASSWORD,
      XDG_CONFIG_HOME: join(root, "xdg", "config"),
      XDG_DATA_HOME: join(root, "xdg", "data"),
      XDG_CACHE_HOME: join(root, "xdg", "cache"),
      XDG_STATE_HOME: join(root, "xdg", "state"),
      OPENCODE_API_GATEWAY_TEST: "1",
      OPENCODE_API_GATEWAY_TEST_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    },
  }
}

async function startServer(prepared: ReturnType<typeof prepare>) {
  // `opencode serve` from source inside the monorepo, or the installed binary elsewhere.
  const command = MONOREPO
    ? [process.execPath, CLI, "serve", "--stdio", "--port", "0"]
    : ["opencode", "serve", "--stdio", "--port", "0"]
  const proc = Bun.spawn(command, {
    cwd: MONOREPO ? resolve(import.meta.dir, "../../../cli") : prepared.project,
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
      if (typeof ready.url === "string") endpoint = ready.url
    }
  }
  reader.releaseLock()
  assert.ok(endpoint, "opencode serve did not print its endpoint")
  return { proc, url: endpoint.replace(/\/$/, "") }
}

/** Waits until the gateway has opened its store, then hands back the client key it minted. */
async function ready(base: string, diagnostics: () => Promise<string>): Promise<string> {
  for (let attempt = 0; attempt < 80; attempt++) {
    const config = await fetch(`${base}/admin/config`).catch(() => undefined)
    if (config?.ok) {
      const body = (await config.json()) as { clientKey?: string }
      if (body.clientKey) return body.clientKey
    }
    await Bun.sleep(100)
  }
  throw new Error(`the gateway never became ready\n${await diagnostics()}`)
}

/**
 * Opens the project through the real server, which is what makes the plugin load. Without this
 * the server is up but the plugin never activates, so nothing listens on the gateway port.
 *
 * The client only exists inside the monorepo. Standalone installs skip this and wait for the
 * gateway to appear on its own, which it does as soon as OpenCode loads the plugin.
 */
async function activate(url: string, project: string): Promise<void> {
  let OpenCode: typeof import("../../../client/src/promise/index.ts").OpenCode
  try {
    ;({ OpenCode } = await import("../../../client/src/promise/index.ts"))
  } catch {
    return
  }
  const api = OpenCode.make({
    baseUrl: url,
    headers: { authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}` },
  })
  const location = { directory: project }
  await api.location.get({ location })
  for (let attempt = 0; attempt < 150; attempt++) {
    const models = await api.model.list({ location })
    if (models.data.some((model) => `${model.providerID}/${model.id}` === MODEL)) return
    await Bun.sleep(100)
  }
  throw new Error("the gateway model never reached the provider registry")
}

const checks: Array<{ name: string; ok: boolean; detail?: string }> = []
function check(name: string, ok: boolean, detail?: string): void {
  checks.push({ name, ok, detail })
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` -- ${detail}`}`)
}

async function main() {
  const fake = fakeUpstream()
  const prepared = await prepare(fake.server.port!)
  const server = await startServer(prepared)
  const base = `http://127.0.0.1:${prepared.gatewayPort}`
  await activate(server.url, prepared.project)
  const clientKey = await ready(base, async () => {
    const alive = server.proc.exitCode === null ? "still running" : `exited with ${server.proc.exitCode}`
    const listening = await fetch(`${base}/health`)
      .then((response) => `health ${response.status}`)
      .catch((error) => `health unreachable: ${error instanceof Error ? error.message : String(error)}`)
    return `server process: ${alive}\n${listening}\ngateway port: ${prepared.gatewayPort}`
  })
  const auth = { authorization: `Bearer ${clientKey}`, "content-type": "application/json" }
  const post = (path: string, body: unknown, headers: Record<string, string> = auth) =>
    fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) })

  try {
    console.log("\nmodel list")
    {
      const openai = (await (await fetch(`${base}/v1/models`, { headers: auth })).json()) as any
      const ids = (openai.data ?? []).map((item: any) => item.id)
      check("the list shows the tier names", ids.length > 0, JSON.stringify(ids))
      check(
        "the names are the defaults, not the internal keys",
        ids.every((id: string) => ["haiku", "sonnet", "opus"].includes(id)),
        JSON.stringify(ids),
      )
      check("no upstream model id or commandcode- prefix leaks", !/deepseek|commandcode-/.test(JSON.stringify(openai)))

      const anthropic = (await (await fetch(`${base}/anthropic/v1/models`, { headers: auth })).json()) as any
      const anthropicIds = (anthropic.data ?? []).map((item: any) => item.id)
      check("both shapes list the same tiers", JSON.stringify(anthropicIds) === JSON.stringify(ids), JSON.stringify(anthropicIds))

      check("a tier is fetchable by name", (await fetch(`${base}/v1/models/sonnet`, { headers: auth })).status === 200)
      check(
        "a display label is not a model id",
        (await fetch(`${base}/v1/models/Haiku`, { headers: auth })).status === 404,
      )
      check(
        "an upstream model id is a 404",
        (await fetch(`${base}/v1/models/deepseek-v4.1-flash`, { headers: auth })).status === 404,
      )
      check("the model endpoints need the client key", (await fetch(`${base}/v1/models`)).status === 401)

      const meta = (await (await fetch(`${base}/admin/config`, { headers: auth })).json()) as any
      check(
        "the config page is told the labels",
        JSON.stringify(meta.tierMeta.tiers.map((item: any) => item.label)) === JSON.stringify(["Haiku", "Sonnet", "Opus"]),
        JSON.stringify(meta.tierMeta.tiers),
      )
      check(
        "the config page identifies each tier by the id a client sends",
        JSON.stringify(meta.tierMeta.tiers.map((item: any) => item.id)) === JSON.stringify(["haiku", "sonnet", "opus"]),
      )
    }

    console.log("\nrenaming a tier label from the config page")
    {
      const rename = (body: unknown) =>
        fetch(`${base}/admin/tier-labels`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify(body),
        })

      const saved = await rename({ tier: "sonnet", label: "Mid" })
      check("the rename is accepted", saved.status === 200, String(saved.status))

      const ids = ((await (await fetch(`${base}/v1/models`, { headers: auth })).json()) as any).data.map(
        (item: any) => item.id,
      )
      check("the model ids do not change", JSON.stringify(ids) === JSON.stringify(["haiku", "sonnet", "opus"]), JSON.stringify(ids))

      const names = ((await (await fetch(`${base}/v1/models`, { headers: auth })).json()) as any).data.map(
        (item: any) => item.name,
      )
      check("the label is what the list displays", names.includes("Mid"), JSON.stringify(names))

      // A client keeps sending the id, so the rename cannot break an existing caller.
      const old = await post("/v1/chat/completions", {
        model: "sonnet",
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 8,
      })
      check("a client still reaches its tier by id", old.status === 200, String(old.status))

      const clash = await rename({ tier: "opus", label: "Mid" })
      check("a label another tier owns is rejected", clash.status === 400, String(clash.status))
      const blank = await rename({ tier: "opus", label: "  " })
      check("a blank label is rejected", blank.status === 400, String(blank.status))
      const translated = await rename({ tier: "opus", label: "便宜档" })
      check("a label may be any language", translated.status === 200, String(translated.status))

      // Put it back so the rest of the run and any later run see the defaults.
      const restored = await rename({ tier: "sonnet", label: "Sonnet" })
      check("the rename can be undone", restored.status === 200, String(restored.status))
      await rename({ tier: "opus", label: "Opus" })
    }

    console.log("\nendpoints")
    {
      const gemini = await post("/google/v1beta/models/haiku:generateContent", { contents: [] })
      check("the removed Gemini entry is a 404", gemini.status === 404, String(gemini.status))

      for (const path of ["/v1/embeddings", "/v1/completions", "/anthropic/v1/messages/count_tokens"]) {
        const response = await post(path, { model: "haiku", input: "hi" })
        check(`${path} is refused`, response.status === 400, String(response.status))
      }
    }

    console.log("\nkey order")
    {
      // The page shows one list covering both pools. With one key each, the only possible move is
      // across the pools, which is exactly what used to be refused.
      const before = (await (await fetch(`${base}/usage`, { headers: auth })).json()) as any
      const ids = before.keys.map((key: any) => key.id)
      check("the page sees both pools in one list", ids.length === 2, JSON.stringify(ids))
      const reversed = [...ids].reverse()
      const response = await fetch(`${base}/admin/keys/order`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ ids: reversed }),
      })
      check("reordering the whole list is accepted", response.status === 200, String(response.status))
      const after = (await (await fetch(`${base}/usage`, { headers: auth })).json()) as any
      check(
        "the new order is stored",
        JSON.stringify(after.keys.map((key: any) => key.id)) === JSON.stringify(reversed),
        JSON.stringify(after.keys.map((key: any) => key.label)),
      )
    }

    console.log("\nediting a key")
    {
      const view = (await (await fetch(`${base}/usage`, { headers: auth })).json()) as any
      const target = view.keys.find((key: any) => key.upstream === "opencode")
      const patch = (body: unknown) =>
        fetch(`${base}/admin/keys/${encodeURIComponent(target.id)}`, {
          method: "PATCH",
          headers: auth,
          body: JSON.stringify(body),
        })

      const renamed = await patch({ label: "OpenCode main" })
      check("a label edit is accepted", renamed.status === 200, String(renamed.status))
      const afterLabel = (await (await fetch(`${base}/usage`, { headers: auth })).json()) as any
      check(
        "the new label is stored",
        afterLabel.keys.find((key: any) => key.id === target.id).label === "OpenCode main",
      )

      // An empty secret keeps the stored one: the page never shows it.
      const kept = await patch({ label: "OpenCode main", key: "" })
      check("an empty key keeps the stored secret", kept.status === 200, String(kept.status))

      const rotated = await patch({ key: "oc_sk_rotated_value" })
      check("a new secret is accepted", rotated.status === 200, String(rotated.status))
      const afterRotate = (await (await fetch(`${base}/usage`, { headers: auth })).json()) as any
      check(
        "the stored secret changed and is still masked",
        afterRotate.keys.find((key: any) => key.id === target.id).masked !== target.masked,
      )

      const duplicate = await patch({ key: "cmd_sk_test_a" })
      check("a secret another key owns is rejected", duplicate.status === 409, String(duplicate.status))

      const moved = await patch({ upstream: "commandcode" })
      check("a key cannot be moved between platforms", moved.status === 400, String(moved.status))
      const blank = await patch({ label: "  " })
      check("a blank label is rejected", blank.status === 400, String(blank.status))
    }

    console.log("\nno passthrough")
    {
      const before = fake.received.length
      const response = await post("/v1/chat/completions", {
        model: "haiku",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
        // Fields the IR does not carry. None of them may reach the upstream.
        seed: 42,
        logprobs: true,
        top_logprobs: 5,
        system_fingerprint: "client-invented",
        prediction: { type: "content", content: "x" },
      })
      const text = await response.text()
      const sent = fake.received.slice(before).at(-1)
      check("the request reached the upstream", sent !== undefined)
      const body = sent ? (JSON.parse(sent.body) as Record<string, unknown>) : {}
      for (const field of ["seed", "logprobs", "top_logprobs", "system_fingerprint", "prediction"]) {
        check(`  ${field} was dropped on the way out`, body[field] === undefined)
      }
      check(
        "the mapped model name was written",
        typeof body.model === "string" && body.model !== "haiku" && body.model.length > 0,
        String(body.model),
      )
      check("the upstream-only reply field was dropped", !text.includes("system_fingerprint"))
      check("the reply content arrived", text.includes("hello"))
      check("the stream terminated once", (text.match(/\[DONE\]/g) ?? []).length === 1)
    }

    console.log("\nhealth")
    {
      const raw = await (await fetch(`${base}/health`)).text()
      check("health stays under 1024 bytes", raw.length <= 1024, `${raw.length} bytes`)
      const value = JSON.parse(raw) as any
      check("health has no per-key breakdown", value.upstreams === undefined)
      check("health has no model list", value.provider?.models === undefined)
      check("health has no catalog", value.provider?.catalog === undefined)
      check(
        "health still answers the port probe",
        typeof value.clientKeyHash === "string" && typeof value.dataFileHash === "string" && typeof value.service === "string",
      )
    }
  } finally {
    server.proc.kill("SIGKILL")
    fake.server.stop(true)
    // Windows holds the directory until the killed server has actually exited, so the cleanup is
    // best effort: a leftover temp directory is harmless, a thrown error here is not.
    await server.proc.exited.catch(() => undefined)
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        rmSync(prepared.root, { recursive: true, force: true })
        break
      } catch {
        await Bun.sleep(250)
      }
    }
  }

  const failed = checks.filter((item) => !item.ok)
  console.log(failed.length === 0 ? `\nall ${checks.length} checks passed` : `\n${failed.length} of ${checks.length} failed`)
  process.exit(failed.length === 0 ? 0 : 1)
}

void MODEL
await main()
