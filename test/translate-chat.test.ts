import { describe, expect, test } from "bun:test"
import { parseChatRequest, renderChatRequest } from "../src/translate-chat"

describe("chat request translation", () => {
  test("moves an OpenAI request onto the Anthropic shape", () => {
    // The reason this module exists: a Claude model on Command Code only accepts /messages, so an
    // OpenAI-shaped call has to arrive as blocks, with the system prompt lifted out of messages.
    const request = parseChatRequest(
      "openai",
      {
        model: "sonnet",
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "what time?" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "get_time", arguments: "{}" } }],
          },
          { role: "tool", tool_call_id: "call_1", content: '{"time":"12:00"}' },
        ],
        tools: [{ type: "function", function: { name: "get_time", parameters: { type: "object", properties: {} } } }],
        max_tokens: 256,
      },
      "high",
    )
    expect(request).toBeDefined()
    const body = renderChatRequest("anthropic", request!) as any
    expect(body.model).toBe("sonnet")
    expect(body.system).toBe("be brief")
    expect(body.max_tokens).toBe(256)
    expect(body.messages.map((message: any) => message.role)).toEqual(["user", "assistant", "user"])
    expect(body.messages[1].content).toEqual([{ type: "tool_use", id: "call_1", name: "get_time", input: {} }])
    expect(body.messages[2].content).toEqual([{ type: "tool_result", tool_use_id: "call_1", content: '{"time":"12:00"}' }])
    expect(body.tools[0].input_schema).toEqual({ type: "object", properties: {} })
  })

  test("moves an Anthropic request onto the OpenAI shape", () => {
    const request = parseChatRequest(
      "anthropic",
      {
        model: "opus",
        system: [{ type: "text", text: "be brief" }],
        max_tokens: 512,
        messages: [
          { role: "user", content: [{ type: "text", text: "hi" }] },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_1", name: "get_time", input: { zone: "utc" } }],
          },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "12:00" }] },
        ],
      },
      "max",
    )
    expect(request).toBeDefined()
    const body = renderChatRequest("openai", request!) as any
    expect(body.messages[0]).toEqual({ role: "system", content: "be brief" })
    expect(body.messages[1]).toEqual({ role: "user", content: "hi" })
    expect(body.messages[2].tool_calls[0]).toEqual({
      id: "toolu_1",
      type: "function",
      function: { name: "get_time", arguments: '{"zone":"utc"}' },
    })
    expect(body.messages[3]).toEqual({ role: "tool", tool_call_id: "toolu_1", content: "12:00" })
    expect(body.max_tokens).toBe(512)
    expect(body.reasoning_effort).toBe("max")
  })

  test("moves a Google request onto the OpenAI shape", () => {
    const request = parseChatRequest(
      "google",
      {
        systemInstruction: { parts: [{ text: "be brief" }] },
        contents: [
          { role: "user", parts: [{ text: "hi" }] },
          { role: "model", parts: [{ functionCall: { name: "get_time", args: { zone: "utc" } } }] },
          { role: "user", parts: [{ functionResponse: { name: "get_time", response: { time: "12:00" } } }] },
        ],
        generationConfig: { maxOutputTokens: 128, temperature: 0.2 },
      },
      "low",
    )
    expect(request).toBeDefined()
    const body = renderChatRequest("openai", request!) as any
    expect(body.messages[0]).toEqual({ role: "system", content: "be brief" })
    expect(body.messages[2].tool_calls[0].function).toEqual({ name: "get_time", arguments: '{"zone":"utc"}' })
    expect(body.messages[3]).toEqual({ role: "tool", tool_call_id: "get_time", content: '{"time":"12:00"}' })
    expect(body.max_tokens).toBe(128)
    expect(body.temperature).toBe(0.2)
    expect(body.reasoning_effort).toBe("low")
  })

  test("each shape writes the effort in its own field", () => {
    // Sending one field everywhere is what broke the Anthropic and Google bases.
    const request = {
      model: "m",
      messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] }],
      tools: [],
      effort: "high",
      stream: false,
    }
    expect(renderChatRequest("openai", request).reasoning_effort).toBe("high")
    expect(renderChatRequest("anthropic", request).thinking).toEqual({ type: "adaptive" })
    expect(renderChatRequest("anthropic", request).output_config).toEqual({ effort: "high" })
    const google = renderChatRequest("google", request) as any
    expect(google.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 16384, includeThoughts: true })
  })

  test("a cell with no effort sends no thinking fields", () => {
    const request = {
      model: "m",
      messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] }],
      tools: [],
      effort: null,
      stream: false,
    }
    expect(renderChatRequest("openai", request).reasoning_effort).toBeUndefined()
    expect(renderChatRequest("anthropic", request).thinking).toBeUndefined()
    expect(renderChatRequest("google", request).generationConfig).toBeUndefined()
  })

  test("carries images in each shape's own encoding", () => {
    const request = {
      model: "m",
      messages: [
        {
          role: "user" as const,
          parts: [
            { type: "text" as const, text: "what is this" },
            { type: "image" as const, url: "data:image/png;base64,AAAA" },
          ],
        },
      ],
      tools: [],
      effort: null,
      stream: false,
    }
    const anthropic = renderChatRequest("anthropic", request) as any
    expect(anthropic.messages[0].content[1].source).toEqual({ type: "base64", media_type: "image/png", data: "AAAA" })
    const google = renderChatRequest("google", request) as any
    expect(google.contents[0].parts[1].inlineData).toEqual({ mimeType: "image/png", data: "AAAA" })
    const openai = renderChatRequest("openai", request) as any
    expect(openai.messages[0].content[1].image_url.url).toBe("data:image/png;base64,AAAA")
  })
})
