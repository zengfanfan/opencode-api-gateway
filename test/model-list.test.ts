import { describe, expect, test } from "bun:test"
import { anthropicModelList, openAIModelList, visibleTiers } from "../src/model-list"
import { defaultTiers, type TierTable } from "../src/tiers"

/** A table with every cell off, so a test can switch on exactly what it needs. */
function emptyTiers(): TierTable {
  const table = defaultTiers()
  for (const tier of ["opus", "sonnet", "haiku"] as const) {
    for (const strength of ["low", "medium", "high"] as const) {
      table[tier][strength] = { go: { id: null, effort: null }, cc: { id: null, effort: null } }
    }
  }
  return table
}

describe("the client-visible model list", () => {
  test("only the configured tiers appear, cheapest first", () => {
    const tiers = emptyTiers()
    tiers.opus.high.go = { id: "claude-haiku-5-5", effort: "max" }
    tiers.haiku.low.go = { id: "deepseek-v4.1-flash", effort: "low" }
    expect(visibleTiers(tiers, () => true)).toEqual(["haiku", "opus"])
  })

  test("a tier with no model in any strength is hidden", () => {
    const tiers = emptyTiers()
    tiers.sonnet.medium.cc = { id: "deepseek/deepseek-v4.1-flash", effort: "high" }
    expect(visibleTiers(tiers, () => true)).toEqual(["sonnet"])
  })

  test("an upstream model id never reaches the client", () => {
    const tiers = emptyTiers()
    tiers.opus.high.go = { id: "claude-haiku-5-5", effort: "max" }
    const body = JSON.stringify(openAIModelList(visibleTiers(tiers, () => true)))
    expect(body).toContain('"id":"opus"')
    expect(body).not.toContain("claude-haiku-5-5")
    expect(body).not.toContain("cc-")
  })

  test("both shapes list the same tiers", () => {
    const tiers = emptyTiers()
    tiers.opus.low.go = { id: "m", effort: null }
    tiers.sonnet.low.go = { id: "m", effort: null }
    const ids = visibleTiers(tiers, () => true)
    const openai = openAIModelList(ids).data as Array<{ id: string }>
    const anthropic = anthropicModelList(ids).data as Array<{ id: string }>
    expect(openai.map((item) => item.id)).toEqual(anthropic.map((item) => item.id))
    expect(openai.map((item) => item.id)).toEqual(["sonnet", "opus"])
  })
})
