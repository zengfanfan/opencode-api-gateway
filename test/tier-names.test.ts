import { describe, expect, test } from "bun:test"
import { parseOptions } from "../src/config"
import { parseTierModel } from "../src/tier-route"
import { openAIModel, openAIModelList } from "../src/model-list"
import { DEFAULT_TIER_NAMES, TIER_DISPLAY, tierFromName, tierLabel, type TierID } from "../src/tiers"

const names = (raw: unknown) => parseOptions({ tierNames: raw }, process.cwd())
/** Only the warnings this option can cause; parseOptions also reports unrelated deadline tuning. */
const namingWarnings = (config: ReturnType<typeof names>) => config.warnings.filter((line) => line.includes("tierNames"))

describe("configuring the tier names", () => {
  test("defaults to Breeze / Gale / Storm", () => {
    expect(names(undefined).tierNames).toEqual({ breeze: "breeze", gale: "gale", storm: "storm" })
  })

  test("accepts an object keyed by tier", () => {
    const config = names({ breeze: "cheap", gale: "mid", storm: "strong" })
    expect(config.tierNames).toEqual({ breeze: "cheap", gale: "mid", storm: "strong" })
    expect(namingWarnings(config)).toEqual([])
  })

  test("accepts a comma-separated list, cheapest first", () => {
    const config = names("fast,balanced,deep")
    expect(config.tierNames).toEqual({ breeze: "fast", gale: "balanced", storm: "deep" })
    expect(namingWarnings(config)).toEqual([])
  })

  test("a list of the wrong length falls back to the defaults", () => {
    const config = names("onlyone")
    expect(config.tierNames).toEqual(DEFAULT_TIER_NAMES)
    expect(namingWarnings(config).join()).toContain("cheapest first")
  })

  test("an unusable name falls back to that tier's default, not the whole config", () => {
    // The rest of the gateway must not break because one name is wrong.
    const config = names({ breeze: "ok", gale: "Not A Name", storm: "fine" })
    expect(config.tierNames).toEqual({ breeze: "ok", gale: "gale", storm: "fine" })
    expect(namingWarnings(config).join()).toContain("tierNames.gale")
  })

  test("a name that collides with a strength is rejected", () => {
    // `low`/`medium`/`high` are strength ids, so a tier called `low` would be ambiguous.
    const config = names({ breeze: "low" })
    expect(config.tierNames.breeze).toBe("breeze")
    expect(namingWarnings(config).join()).toContain("strength")
  })

  test("two tiers cannot share a name", () => {
    const config = names({ breeze: "same", gale: "same" })
    expect(config.tierNames.breeze).toBe("same")
    expect(config.tierNames.gale).toBe("gale")
    expect(namingWarnings(config).join()).toContain("repeats")
  })

  test("a name has to survive being a model id and a URL segment", () => {
    for (const bad of ["has space", "UPPER", "9leading", "with/slash", "x".repeat(40)]) {
      const config = names({ breeze: bad })
      expect(config.tierNames.breeze).toBe("breeze")
    }
  })
})

describe("using the configured names", () => {
  const custom: Record<TierID, string> = { breeze: "cheap", gale: "mid", storm: "strong" }

  test("a client asks by the configured name", () => {
    expect(parseTierModel("strong", undefined, custom)).toEqual({ tier: "storm", strength: "medium" })
    expect(parseTierModel("cheap#high", undefined, custom)).toEqual({ tier: "breeze", strength: "high" })
    expect(parseTierModel("mid-low", undefined, custom)).toEqual({ tier: "gale", strength: "low" })
  })

  test("the old names keep working, so a stale client does not break", () => {
    expect(parseTierModel("breeze", undefined, custom)).toEqual({ tier: "breeze", strength: "medium" })
    expect(parseTierModel("haiku", undefined, custom)).toEqual({ tier: "breeze", strength: "medium" })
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
    // The internal key is not a client-facing name once it has been renamed.
    expect(openAIModel("gale", TIER_DISPLAY, custom)).toBeUndefined()
  })

  test("the label capitalizes whatever the name is", () => {
    expect(tierLabel("breeze", custom)).toBe("Cheap")
    expect(tierLabel("storm", { breeze: "x", gale: "y", storm: "deep-mind" })).toBe("Deep-mind")
  })

  test("every historical name still resolves to its tier", () => {
    expect(tierFromName("haiku")).toBe("breeze")
    expect(tierFromName("sonnet")).toBe("gale")
    expect(tierFromName("opus")).toBe("storm")
    expect(tierFromName("nonsense")).toBeUndefined()
  })
})
