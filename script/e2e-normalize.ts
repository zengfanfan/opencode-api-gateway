import assert from "node:assert/strict"
import { exercise } from "./isolated-host"

await exercise(async ({ base, clientKey, requests }) => {
  const headers = { "content-type": "application/json", authorization: "Bearer " + clientKey }
  const health = await fetch(base + "/health").then(r => r.json())
  assert.equal(health.ok, true)
  const models = await fetch(base + "/v1/models", { headers }).then(r => r.json())
  assert.deepEqual(models.data.map((item: { id: string }) => item.id), ["haiku", "sonnet", "opus"])
  const result = await fetch(base + "/v1/chat/completions", {
    method: "POST", headers,
    body: JSON.stringify({
      model: "opus#low", stream: true, ignored_field: "untrusted", messages: [{ role: "user", content: "E2E-normalize" }],
    }),
  })
  const body = await result.text()
  assert.equal(result.status, 200, body)
  assert.match(body, /fixture answer/)
  assert.doesNotMatch(body, /fixture-private/)
  assert.equal(requests.length, 1)
  const sent = JSON.parse(requests[0]!.payload)
  assert.equal(sent.model, "deepseek-v4.1-flash")
  assert.equal(sent.reasoning_effort, "low")
  assert.equal(sent.ignored_field, undefined)
  const usage = () => fetch(base + "/usage").then(r => r.json())
  const initial = await usage()
  assert.equal(initial.combined.rolling.percent, 31.3)
  const ids = initial.keys.map((key: { id: string }) => key.id).reverse()
  const reorder = await fetch(base + "/admin/keys/order", { method: "POST", headers, body: JSON.stringify({ ids }) })
  assert.ok(reorder.ok)
  const update = await fetch(base + "/admin/keys/" + ids[0], {
    method: "PATCH", headers, body: JSON.stringify({ label: "Renamed" }),
  })
  assert.ok(update.ok)
  const after = await usage()
  assert.deepEqual(after.keys.map((key: { id: string }) => key.id), ids)
  assert.equal(after.keys[0].label, "Renamed")
  console.log("PASS OpenCode host registration, HTTP normalization, usage and key edits")
})
