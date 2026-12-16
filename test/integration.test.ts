import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Context } from "@opencode/plugin/promise/plugin"
import { attach } from "../src/host"
import { Vault } from "../src/data"
import { Service, fileID, fingerprint } from "../src/service"
import { settings } from "../src/settings"
import { handle } from "../src/http"
import type { Transport } from "../src/domain"

type UsageResult = { combined: { rolling: { percent: number } }; keys: { id: string }[] }

const clean: Array<() => void | Promise<void>> = []
afterEach(async () => {
  while (clean.length) await clean.pop()!()
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "gateway-integration-"))
  clean.push(() => rmSync(dir, { force: true, recursive: true }))
  const dataFile = join(dir, "data.json")
  const vault = new Vault(dataFile)
  const state = vault.read()
  const temporary = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = temporary.port!
  temporary.stop(true)
  let count = 0
  let active = 0
  const resource = async () => {
    active++
    return { dispose: async () => { active-- } }
  }
  const context = {
    session: { hook: resource },
    provider: { transform: resource, reload: async () => {} },
  } as unknown as Context
  const transport: Transport = async url => {
    if (url.endsWith("/usage")) return Response.json({ usage: { rolling: { percent: ++count } } })
    if (url.endsWith("/models")) return Response.json({ data: url.includes("opencode.ai") ? [
      { id: "deepseek-v4.1-flash", api: { "chat-completions": {} } },
    ] : [] })
    return Response.json({ choices: [{ message: { content: "hello" }, finish_reason: "stop" }] })
  }
  const base = "http://127.0.0.1:" + port
  async function start(options = {}) {
    const dispose = await attach(context, { port, dataFile, ...options }, transport)
    clean.push(dispose)
    return dispose
  }
  return { base, dataFile, port, vault, state, transport, start, count: () => count, active: () => active }
}

test("real listener, admin CRUD, usage events, authentication and three local protocol paths", async () => {
  const f = fixture()
  await f.start()
  const get = (path: string, init: RequestInit = {}) => fetch(f.base + path, init)
  const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  const page = await get("/")
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'")
  expect(await page.text()).toContain("/app.js")
  expect((await get("/admin/config", { headers: { origin: "https://foreign.invalid" } })).status).toBe(403)
  expect((await get("/usage", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403)
  expect((await get("/google/v1beta/models")).status).toBe(404)
  expect((await get("/v1/models")).status).toBe(401)
  const auth = { authorization: "Bearer " + f.state.clientKey }
  const listed = await get("/v1/models", { headers: auth })
  expect(((await listed.json()) as { data: { id: string }[] }).data.map(entry => entry.id)).toEqual(["haiku", "sonnet", "opus"])
  expect((await get("/anthropic/v1/models/opus", { headers: auth })).status).toBe(200)
  expect((await get("/admin/keys", { method: "POST", body: "plain" })).status).toBe(415)
  const events = await get("/events")
  const reader = events.body!.getReader()
  try {
    const key = { key: "synthetic-api-key-for-tests", label: "example", upstream: "opencode" }
    expect((await get("/admin/keys", json(key))).status).toBe(201)
    expect((await get("/admin/keys", json(key))).status).toBe(409)
    let seen = ""
    while (!seen.includes("example")) {
      const part = await reader.read()
      if (part.done) break
      seen += new TextDecoder().decode(part.value)
    }
    expect(seen).toContain("event: usage")
    expect(seen).not.toContain(key.key)
    const usage = await (await get("/usage")).json() as UsageResult
    expect(usage.combined.rolling.percent).toBe(1)
    expect(JSON.stringify(usage)).not.toContain(key.key)
    for (const path of ["/v1/chat/completions", "/anthropic/v1/messages", "/v1/responses"]) {
      const init = json({ model: "haiku", input: "hi", messages: [{ role: "user", content: "hi" }], max_tokens: 16 })
      const response = await get(path, { ...init, headers: { ...init.headers, ...auth } })
      expect(response.status).toBe(200)
      expect(await response.text()).toContain("hello")
    }
    const path = "/admin/keys/" + usage.keys[0].id
    expect((await get(path, { ...json({ label: "renamed" }), method: "PATCH" })).status).toBe(200)
    expect(f.vault.read().keys[0].label).toBe("renamed")
    expect((await get(path, { method: "DELETE" })).status).toBe(200)
    expect(f.vault.read().keys).toHaveLength(0)
  } finally {
    await reader.cancel()
  }
})

test("same-port reuse, replacement and stale cleanup keep the new poller alive", async () => {
  const f = fixture()
  f.vault.change("POST", "/admin/keys", { key: "synthetic", label: "one" })
  const first = await f.start()
  const second = await f.start()
  expect(f.count()).toBe(1)
  expect(f.active()).toBe(4)
  await expect(f.start({ dataFile: f.dataFile + ".other" })).rejects.toThrow()
  const replacement = await f.start({ pollSeconds: 15 })
  await first()
  await second()
  expect(f.active()).toBe(2)
  expect(f.count()).toBe(2)
  const url = f.base + "/usage"
  for (const percent of [2, 3, 4]) {
    if (percent > 2) await fetch(f.base + "/admin/refresh", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    })
    expect(((await (await fetch(url)).json()) as UsageResult).combined.rolling.percent).toBe(percent)
  }
  await replacement()
  expect(f.active()).toBe(0)
})

test("two timed refreshes succeed after each fresh service start, recovery and external key replacement", async () => {
  const f = fixture()
  f.vault.change("POST", "/admin/keys", { key: "test-credential" })
  for (let round = 0; round < 2; round++) {
    const initial = f.count()
    const service = new Service({ ...settings({ dataFile: f.dataFile }), pollSeconds: 0.025 }, f.transport)
    try {
      const observations = new Set<number>()
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("polling stalled")), 1500)
        service.listeners.add(() => {
          const percent = service.pool.snapshot(service.state?.keys ?? []).combined.rolling?.percent
          if (percent) observations.add(percent)
          if (observations.size >= 3) {
            clearTimeout(timeout)
            resolve()
          }
        })
        service.start(true)
      })
      expect([...observations]).toEqual([initial + 1, initial + 2, initial + 3])
      f.vault.change("PATCH", "/admin/keys/" + f.vault.read().keys[0].id, { key: "new-key-" + round })
      service.sync()
      expect(service.state?.keys[0].key).toBe("new-key-" + round)
    } finally {
      service.stop()
    }
  }
})

