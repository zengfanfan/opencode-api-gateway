import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { COMMANDCODE_PROVIDER_ID, OPENCODE_PROVIDER_ID, createProviderTransform, effortFor, effortOfVariant, mapBaseURL } from "../src/provider"
import { DEFAULT_TIER_LABELS, TIER_IDS, tierLabel, validateTiers } from "../src/tiers"
import { Store } from "../src/store"
import { emptyProviderStatus } from "../src/status"
import type { ProviderEditor } from "@opencode/plugin/promise/provider"

const directories: string[] = []
const stores: Store[] = []

const commandcodeCatalog = [
  { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", contextLength: 1_000_000, endpoints: ["/chat/completions"], created: 1 },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", contextLength: 1_000_000, endpoints: ["/messages"], created: 1 },
]

function tempStore(): Store {
  const directory = mkdtempSync(join(tmpdir(), "gateway-provider-"))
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

function opencodeModels(claudeVariants?: any[]): Array<[string, any]> {
  return [
    [
      "deepseek-v4.1-flash",
      {
        id: "deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash 1017",
        variants: [
          { id: "low", settings: { reasoningEffort: "low" } },
          { id: "high", settings: { reasoningEffort: "high" } },
          { id: "max", settings: { reasoningEffort: "max" } },
        ],
      },
    ],
    [
      "claude-haiku-5-5",
      {
        id: "claude-haiku-5-5",
        name: "Claude Haiku 5.5",
        // Default to no efforts so a test must opt in to the Anthropic-style shape explicitly.
        variants: claudeVariants ?? [],
      },
    ],
  ]
}

function commandcodeModels(): Map<string, any> {
  return new Map([
    [
      "deepseek/deepseek-v4.1-flash",
      {
        id: "deepseek/deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash (latest)",
        variants: [
          { id: "low", settings: { reasoningEffort: "low" } },
          { id: "high", settings: { reasoningEffort: "high" } },
          { id: "max", settings: { reasoningEffort: "max" } },
        ],
      },
    ],
    ["claude-opus-5-5", { id: "claude-opus-5-5", name: "Claude Opus 5.5", variants: [] }],
  ])
}

function editorStub(claudeVariants?: any[]): {
  editor: ProviderEditor
  added: Array<{ info: any; models: any[] }>
  removed: string[]
} {
  const added: Array<{ info: any; models: any[] }> = []
  const removed: string[] = []
  const models = new Map(opencodeModels(claudeVariants))
  const editor = {
    list: () => [],
    get: (id: string) => {
      if (id === OPENCODE_PROVIDER_ID) {
        return {
          provider: {
            id: OPENCODE_PROVIDER_ID,
            name: "OpenCode",
            activation: "enabled",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
          },
          models,
        }
      }
      if (id === COMMANDCODE_PROVIDER_ID) {
        return {
          provider: {
            id: "commandcode",
            name: "CommandCode",
            activation: "enabled",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "https://api.commandcode.ai/provider/v1" },
          },
          models: commandcodeModels(),
        }
      }
      return undefined
    },
    add: (input: { info: any; models: any[] }) => added.push(input),
    update: () => undefined,
    remove: (id: string) => removed.push(id),
    models: { set: () => undefined, update: () => undefined, remove: () => undefined },
  } as unknown as ProviderEditor
  return { editor, added, removed }
}

