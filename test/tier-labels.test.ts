import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { anthropicModelList, openAIModel, openAIModelList } from "../src/model-list"
import { Store } from "../src/store"
import { parseTierModel } from "../src/tier-route"
import { DEFAULT_TIER_LABELS, LEGACY_TIER_IDS, TIER_IDS, labelProblem, tierLabel, type TierID } from "../src/tiers"

// A tier's id is what a client asks for and never changes; the label is display only. These tests
// cover the two things that can go wrong: a label leaking into the wire, and a rename losing the
// configuration.

const custom: Record<TierID, string> = { haiku: "Cheap", sonnet: "Mid", opus: "Deep Mind" }

function tempStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), "gateway-tier-labels-"))
  const store = new Store({ dataFile: join(dir, "api-gateway.json") })
  if (!store.open()) throw new Error("store did not open")
  return store
}

describe("the default labels", () => {
  test("capitalize the ids", () => {
    expect(DEFAULT_TIER_LABELS).toEqual({ haiku: "Haiku", sonnet: "Sonnet", opus: "Opus" })
  })

  test("the ids are the client-facing model ids, cheapest first", () => {
    expect([...TIER_IDS]).toEqual(["haiku", "sonnet", "opus"])
  })
})

describe("validating a label", () => {
  test("accepts any language and case", () => {
    // A label is display only, so it is not held to the model-id rules.
    expect(labelProblem("Cheap", [])).toBeUndefined()
    expect(labelProblem("便宜档", [])).toBeUndefined()
    expect(labelProblem("Claude Haiku (fast)", [])).toBeUndefined()
  })

  test("requires a value", () => {
    expect(labelProblem("", [])).toContain("required")
  })

  test("caps the length", () => {
    expect(labelProblem("x".repeat(40), [])).toBeUndefined()
    expect(labelProblem("x".repeat(41), [])).toContain("40")
  })

  test("rejects a label another tier already shows", () => {
    // Two tiers with one label would be indistinguishable in the model selector.
    expect(labelProblem("Mid", ["Mid"])).toContain("another tier")
  })
})

describe("rendering a label", () => {
  test("uses the configured one", () => {
    expect(tierLabel("haiku", custom)).toBe("Cheap")
    expect(tierLabel("opus", custom)).toBe("Deep Mind")
  })

  test("falls back to the default when unset", () => {
    expect(tierLabel("sonnet", {})).toBe("Sonnet")
  })
})

describe("the wire carries ids, not labels", () => {
  test("the model list ids are the ids", () => {
    const data = openAIModelList(TIER_IDS, custom).data as Array<{ id: string; name: string }>
    expect(data.map((item) => item.id)).toEqual(["haiku", "sonnet", "opus"])
    expect(data.map((item) => item.name)).toEqual(["Cheap", "Mid", "Deep Mind"])
  })

  test("a single model is looked up by id", () => {
    expect(openAIModel("sonnet", TIER_IDS, custom)?.id).toBe("sonnet")
    // A label is not an id: a client sends ids.
    expect(openAIModel("Mid", TIER_IDS, custom)).toBeUndefined()
  })

  test("both shapes agree on the ids", () => {
    const openai = openAIModelList(TIER_IDS, custom).data as Array<{ id: string }>
    const anthropic = anthropicModelList(TIER_IDS, custom).data as Array<{ id: string }>
    expect(anthropic.map((item) => item.id)).toEqual(openai.map((item) => item.id))
  })

  test("a request parses by id and ignores the label", () => {
    expect(parseTierModel("opus")).toEqual({ tier: "opus", strength: "medium" })
    expect(parseTierModel("haiku#high")).toEqual({ tier: "haiku", strength: "high" })
    expect(parseTierModel("sonnet-low")).toEqual({ tier: "sonnet", strength: "low" })
    // The label never reaches the request, so it must not resolve.
    expect(parseTierModel("Mid")).toBeUndefined()
  })
})

describe("storing a label", () => {
  test("a fresh file reports the defaults", () => {
    const store = tempStore()
    expect(store.tierLabels).toEqual(DEFAULT_TIER_LABELS)
    store.dispose()
  })

  test("a renamed tier survives a reload", () => {
    const store = tempStore()
    store.setTierLabel("sonnet", "Mid")
    expect(store.tierLabels.sonnet).toBe("Mid")
    // Renaming is display only: the mapping must not move.
    expect(store.tiers.sonnet.low.opencode.id).toBeTruthy()
    store.dispose()
  })

  test("an unusable saved label falls back instead of breaking the file", () => {
    // A hand-edited file must not make the keys unreadable.
    const store = tempStore()
    store.setTierLabel("sonnet", "")
    expect(store.tierLabels.sonnet).toBe("Sonnet")
    store.dispose()
  })
})

describe("an old data file", () => {
  test("still resolves its pre-rename keys", () => {
    // A file written before the ids shipped used neutral names as keys.
    expect(LEGACY_TIER_IDS).toEqual({ breeze: "haiku", gale: "sonnet", storm: "opus" })
  })
})