test("storage failures keep the recovery page reachable, and foreign hosts cannot read secrets", async () => {
  const f = fixture()
  const original = JSON.stringify(f.state)
  writeFileSync(f.dataFile, "bad")
  const service = new Service(settings({ dataFile: f.dataFile }), f.transport)
  clean.push(() => service.stop())
  service.start(true)
  const request = (path: string, host: string) => handle(new Request(f.base + path, { headers: { host } }), f.port, service)
  const local = new URL(f.base).host
  expect((await request("/admin/config", "example.org")).status).toBe(403)
  expect((await request("/", local)).status).toBe(200)
  expect((await request("/usage", local)).status).toBe(503)
  writeFileSync(f.dataFile, original)
  await service.change("POST", "/admin/store/retry", {})
  expect((await request("/usage", local)).status).toBe(200)
})

test.each([true, false])("existing listener compatibility = %p", async compatible => {
  const f = fixture()
  const peer = Bun.serve({ hostname: "127.0.0.1", port: f.port, fetch: () => Response.json({
    service: "opencode-api-gateway", clientKeyHash: fingerprint(f.state.clientKey),
    dataFileHash: fileID(compatible ? f.dataFile : "other"),
  }) })
  clean.push(() => peer.stop(true))
  if (compatible) {
    await f.start()
    expect(f.count()).toBe(0)
  } else await expect(f.start()).rejects.toThrow("occupied")
})

test("two ports keep independent settings and share one polling owner until takeover", async () => {
  const f = fixture()
  f.vault.change("POST", "/admin/keys", { key: "synthetic" })
  const owner = await f.start()
  const spare = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = spare.port!
  await spare.stop(true)
  const options = { port, headroomPercent: 9 }
  const standby = await f.start(options)
  await f.start(options)
  const base = "http://127.0.0.1:" + port
  const info = await (await fetch(base + "/admin/config")).json() as { gateway: { effective: { headroomPercent: number } } }
  expect(info.gateway.effective.headroomPercent).toBe(9)
  expect(f.count()).toBe(1)
  await standby()
  const usage = await (await fetch(base + "/usage")).json() as UsageResult
  expect(usage.combined.rolling.percent).toBe(1)
  await owner()
  await fetch(base + "/admin/store/retry", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
  expect(f.count()).toBe(2)
})

test("all nine cells resolve the selected platform and strength independently", async () => {
  const f = fixture()
  const service = new Service(settings({ dataFile: f.dataFile }), f.transport)
  clean.push(() => service.stop())
  service.start(true)
  for (const tier of ["haiku", "sonnet", "opus"] as const) {
    for (const strength of ["low", "medium", "high"] as const) {
      const id = tier + "-" + strength
      await service.change("POST", "/admin/tiers", {
        tier, strength, opencode: { id, effort: "max" }, commandcode: { id: "other-" + id, effort: null },
      })
    }
  }
  const state = f.vault.read()
  for (const tier of ["haiku", "sonnet", "opus"] as const) {
    for (const strength of ["low", "medium", "high"] as const) {
      const id = tier + "-" + strength
      expect(state.tiers[tier][strength]).toEqual({
        opencode: { id, effort: "max" }, commandcode: { id: "other-" + id, effort: null },
      })
    }
  }
})

test("two independent processes elect a single poller and recover when the owner exits", async () => {
  const f = fixture()
  const { Ownership } = await import("../src/ownership")
  const port = f.port === 65535 ? 65534 : f.port + 1
  const child = Bun.spawn([process.execPath, "-e", [
    'import { Ownership } from "./src/ownership"',
    'const owner = new Ownership(process.env.TEST_STATE, Number(process.env.TEST_PORT))',
    'console.log(owner.claim())',
    'setInterval(() => {}, 1000)',
  ].join("\n")], {
    env: { ...process.env, TEST_STATE: f.dataFile, TEST_PORT: String(port) },
    stdout: "pipe", stderr: "pipe",
  })
  const timer = setTimeout(() => child.kill(), 3000)
  const local = new Ownership(f.dataFile, f.port)
  try {
    const line = await child.stdout.getReader().read()
    expect(Number(new TextDecoder().decode(line.value))).toBe(port)
    expect(local.claim()).toBe(port)
  } finally {
    clearTimeout(timer)
    child.kill()
    await child.exited
  }
  expect(local.claim()).toBe(f.port)
  local.release()
})
