import { describe, expect, test } from "bun:test"
import { anthropicModel, anthropicModelList, openAIModel, openAIModelList } from "../src/model-list"

// Which tiers appear is decided in visibility.ts and tested there. This module only renders the
// tiers it is handed, so these checks are about the wire shape and about not leaking upstream ids.

const ids = ["haiku", "sonnet", "opus"] as const
// The labels are display only; the ids are what a client sends and what the list returns.
const labels = { haiku: "Haiku", sonnet: "Sonnet", opus: "Opus" }

describe("the OpenAI model list", () => {
  test("renders one entry per tier, in the order given", () => {
    const data = openAIModelList(ids, labels).data as Array<{ id: string; object: string; name: string }>
    expect(data.map((item) => item.id)).toEqual(["haiku", "sonnet", "opus"])
    expect(data.every((item) => item.object === "model")).toBe(true)
    expect(data[0]!.name).toBe("Haiku")
  })

  test("an empty list is still a list", () => {
    expect(openAIModelList([], labels)).toEqual({ object: "list", data: [] })
  })

  test("a single tier renders the same entry as the list", () => {
    const single = openAIModel("opus", ids, labels)
    const fromList = (openAIModelList(ids, labels).data as Array<Record<string, unknown>>)[2]
    expect(single).toEqual(fromList)
  })

  test("an id that is not a tier is not rendered", () => {
    // Rendering it would let an upstream model name reach a client that asked for a tier.
    expect(openAIModel("deepseek-v4.1-flash", ids, labels)).toBeUndefined()
    expect(openAIModel("commandcode-deepseek-deepseek-v4.1-flash", ids, labels)).toBeUndefined()
  })
})

describe("the Anthropic model list", () => {
  test("renders the same tiers in its own shape", () => {
    const body = anthropicModelList(ids, labels)
    const data = body.data as Array<{ id: string; type: string; display_name: string }>
    expect(data.map((item) => item.id)).toEqual(["haiku", "sonnet", "opus"])
    expect(data.every((item) => item.type === "model")).toBe(true)
    expect(data[0]!.display_name).toBe("Haiku")
    expect(body.first_id).toBe("haiku")
    expect(body.last_id).toBe("opus")
    expect(body.has_more).toBe(false)
  })

  test("an empty list reports no bounds", () => {
    expect(anthropicModelList([], labels)).toMatchObject({ data: [], first_id: null, last_id: null })
  })

  test("an id that is not a tier is not rendered", () => {
    expect(anthropicModel("deepseek-v4.1-flash", ids, labels)).toBeUndefined()
  })
})

describe("what a client must never see", () => {
  test("no upstream model id or commandcode- prefix appears in either shape", () => {
    const openai = JSON.stringify(openAIModelList(ids, labels))
    const anthropic = JSON.stringify(anthropicModelList(ids, labels))
    for (const body of [openai, anthropic]) {
      expect(body).not.toContain("deepseek")
      expect(body).not.toContain("commandcode-")
      expect(body).not.toContain("claude")
    }
  })
})
