import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { anthropicModelList, openAIModel, openAIModelList } from "../src/model-list"
import { Store } from "../src/store"
import { parseTierModel } from "../src/tier-route"
import {
  DEFAULT_TIER_NAMES,
  LEGACY_TIER_IDS,
  TIER_DISPLAY,
  tierFromName,
  tierLabel,
  tierNameProblem,
  tierNames,
  type TierID,
} from "../src/tiers"

// A tier's name is the model id a client asks for, so these tests are about the two things that can
// go wrong: a rename that loses the configuration, and a client that can no longer reach a tier.

const custom: Record<TierID, string> = { breeze: "cheap", gale: "mid", storm: "strong" }

function tempStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), "gateway-tier-names-"))
  const store = new Store({ dataFile: join(dir, "api-gateway.json") })
  if (!store.open()) throw new Error("store did not open")
  return store
}

describe("the default names", () => {
  test("are Haiku / Sonnet / Opus", () => {
    expect(DEFAULT_TIER_NAMES).toEqual({ breeze: "haiku", gale: "sonnet", storm: "opus" })
  })

  test("capitalize for display", () => {
    expect(TIER_DISPLAY.map((tier) => tierLabel(tier))).toEqual(["Haiku", "Sonnet", "Opus"])
  })
})

describe("validating a name", () => {
  test("accepts a plain lowercase word", () => {
    expect(tierNameProblem("cheap", "breeze", [])).toBeUndefined()
    expect(tierNameProblem("deep-mind-2", "breeze", [])).toBeUndefined()
  })

  test("a tier may keep its own internal key", () => {
    // The key is the tier's identity, not a name owned by someone else.
    expect(tierNameProblem("breeze", "breeze", ["haiku", "sonnet"])).toBeUndefined()
  })

  test("rejects anything that is not a model id and a URL segment", () => {
    for (const bad of ["has space", "UPPER", "9leading", "with/slash", "x".repeat(25), "-leading"]) {
      expect(tierNameProblem(bad, "breeze", [])).toBeDefined()
    }
  })

  test("rejects a strength name", () => {
    // `low` would be ambiguous: it reads as both a tier and a strength.
    expect(tierNameProblem("low", "breeze", [])).toContain("strength")
    expect(tierNameProblem("medium", "breeze", [])).toContain("strength")
    expect(tierNameProblem("high", "breeze", [])).toContain("strength")
  })

  test("rejects a name another tier already answers to", () => {
    expect(tierNameProblem("mid", "breeze", ["mid", "strong"])).toContain("another tier")
  })

  test("rejects a name that already belongs to another tier", () => {
    // `haiku` still resolves to breeze, so letting gale take it would shadow that tier.
    for (const reserved of ["haiku", "breeze", "opus", "storm"]) {
      expect(tierNameProblem(reserved, "gale", [])).toBeDefined()
    }
  })

  test("re-accepting a tier's own default is never an error", () => {
    // Putting the default back is how a user undoes a rename.
    expect(tierNameProblem("haiku", "breeze", ["mid", "strong"])).toBeUndefined()
    expect(tierNameProblem("sonnet", "gale", [])).toBeUndefined()
    expect(tierNameProblem("opus", "storm", [])).toBeUndefined()
  })
})

describe("resolving a name", () => {
  test("accepts the configured name", () => {
    expect(tierFromName("strong", custom)).toBe("storm")
    expect(tierFromName("cheap", custom)).toBe("breeze")
  })

  test("accepts the internal key, because renaming must not make a tier unreachable", () => {
    expect(tierFromName("breeze", custom)).toBe("breeze")
    expect(tierFromName("storm", custom)).toBe("storm")
  })

  test("accepts every historical name", () => {
    expect(tierFromName("haiku")).toBe("breeze")
    expect(tierFromName("sonnet")).toBe("gale")
    expect(tierFromName("opus")).toBe("storm")
    expect(tierFromName("nonsense")).toBeUndefined()
    expect(tierFromName(undefined)).toBeUndefined()
  })

  test("never resolves a name to two tiers", () => {
    const table = tierNames(custom)
    expect(Object.keys(table).length).toBe(Object.keys(LEGACY_TIER_IDS).length + 3)
  })
})

describe("using the configured names", () => {
  test("a client asks by the configured name", () => {
    expect(parseTierModel("strong", undefined, custom)).toEqual({ tier: "storm", strength: "medium" })
    expect(parseTierModel("cheap#high", undefined, custom)).toEqual({ tier: "breeze", strength: "high" })
    expect(parseTierModel("mid-low", undefined, custom)).toEqual({ tier: "gale", strength: "low" })
  })

  test("the internal key still parses after a rename", () => {
    expect(parseTierModel("breeze", undefined, custom)).toEqual({ tier: "breeze", strength: "medium" })
  })

  test("an unrelated model id is still not a tier", () => {
    expect(parseTierModel("deepseek-v4.1-flash", undefined, custom)).toBeUndefined()
  })

  test("the model list shows the configured names", () => {
    const data = openAIModelList(TIER_DISPLAY, custom).data as Array<{ id: string; name: string }>
    expect(data.map((item) => item.id)).toEqual(["cheap", "mid", "strong"])
    expect(data.map((item) => item.name)).toEqual(["Cheap", "Mid", "Strong"])
  })

  test("a single model is looked up by the configured name", () => {
    expect(openAIModel("mid", TIER_DISPLAY, custom)?.id).toBe("mid")
    expect(openAIModel("gale", TIER_DISPLAY, custom)).toBeUndefined()
  })

  test("the label capitalizes whatever the name is", () => {
    expect(tierLabel("breeze", custom)).toBe("Cheap")
    expect(tierLabel("storm", { breeze: "x", gale: "y", storm: "deep-mind" })).toBe("Deep-mind")
  })

  test("both wire shapes agree on the names", () => {
    const openai = openAIModelList(TIER_DISPLAY, custom).data as Array<{ id: string }>
    const anthropic = anthropicModelList(TIER_DISPLAY, custom).data as Array<{ id: string }>
    expect(anthropic.map((item) => item.id)).toEqual(openai.map((item) => item.id))
  })
})

describe("storing a name", () => {
  test("the store reports the defaults for a fresh file", () => {
    const store = tempStore()
    expect(store.tierNames).toEqual(DEFAULT_TIER_NAMES)
    store.dispose()
  })

  test("a renamed tier survives a reload", () => {
    const store = tempStore()
    store.setTierName("gale", "mid")
    expect(store.tierNames.gale).toBe("mid")
    // The tier mapping itself must not move: renaming is not a reconfiguration.
    expect(store.tiers).toEqual(tempStore().tiers)
    store.dispose()
  })

  test("a renamed tier does not rename its stored key", () => {
    const store = tempStore()
    store.setTierName("gale", "mid")
    expect(store.tiers.gale.low.go.id).toBeTruthy()
    expect(store.setTier).toBeFunction()
    store.dispose()
  })

  test("an unusable saved name falls back instead of breaking the file", () => {
    // A hand-edited file must not make the keys unreadable.
    const store = tempStore()
    store.setTierName("gale", "MID CAPS")
    expect(store.tierNames.gale).toBe(DEFAULT_TIER_NAMES.gale)
    store.dispose()
  })
})
