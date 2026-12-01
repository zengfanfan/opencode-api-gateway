import { describe, expect, test } from "bun:test"
import { anthropicModel, anthropicModelList, openAIModel, openAIModelList } from "../src/model-list"

// Which tiers appear is decided in visibility.ts and tested there. This module only renders the
// tiers it is handed, so these checks are about the wire shape and about not leaking upstream ids.

const ids = ["breeze", "gale", "storm"] as const

describe("the OpenAI model list", () => {
  test("renders one entry per tier, in the order given", () => {
    const data = openAIModelList(ids).data as Array<{ id: string; object: string; name: string }>
    expect(data.map((item) => item.id)).toEqual(["breeze", "gale", "storm"])
    expect(data.every((item) => item.object === "model")).toBe(true)
    expect(data[0]!.name).toBe("Breeze")
  })

  test("an empty list is still a list", () => {
    expect(openAIModelList([])).toEqual({ object: "list", data: [] })
  })

  test("a single tier renders the same entry as the list", () => {
    const single = openAIModel("storm", ids)
    const fromList = (openAIModelList(ids).data as Array<Record<string, unknown>>)[2]
    expect(single).toEqual(fromList)
  })

  test("an id that is not a tier is not rendered", () => {
    // Rendering it would let an upstream model name reach a client that asked for a tier.
    expect(openAIModel("deepseek-v4.1-flash", ids)).toBeUndefined()
    expect(openAIModel("cc-deepseek-deepseek-v4.1-flash", ids)).toBeUndefined()
  })
})

describe("the Anthropic model list", () => {
  test("renders the same tiers in its own shape", () => {
    const body = anthropicModelList(ids)
    const data = body.data as Array<{ id: string; type: string; display_name: string }>
    expect(data.map((item) => item.id)).toEqual(["breeze", "gale", "storm"])
    expect(data.every((item) => item.type === "model")).toBe(true)
    expect(data[0]!.display_name).toBe("Breeze")
    expect(body.first_id).toBe("breeze")
    expect(body.last_id).toBe("storm")
    expect(body.has_more).toBe(false)
  })

  test("an empty list reports no bounds", () => {
    expect(anthropicModelList([])).toMatchObject({ data: [], first_id: null, last_id: null })
  })

  test("an id that is not a tier is not rendered", () => {
    expect(anthropicModel("deepseek-v4.1-flash", ids)).toBeUndefined()
  })
})

describe("what a client must never see", () => {
  test("no upstream model id or cc- prefix appears in either shape", () => {
    const openai = JSON.stringify(openAIModelList(ids))
    const anthropic = JSON.stringify(anthropicModelList(ids))
    for (const body of [openai, anthropic]) {
      expect(body).not.toContain("deepseek")
      expect(body).not.toContain("cc-")
      expect(body).not.toContain("claude")
    }
  })
})
