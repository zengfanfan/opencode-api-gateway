import { describe, expect, test } from "bun:test"
import { SseParser } from "../src/sse"
import { classifyEvent } from "../src/protocols"

describe("precommit buffering", () => {
  test("keeps reasoning buffered and reports visible content", () => {
    const parser = new SseParser()
    const events = parser.push(
      new TextEncoder().encode(
        'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n' +
          'data: {"choices":[{"delta":{"content":"visible"}}]}\n\n',
      ),
    )
    expect(events).toHaveLength(2)
    expect(classifyEvent("openai", events[0]!).kind).toBe("reasoning")
    expect(classifyEvent("openai", events[1]!).kind).toBe("visible")
  })

  test("detects a clean finish and a structured error", () => {
    expect(classifyEvent("anthropic", { data: '{"type":"message_stop"}' }).kind).toBe("finish")
    const error = classifyEvent("anthropic", {
      data: '{"type":"error","error":{"type":"invalid_request_error","message":"bad"}}',
    })
    expect(error.kind).toBe("error")
    if (error.kind === "error") expect(error.status).toBe(400)
  })
})
