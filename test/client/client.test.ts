import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import { mergeCatalog, register, visible, type Efforts } from "../../src/client"
import { strengths, tiers, type State, type Catalog } from "../../src/domain"

function config() {
  const cells = () => Object.fromEntries(strengths.map(id => [id, {
    opencode: { id: "test", effort: null }, commandcode: { id: null, effort: null },
  }]))
  const state: State = {
    version: 4, keys: [], clientKey: "local-test", tierLabels: { haiku: "轻", sonnet: "中", opus: "重" },
    tiers: Object.fromEntries(tiers.map(id => [id, cells()])) as State["tiers"],
  }
  const catalog: Catalog = { opencode: [{ id: "test", name: "Test", formats: ["chat"], efforts: [] }], commandcode: [] }
  return { state, port: 4321, catalog }
}

describe("OpenCode provider", () => {
  test("cold start, unusable mappings and a disabled tier", () => {
    const { state, catalog } = config()
    for (const id of strengths) state.tiers.opus[id].opencode.id = null
    expect(visible(state, { opencode: [], commandcode: [] })).toEqual(["haiku", "sonnet"])
    catalog.opencode[0]!.formats = []
    expect(visible(state, catalog)).toEqual([])
    state.tiers.opus.medium.commandcode.id = "second"
    catalog.commandcode.push({ id: "second", name: "CC", formats: ["messages"], efforts: [] })
    expect(visible(state, catalog)).toEqual(["opus"])
  })

  test("registers stable identifiers, variant signals and fresh credentials for active routes only", async () => {
    const active = config()
    const disposed: string[] = []
    const registration = (id: string) => ({ dispose: async () => { disposed.push(id) } })
    let requestHook!: (event: { request: Request }) => void
    let choices: Efforts | undefined
    const fixtures = [
      { id: "switch", settings: { thinking: { type: "adaptive" } } },
      { id: "disabled", settings: { enable_thinking: false } },
      { id: "h", settings: { reasoningEffort: "high" } },
      { id: "l", settings: { effort: "low" } },
    ]
    const editor = {
      remove() {},
      get: (id: string) => id === "opencode-go" ? { models: new Map([["test", { variants: fixtures }]]) } : undefined,
      add: (value: { models: { id: string; name: string; variants: { settings: { reasoningEffort: string } }[] }[] }) => {
        expect(JSON.stringify(value)).not.toContain(active.state.clientKey)
        expect(value.models.map(model => model.id)).toEqual([...tiers])
        expect(value.models.map(model => model.name)).toEqual(["轻", "中", "重"])
        for (const model of value.models) {
          expect(model.variants.map(entry => entry.settings.reasoningEffort)).toEqual(["low", "high", "max"])
        }
      },
    }
    const context = {
      provider: { transform: async (fn: (input: typeof editor) => void) => {
        fn(editor)
        return registration("provider")
      } },
      session: { hook: async (name: string, fn: typeof requestHook, scope: { providerID: string }) => {
        expect(name).toBe("http.request")
        expect(scope.providerID).toBe("opencode-api-gateway")
        requestHook = fn
        return registration("session")
      } },
    } as unknown as Context
    const dispose = await register(context, () => active, values => { choices = values })
    expect(mergeCatalog(active.catalog, choices).opencode[0]!.efforts).toEqual(["none", "low", "high", "thinking"])
    expect(active.catalog.opencode[0]!.efforts).toEqual([])
    const headers = (path: string) => {
      const request = new Request("http://127.0.0.1:" + path, { headers: { "x-goog-api-key": "old" } })
      requestHook({ request })
      return Object.fromEntries(request.headers)
    }
    expect(headers("4321/v1/chat/completions")).toEqual({ authorization: "Bearer local-test" })
    expect(headers("4321/v1/responses")).toEqual({ authorization: "Bearer local-test" })
    active.port++
    active.state.clientKey = "next"
    expect(headers("4322/anthropic/v1/messages")).toEqual({ "x-api-key": "next" })
    expect(headers("4321/v1/responses")).toEqual({ "x-goog-api-key": "old" })
    expect(headers("4322/not-an-api")).toEqual({ "x-goog-api-key": "old" })
    await dispose()
    expect(disposed.sort()).toEqual(["provider", "session"])
  })

  test("failed provider registration releases the already installed hook", async () => {
    let released = false
    const context = {
      session: { hook: async () => ({ dispose: async () => { released = true } }) },
      provider: { transform: async () => { throw new Error("registration failed") } },
    } as unknown as Context
    await expect(register(context, config)).rejects.toThrow("registration failed")
    expect(released).toBe(true)
  })
})