function run(store: Store, port = 19891): { added: Array<{ info: any; models: any[] }>; removed: string[] } {
  const stub = editorStub()
  const transform = createProviderTransform({
    activePort: () => port,
    activeStoreKey: () => store.key,
    store: () => store,
    status: () => emptyProviderStatus(),
    setStatus: () => undefined,
    catalog: () => commandcodeCatalog,
    catalogStatus: () => ({ models: commandcodeCatalog.length, fetchedAt: 1, error: null, stale: false }),
    // Both test models really are OpenCode models, so a OpenCode declaration is what makes them offerable.
    opencodeCatalog: () => [
      { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", apis: ["chat-completions"] },
      { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", apis: ["messages"] },
    ],
  })
  transform(stub.editor)
  return stub
}

describe("provider ids", () => {
  test("match the ids OpenCode registers", () => {
    // The transform reads models from these providers. A value that does not match leaves it with
    // nothing to read, so both are pinned here rather than only used through the constants.
    expect(OPENCODE_PROVIDER_ID).toBe("opencode-go")
    expect(COMMANDCODE_PROVIDER_ID).toBe("commandcode")
  })
})

describe("provider transform", () => {
  test("registers exactly three tiers, each with three strengths", () => {
    const result = run(tempStore())
    expect(result.added).toHaveLength(1)
    const models = result.added[0]!.models
    expect(models.map((model) => model.id)).toEqual(["haiku", "sonnet", "opus"])
    for (const model of models) {
      expect(model.variants.map((variant: any) => variant.id)).toEqual(["low", "medium", "high"])
      expect(model.settings.baseURL).toBe("http://127.0.0.1:19891/v1")
    }
  })

  test("each variant carries the effort the gateway must receive", () => {
    // OpenCode drops the variant name and sends only its settings, so an empty variant would make
    // every strength identical.
    const result = run(tempStore())
    for (const model of result.added[0]!.models) {
      const efforts = Object.fromEntries(
        model.variants.map((variant: any) => [variant.id, variant.settings?.reasoningEffort]),
      )
      expect(efforts).toEqual({ low: "low", medium: "high", high: "max" })
    }
  })

  test("maps our strengths to the upstream efforts the user picked", () => {
    expect(effortFor("low")).toBe("low")
    expect(effortFor("medium")).toBe("high")
    expect(effortFor("high")).toBe("max")
  })

  test("drops a tier whose OpenCode and CommandCode cells are both empty", () => {
    const store = tempStore()
    const off = { opencode: { id: null, effort: null }, commandcode: { id: null, effort: null } }
    store.setTier("haiku", "low", off)
    store.setTier("haiku", "medium", off)
    store.setTier("haiku", "high", off)
    const result = run(store)
    expect(result.added[0]!.models.map((model) => model.id)).toEqual(["sonnet", "opus"])
  })

  test("offers each model with the efforts it actually accepts", () => {
    const store = tempStore()
    let status: any
    const stub = editorStub()
    createProviderTransform({
      activePort: () => 19891,
      activeStoreKey: () => store.key,
      store: () => store,
      status: () => emptyProviderStatus(),
      setStatus: (_port, value) => {
        status = value
      },
      catalog: () => commandcodeCatalog,
      opencodeCatalog: () => [{ id: "deepseek-v4.1-flash", name: "DeepSeek", apis: ["chat-completions"] }, { id: "claude-haiku-5-5", name: "Claude Haiku", apis: ["messages"] }],
      catalogStatus: () => ({ models: commandcodeCatalog.length, fetchedAt: 1, error: null, stale: false }),
    })(stub.editor)
    // Sorted by the label the page shows, so the dropdown is not in registry order.
    expect(status.models.opencode.map((item: any) => item.id)).toEqual(["claude-haiku-5-5", "deepseek-v4.1-flash"])
    expect(status.models.commandcode.map((item: any) => item.id)).toEqual([
      "claude-opus-5-5",
      "deepseek/deepseek-v4.1-flash",
    ])
    // The page must know that a model has no efforts, or it would offer an invalid choice.
    const flash = status.models.opencode.find((item: any) => item.id === "deepseek-v4.1-flash")
    expect(flash.efforts).toEqual(["low", "high", "max"])
    const haiku = status.models.opencode.find((item: any) => item.id === "claude-haiku-5-5")
    expect(haiku.efforts).toEqual([])
  })

  test("efforts are listed weakest to strongest, whatever order the registry uses", () => {
    // A registry that lists `max` before `low` must still render a readable scale.
    const shuffled = [
      { id: "max", settings: { thinking: { type: "adaptive" }, effort: "max" } },
      { id: "low", settings: { thinking: { type: "adaptive" }, effort: "low" } },
      { id: "xhigh", settings: { thinking: { type: "adaptive" }, effort: "xhigh" } },
      { id: "high", settings: { thinking: { type: "adaptive" }, effort: "high" } },
      { id: "medium", settings: { thinking: { type: "adaptive" }, effort: "medium" } },
    ]
    const store = tempStore()
    let status: any
    const stub = editorStub(shuffled)
    createProviderTransform({
      activePort: () => 19891,
      activeStoreKey: () => store.key,
      store: () => store,
      status: () => emptyProviderStatus(),
      setStatus: (_port, value) => {
        status = value
      },
      catalog: () => commandcodeCatalog,
      opencodeCatalog: () => [{ id: "deepseek-v4.1-flash", name: "DeepSeek", apis: ["chat-completions"] }, { id: "claude-haiku-5-5", name: "Claude Haiku", apis: ["messages"] }],
      catalogStatus: () => ({ models: commandcodeCatalog.length, fetchedAt: 1, error: null, stale: false }),
    })(stub.editor)
    const haiku = status.models.opencode.find((item: any) => item.id === "claude-haiku-5-5")
    expect(haiku.efforts).toEqual(["low", "medium", "high", "xhigh", "max"])
  })

  test("reads every effort shape OpenCode uses, not just reasoningEffort", () => {
    // Reading only `reasoningEffort` made every Claude and MiniMax model report a single "none",
    // because they express strength as thinking parts plus a separate effort field.
    const variant = (settings: Record<string, unknown>) => ({ id: "x", settings }) as never
    expect(effortOfVariant(variant({ reasoningEffort: "low" }))).toBe("low")
    expect(effortOfVariant(variant({ effort: "xhigh" }))).toBe("xhigh")
    expect(effortOfVariant(variant({ thinking: { type: "adaptive" }, effort: "medium" }))).toBe("medium")
    expect(effortOfVariant(variant({ thinking: { type: "disabled" } }))).toBe("none")
    expect(effortOfVariant(variant({ thinking: { type: "adaptive" } }))).toBe("thinking")
    expect(effortOfVariant(variant({ thinking: true }))).toBe("thinking")
    expect(effortOfVariant(variant({ thinking: false }))).toBe("none")
    expect(effortOfVariant(variant({ enable_thinking: true }))).toBe("thinking")
    expect(effortOfVariant(variant({ enable_thinking: false }))).toBe("none")
    expect(effortOfVariant(variant({}))).toBeUndefined()
  })

  test("a Claude-style model lists all of its efforts, not only none", () => {
    // This is the exact shape OpenCode reports for claude-haiku-5-5.
    const claude = [
      { id: "none", settings: { thinking: { type: "disabled" } } },
      { id: "low", settings: { thinking: { type: "adaptive", display: "summarized" }, effort: "low" } },
      { id: "medium", settings: { thinking: { type: "adaptive", display: "summarized" }, effort: "medium" } },
      { id: "high", settings: { thinking: { type: "adaptive", display: "summarized" }, effort: "high" } },
      { id: "xhigh", settings: { thinking: { type: "adaptive", display: "summarized" }, effort: "xhigh" } },
      { id: "max", settings: { thinking: { type: "adaptive", display: "summarized" }, effort: "max" } },
    ]
    const store = tempStore()
    let status: any
    const stub = editorStub(claude)
    createProviderTransform({
      activePort: () => 19891,
      activeStoreKey: () => store.key,
      store: () => store,
      status: () => emptyProviderStatus(),
      setStatus: (_port, value) => {
        status = value
      },
      catalog: () => commandcodeCatalog,
      opencodeCatalog: () => [{ id: "deepseek-v4.1-flash", name: "DeepSeek", apis: ["chat-completions"] }, { id: "claude-haiku-5-5", name: "Claude Haiku", apis: ["messages"] }],
      catalogStatus: () => ({ models: commandcodeCatalog.length, fetchedAt: 1, error: null, stale: false }),
    })(stub.editor)
    const haiku = status.models.opencode.find((item: any) => item.id === "claude-haiku-5-5")
    expect(haiku.efforts).toEqual(["none", "low", "medium", "high", "xhigh", "max"])
  })

  test("maps only opencode.ai OpenCode base URLs to loopback", () => {    expect(mapBaseURL("https://opencode.ai/inference/go/openai/v1", 19891)).toBe("http://127.0.0.1:19891/v1")
    expect(mapBaseURL("https://opencode.ai/inference/go/google/v1beta", 1)).toBe("http://127.0.0.1:1/google/v1beta")
    expect(mapBaseURL("https://opencode.ai/inference/go/anthropic/v1", 1)).toBe("http://127.0.0.1:1/anthropic/v1")
    expect(mapBaseURL("https://example.com/v1", 1)).toBeUndefined()
  })
})

describe("tier table persistence", () => {
  test("a fresh store ships the DeepSeek pair in every cell at its position's effort", () => {
    const store = tempStore()
    for (const tier of ["opus", "sonnet", "haiku"] as const) {
      for (const [strength, effort] of [["low", "low"], ["medium", "high"], ["high", "max"]] as const) {
        expect(store.tiers[tier][strength]).toEqual({
          opencode: { id: "deepseek-v4.1-flash", effort },
          commandcode: { id: "deepseek/deepseek-v4.1-flash", effort },
        })
      }
    }
  })

  test("saving one cell leaves the other eight alone", () => {
    const store = tempStore()
    store.setTier("opus", "high", { opencode: { id: "claude-haiku-5-5", effort: "high" }, commandcode: { id: null, effort: null } })
    expect(store.tiers.opus.high).toEqual({
      opencode: { id: "claude-haiku-5-5", effort: "high" },
      commandcode: { id: null, effort: null },
    })
    expect(store.tiers.opus.low).toEqual({
      opencode: { id: "deepseek-v4.1-flash", effort: "low" },
      commandcode: { id: "deepseek/deepseek-v4.1-flash", effort: "low" },
    })
    expect(store.tiers.sonnet.high).toEqual({
      opencode: { id: "deepseek-v4.1-flash", effort: "max" },
      commandcode: { id: "deepseek/deepseek-v4.1-flash", effort: "max" },
    })
  })

  test("a bare model id from the previous version keeps working", () => {
    // The earlier shape stored strings; upgrading must not discard the user's mapping.
    const tiers = validateTiers({
      opus: {
        low: { opencode: "deepseek-v4.1-flash", commandcode: "deepseek/deepseek-v4.1-flash" },
        medium: { opencode: null, commandcode: null },
        high: { opencode: "claude-haiku-5-5", commandcode: null },
      },
      sonnet: {
        low: { opencode: null, commandcode: null },
        medium: { opencode: null, commandcode: null },
        high: { opencode: null, commandcode: null },
      },
      haiku: {
        low: { opencode: null, commandcode: null },
        medium: { opencode: null, commandcode: null },
        high: { opencode: null, commandcode: null },
      },
    })
    expect(tiers?.opus.low).toEqual({
      opencode: { id: "deepseek-v4.1-flash", effort: "low" },
      commandcode: { id: "deepseek/deepseek-v4.1-flash", effort: "low" },
    })
    expect(tiers?.opus.high).toEqual({
      opencode: { id: "claude-haiku-5-5", effort: "max" },
      commandcode: { id: null, effort: null },
    })
  })

  test("a file written before the rename keeps its mapping", () => {
    // The tier keys used to be vendor product names, which made the model answer as that vendor.
    // An existing file must still load: its old keys map onto the new ones.
    const tiers = validateTiers({
      opus: {
        low: { opencode: { id: "deepseek-v4.1-flash", effort: "max" }, commandcode: { id: null, effort: null } },
        medium: { opencode: { id: null, effort: null }, commandcode: { id: null, effort: null } },
        high: { opencode: { id: null, effort: null }, commandcode: { id: null, effort: null } },
      },
      sonnet: {
        low: { opencode: { id: "deepseek-v4.1-flash", effort: "low" }, commandcode: { id: null, effort: null } },
        medium: { opencode: { id: null, effort: null }, commandcode: { id: null, effort: null } },
        high: { opencode: { id: null, effort: null }, commandcode: { id: null, effort: null } },
      },
      haiku: {
        low: { opencode: { id: "deepseek-v4.1-pro", effort: "high" }, commandcode: { id: null, effort: null } },
        medium: { opencode: { id: null, effort: null }, commandcode: { id: null, effort: null } },
        high: { opencode: { id: null, effort: null }, commandcode: { id: null, effort: null } },
      },
    })
    expect(tiers?.opus.low.opencode).toEqual({ id: "deepseek-v4.1-flash", effort: "max" })
    expect(tiers?.sonnet.low.opencode).toEqual({ id: "deepseek-v4.1-flash", effort: "low" })
    expect(tiers?.haiku.low.opencode).toEqual({ id: "deepseek-v4.1-pro", effort: "high" })
  })

  test("the default labels are Haiku / Sonnet / Opus, and the ids never move", () => {
    // The id is what a client asks for, so it is the stored key. The label is display only, which
    // is why renaming a tier never moves a user's configuration.
    expect(TIER_IDS).toEqual(["haiku", "sonnet", "opus"])
    expect(DEFAULT_TIER_LABELS).toEqual({ haiku: "Haiku", sonnet: "Sonnet", opus: "Opus" })
    expect(TIER_IDS.map((tier) => tierLabel(tier))).toEqual(["Haiku", "Sonnet", "Opus"])
  })
})
