import { describe, expect, test } from "bun:test"
import { isErrorEnvelope } from "../src/protocols"
import { parseOptions } from "../src/config"
import { parseChatRequest, renderChatRequest } from "../src/translate-chat"

describe("error envelope detection", () => {
  test("a normal chunk carrying error:null is not an error", () => {
    // Some OpenAI-compatible servers send `error: null` on healthy chunks. Treating it as an
    // error aborted the stream and restarted it against another key.
    expect(isErrorEnvelope({ choices: [{ delta: { content: "hi" } }], error: null })).toBe(false)
    expect(isErrorEnvelope({ error: null })).toBe(false)
    expect(isErrorEnvelope({ error: {} })).toBe(false)
  })

  test("a populated error object is an error", () => {
    expect(isErrorEnvelope({ error: { message: "nope", type: "invalid_request_error" } })).toBe(true)
    expect(isErrorEnvelope({ type: "error", message: "nope" })).toBe(true)
  })
})

describe("config fallback warnings", () => {
  test("an unserializable deadline keeps the reason visible", () => {
    // The fallback re-parses with defaults. Without carrying them over, the user never learned
    // that a value they set was silently replaced.
    const config = parseOptions({ attemptTimeoutMs: 300_000, reasoningBudgetMs: 300_000, maxInflight: 5 })
    expect(config.attemptTimeoutMs).toBe(30_000)
    expect(config.warnings.length).toBeGreaterThan(0)
  })
})

describe("tool message ordering", () => {
  test("a tool result directly follows the assistant turn it answers", () => {
    // OpenAI requires role:"tool" to come right after the assistant's tool_calls. Emitting the
    // user text first separated them, which strict upstreams reject.
    const request = parseChatRequest(
      "anthropic",
      {
        model: "m",
        max_tokens: 16,
        messages: [
          { role: "user", content: [{ type: "text", text: "hi" }] },
          { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "f", input: {} }] },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "t1", content: "result" },
              { type: "text", text: "and now?" },
            ],
          },
        ],
      },
      null,
    )
    const body = renderChatRequest("openai", request!) as any
    const roles = body.messages.map((message: any) => message.role)
    expect(roles).toEqual(["user", "assistant", "tool", "user"])
    expect(body.messages[2].tool_call_id).toBe("t1")
  })
})
