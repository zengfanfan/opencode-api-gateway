import { describe, expect, test } from "bun:test"
import { modelUsable, tierUsable, usableTiers, type Declarations } from "../src/visibility"
import { defaultTiers, TIER_IDS, type TierTable } from "../src/tiers"

/** Every cell switched off, so a test turns on exactly what it means to exercise. */
function emptyTiers(): TierTable {
  const table = defaultTiers()
  for (const tier of ["opus", "sonnet", "haiku"] as const) {
    for (const strength of ["low", "medium", "high"] as const) {
      table[tier][strength] = { opencode: { id: null, effort: null }, commandcode: { id: null, effort: null } }
    }
  }
  return table
}

const declarations: Declarations = {
  opencode: [
    { id: "deepseek-v4.1-flash", name: "DeepSeek", apis: ["chat-completions"] },
    { id: "claude-haiku-5-5", name: "Claude Haiku", apis: ["messages"] },
    { id: "silent", name: "Silent", apis: [] },
  ],
  commandcode: [
    { id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek", contextLength: 1, endpoints: ["/chat/completions"], created: 1 },
    { id: "interactions-only", name: "Interactions", contextLength: 1, endpoints: [], created: 1 },
  ],
  ready: true,
}

describe("whether an upstream model can be called", () => {
  test("a OpenCode model needs an API the gateway can speak", () => {
    expect(modelUsable("opencode", "deepseek-v4.1-flash", declarations)).toBe(true)
    expect(modelUsable("opencode", "claude-haiku-5-5", declarations)).toBe(true)
    expect(modelUsable("opencode", "silent", declarations)).toBe(false)
    expect(modelUsable("opencode", "not-in-catalog", declarations)).toBe(false)
  })

  test("a CommandCode model needs a usable endpoint", () => {
    expect(modelUsable("commandcode", "deepseek/deepseek-v4.1-flash", declarations)).toBe(true)
    expect(modelUsable("commandcode", "interactions-only", declarations)).toBe(false)
    expect(modelUsable("commandcode", "not-in-catalog", declarations)).toBe(false)
  })
})

describe("whether a tier may be shown", () => {
  test("a tier with nothing configured is hidden", () => {
    expect(tierUsable("opus", emptyTiers(), declarations)).toBe(false)
  })

  test("a tier whose every mapped model declares nothing is hidden", () => {
    // This is requirement R3 condition 2: unusable in the configuration, not for lack of keys.
    const tiers = emptyTiers()
    tiers.opus.high.opencode = { id: "silent", effort: "max" }
    tiers.opus.low.commandcode = { id: "interactions-only", effort: "low" }
    expect(tierUsable("opus", tiers, declarations)).toBe(false)
  })

  test("one usable cell is enough to keep the tier visible", () => {
    // A half-configured tier still answers on the cell that works, so hiding it would be wrong.
    const tiers = emptyTiers()
    tiers.sonnet.high.opencode = { id: "silent", effort: "max" }
    tiers.sonnet.low.opencode = { id: "deepseek-v4.1-flash", effort: "low" }
    expect(tierUsable("sonnet", tiers, declarations)).toBe(true)
  })

  test("nothing is hidden while the catalogs are cold", () => {
    // A cold start with a configured tier must not flash an empty model list.
    const tiers = emptyTiers()
    tiers.opus.high.opencode = { id: "unknown-yet", effort: "max" }
    expect(tierUsable("opus", tiers, { opencode: [], commandcode: [], ready: false })).toBe(true)
    expect(tierUsable("opus", tiers, { opencode: [], commandcode: [], ready: true })).toBe(false)
  })

  test("the list keeps the display order", () => {
    const tiers = emptyTiers()
    tiers.opus.low.opencode = { id: "deepseek-v4.1-flash", effort: "low" }
    tiers.haiku.low.opencode = { id: "deepseek-v4.1-flash", effort: "low" }
    expect(usableTiers(tiers, declarations, TIER_IDS)).toEqual(["haiku", "opus"])
  })
})
