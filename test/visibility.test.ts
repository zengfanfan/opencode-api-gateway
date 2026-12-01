import { describe, expect, test } from "bun:test"
import { modelUsable, tierUsable, usableTiers, type Declarations } from "../src/visibility"
import { defaultTiers, TIER_DISPLAY, type TierTable } from "../src/tiers"

/** Every cell switched off, so a test turns on exactly what it means to exercise. */
function emptyTiers(): TierTable {
  const table = defaultTiers()
  for (const tier of ["storm", "gale", "breeze"] as const) {
    for (const strength of ["low", "medium", "high"] as const) {
      table[tier][strength] = { go: { id: null, effort: null }, cc: { id: null, effort: null } }
    }
  }
  return table
}

const declarations: Declarations = {
  go: [
    { id: "deepseek-v4.1-flash", name: "DeepSeek", apis: ["chat-completions"] },
    { id: "claude-haiku-5-5", name: "Claude Haiku", apis: ["messages"] },
    { id: "silent", name: "Silent", apis: [] },
  ],
  cc: [
    { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek", contextLength: 1, endpoints: ["/chat/completions"], created: 1 },
    { id: "interactions-only", name: "Interactions", contextLength: 1, endpoints: [], created: 1 },
  ],
  ready: true,
}

describe("whether an upstream model can be called", () => {
  test("a Go model needs an API the gateway can speak", () => {
    expect(modelUsable("go", "deepseek-v4.1-flash", declarations)).toBe(true)
    expect(modelUsable("go", "claude-haiku-5-5", declarations)).toBe(true)
    expect(modelUsable("go", "silent", declarations)).toBe(false)
    expect(modelUsable("go", "not-in-catalog", declarations)).toBe(false)
  })

  test("a Command Code model needs a usable endpoint", () => {
    expect(modelUsable("cc", "deepseek/deepseek-v4.1-flash", declarations)).toBe(true)
    expect(modelUsable("cc", "interactions-only", declarations)).toBe(false)
    expect(modelUsable("cc", "not-in-catalog", declarations)).toBe(false)
  })
})

describe("whether a tier may be shown", () => {
  test("a tier with nothing configured is hidden", () => {
    expect(tierUsable("storm", emptyTiers(), declarations)).toBe(false)
  })

  test("a tier whose every mapped model declares nothing is hidden", () => {
    // This is requirement R3 condition 2: unusable in the configuration, not for lack of keys.
    const tiers = emptyTiers()
    tiers.storm.high.go = { id: "silent", effort: "max" }
    tiers.storm.low.cc = { id: "interactions-only", effort: "low" }
    expect(tierUsable("storm", tiers, declarations)).toBe(false)
  })

  test("one usable cell is enough to keep the tier visible", () => {
    // A half-configured tier still answers on the cell that works, so hiding it would be wrong.
    const tiers = emptyTiers()
    tiers.gale.high.go = { id: "silent", effort: "max" }
    tiers.gale.low.go = { id: "deepseek-v4.1-flash", effort: "low" }
    expect(tierUsable("gale", tiers, declarations)).toBe(true)
  })

  test("nothing is hidden while the catalogs are cold", () => {
    // A cold start with a configured tier must not flash an empty model list.
    const tiers = emptyTiers()
    tiers.storm.high.go = { id: "unknown-yet", effort: "max" }
    expect(tierUsable("storm", tiers, { go: [], cc: [], ready: false })).toBe(true)
    expect(tierUsable("storm", tiers, { go: [], cc: [], ready: true })).toBe(false)
  })

  test("the list keeps the display order", () => {
    const tiers = emptyTiers()
    tiers.storm.low.go = { id: "deepseek-v4.1-flash", effort: "low" }
    tiers.breeze.low.go = { id: "deepseek-v4.1-flash", effort: "low" }
    expect(usableTiers(tiers, declarations, TIER_DISPLAY)).toEqual(["breeze", "storm"])
  })
})
