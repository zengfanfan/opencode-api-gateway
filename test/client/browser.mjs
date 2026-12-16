// Run with Bun and an OpenCode checkout as the argument. Uses its installed Playwright.
import { createRequire } from "node:module"
import { resolve } from "node:path"
import assert from "node:assert/strict"
import { html, css, js } from "../../src/client/index.ts"

const app = createRequire(resolve(process.argv[2], "packages/app/package.json"))
const { chromium } = app("@playwright/test")
const labels = { haiku: "Small", sonnet: "Medium", opus: "Large" }
const choice = { id: "test", effort: "old" }
const slot = { opencode: choice, commandcode: { id: null, effort: null } }
const config = {
  version: "test", store: { available: true }, tierLabels: labels,
  tiers: Object.fromEntries(Object.keys(labels).map(id => [id, { low: slot, medium: slot, high: slot }])),
  catalog: { opencode: [{ id: "test", name: "Test", efforts: ["high"], formats: ["chat"] }], commandcode: [] },
  clientKey: "local", baseURLs: { openai: "/v1", anthropic: "/anthropic/v1" },
}
const meter = { percent: 25, resetsAt: 0 }
const usage = { rolling: meter, weekly: { percent: 55 }, monthly: meter }
const snapshot = {
  combined: { rolling: meter }, keys: [
    { id: "c", upstream: "commandcode", label: "<img src=x>", status: "ok", usageNote: "Goat plan", usage },
    { id: "o", upstream: "opencode", label: "Second", status: "ok", billingSource: "go-plus", usage },
  ],
}
let stream
let reads = 0
const calls = []
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname
    if (request.method !== "GET") {
      calls.push([request.method, path, await request.json()])
      return Response.json({ ok: true })
    }
    if (path === "/admin/config") return Response.json(config)
    if (path === "/usage") {
      reads++
      return Response.json(snapshot)
    }
    if (path === "/events") {
      return new Response(new ReadableStream({
        start(controller) {
          stream = controller
          controller.enqueue(new TextEncoder().encode(": ready\n\n"))
        },
      }), { headers: { "content-type": "text/event-stream" } })
    }
    if (path === "/app.js") return new Response(js, { headers: { "content-type": "text/javascript" } })
    if (path === "/app.css") return new Response(css, { headers: { "content-type": "text/css" } })
    return new Response(html, { headers: { "content-type": "text/html" } })
  },
})
let browser
try {
  browser = await chromium.launch({ headless: true, channel: process.env.CHROME_CHANNEL || "chrome" })
  const page = await browser.newPage()
  page.setDefaultTimeout(4000)
  const errors = []
  page.on("pageerror", error => errors.push(error.message))
  await page.goto(server.url.href)
  const cards = page.locator("#cards section")
  await cards.first().waitFor()
  assert.equal(await cards.count(), 2)
  assert.equal(await page.locator("#cards img").count(), 0)
  assert.deepEqual(await cards.first().locator(".reset").allTextContents(), ["resets in 5h", "resets in 7d", "resets in 30d"])
  assert.deepEqual(await cards.last().locator(".reset").allTextContents(), ["", "", ""])
  assert.match(await cards.last().innerText(), /Go Plus plan/)
  await page.locator("a[href='#config']").click()
  assert.equal(await page.locator(".cell").count(), 9)
  assert.equal(await page.locator(".cell select").nth(1).inputValue(), "old")
  assert.doesNotMatch(await page.locator("#config").innerText(), /Goat plan/)
  const row = page.locator("#keys .key").first()
  await row.waitFor()
  assert.equal((await row.boundingBox()).height, 56)
  await row.locator("[title^=Edit]").click()
  assert.equal((await row.boundingBox()).height, 56)
  await row.locator("input").first().fill("Edited")
  const push = () => stream.enqueue(new TextEncoder().encode("event: usage\ndata: " + JSON.stringify(snapshot) + "\n\n"))
  snapshot.keys[0].usageNote = "New plan"
  push()
  await page.locator("#cards p", { hasText: "New plan" }).waitFor({ state: "attached" })
  assert.equal(await row.locator("input").first().inputValue(), "Edited")
  await row.getByText("Cancel").click()
  await row.locator("[title^=Edit]").click()
  await row.getByText("Save").click()
  await row.locator("[title^=Edit]").waitFor()
  assert.deepEqual(calls[0], ["PATCH", "/admin/keys/c", { label: "<img src=x>" }])
  const count = reads
  await page.evaluate(() => {
    window.mutations = 0
    new MutationObserver(records => window.mutations += records.length)
      .observe(document.body, { childList: true, attributes: true, subtree: true, characterData: true })
  })
  push()
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  assert.equal(await page.evaluate(() => window.mutations), 0)
  assert.equal(reads, count)
  await page.locator(".cell").first().getByText("Save").click()
  await page.getByText("Mapping saved.").waitFor()
  assert.deepEqual(calls[1], ["POST", "/admin/tiers", { tier: "haiku", strength: "low", opencode: choice, commandcode: null }])
  assert.deepEqual(errors, [])
  console.log("Browser passed: quotas, SSE, editing, nine mappings, no idle mutations.")
} finally {
  await browser?.close()
  await server.stop(true)
}
