// Validate the plugin against the OpenCode SDK and wire schemas from an explicit checkout.
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createRequire } from "node:module"
import assert from "node:assert/strict"
import { register } from "../../src/client/index.ts"

const root = resolve(process.argv[2], "packages")
const sdk = file => import(pathToFileURL(resolve(root, file)).href)
const { Plugin } = await sdk("plugin/src/promise/index.ts")
const { Provider } = await sdk("schema/src/provider.ts")
const { Model } = await sdk("schema/src/model.ts")
const { Schema } = createRequire(resolve(root, "schema/package.json"))("effect")
const transform = []
const hooks = []
const record = (list, value) => {
  list.push(value)
  return { dispose: async () => { list.splice(list.indexOf(value), 1) } }
}
const ctx = {
  provider: { transform: async fn => record(transform, fn) },
  session: { hook: async (name, fn, options) => record(hooks, { name, fn, options }) },
}
const tierLabels = { haiku: "Light", sonnet: "Balanced", opus: "Heavy" }
const cell = { opencode: { id: "test", effort: null }, commandcode: { id: null, effort: null } }
const tiers = Object.fromEntries(Object.keys(tierLabels).map(id => [id, { low: cell, medium: cell, high: cell }]))
const plugin = Plugin.define({
  id: "opencode-api-gateway",
  setup: context => register(context, () => ({
    state: { tiers, tierLabels, clientKey: "fixture" }, port: 4500, catalog: { opencode: [], commandcode: [] },
  })),
})
const cleanup = await plugin.setup(ctx)
try {
  let registered = 0
  transform[0]({
    remove() {},
    add({ info, models }) {
      Schema.decodeUnknownSync(Provider.Info)(info)
      for (const model of models) {
        Schema.decodeUnknownSync(Model.Info)(model)
        registered++
      }
    },
  })
  assert.equal(registered, 3)
  assert.equal(hooks[0].name, "http.request")
  assert.equal(hooks[0].options.providerID, plugin.id)
  const request = new Request("http://127.0.0.1:4500/v1/chat/completions")
  await hooks[0].fn({ request })
  assert.equal(request.headers.get("authorization"), "Bearer fixture")
} finally {
  await cleanup()
}
assert.equal(hooks.length + transform.length, 0)
console.log("SDK passed: Plugin.define, Provider.Info, three Model.Info records, request hook and disposal.")
