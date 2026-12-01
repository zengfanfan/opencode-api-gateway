import { describe, expect, test } from "bun:test"
import { parseOptions } from "../src/config"
import { Pool } from "../src/pool"
import { SseParser } from "../src/sse"
import {
  applyStatus,
  classifyEvent,
  detectSideEffects,
  extractStatus,
  postCommitError,
  protocolFor,
  statusAction,
} from "../src/protocols"

describe("SSE parser", () => {
  test("handles split chunks, CRLF, comments, events, and multiline data", () => {
    const parser = new SseParser()
    const encoder = new TextEncoder()
    const events = [
      ...parser.push(encoder.encode(": keepalive\r\n\r\nevent: message\r\ndata: {\"a\":")),
      ...parser.push(encoder.encode("1}\r\n\r\ndata: line1\ndata: line2\n\n")),
    ]
    expect(events).toHaveLength(2)
    expect(events[0]!.event).toBe("message")
    expect(events[0]!.data).toBe('{"a":1}')
    expect(events[1]!.data).toBe("line1\nline2")
  })

  test("flushes a trailing block", () => {
    const parser = new SseParser()
    parser.push(new TextEncoder().encode("data: [DONE]"))
    expect(parser.flush().map((event) => event.data)).toEqual(["[DONE]"])
  })
})

describe("event classification", () => {
  test("OpenAI chat: reasoning, visible, finish, and errors", () => {
    expect(classifyEvent("openai", { data: '{"choices":[{"delta":{"reasoning_content":"r"}}]}' }).kind).toBe("reasoning")
    expect(classifyEvent("openai", { data: '{"choices":[{"delta":{"content":"c"}}]}' }).kind).toBe("visible")
    expect(classifyEvent("openai", { data: '{"choices":[{"delta":{"tool_calls":[{"id":"t"}]}}]}' }).kind).toBe("visible")
    expect(classifyEvent("openai", { data: '{"choices":[{"finish_reason":"stop"}]}' }).kind).toBe("finish")
    const error = classifyEvent("openai", { data: '{"error":{"code":429,"message":"q"}}' })
    expect(error.kind).toBe("error")
    if (error.kind === "error") expect(error.status).toBe(429)
    expect(classifyEvent("openai", { data: "[DONE]" }).kind).toBe("finish")
  })

  test("OpenAI responses: text, reasoning, tools, failed, and incomplete", () => {
    expect(classifyEvent("openai", { data: '{"type":"response.output_text.delta"}' }).kind).toBe("visible")
    expect(classifyEvent("openai", { data: '{"type":"response.reasoning_text.delta"}' }).kind).toBe("reasoning")
    expect(classifyEvent("openai", { data: '{"type":"response.output_item.added","item":{"type":"function_call","name":"f"}}' }).kind).toBe("visible")
    expect(classifyEvent("openai", { data: '{"type":"response.failed","response":{"error":{"code":"rate_limit_error"}}}' }).kind).toBe("error")
    expect(classifyEvent("openai", { data: '{"type":"response.incomplete"}' }).kind).toBe("finish")
    expect(classifyEvent("openai", { data: '{"type":"response.completed"}' }).kind).toBe("finish")
  })

  test("Anthropic: text, thinking, tools, and errors", () => {
    expect(classifyEvent("anthropic", { data: '{"type":"content_block_delta","delta":{"thinking":"t"}}' }).kind).toBe("reasoning")
    expect(classifyEvent("anthropic", { data: '{"type":"content_block_delta","delta":{"text":"x"}}' }).kind).toBe("visible")
    expect(classifyEvent("anthropic", { data: '{"type":"content_block_start","content_block":{"type":"tool_use","name":"f"}}' }).kind).toBe("visible")
    expect(classifyEvent("anthropic", { data: '{"type":"message_stop"}' }).kind).toBe("finish")
    const error = classifyEvent("anthropic", { data: '{"type":"error","error":{"type":"overloaded_error"}}' })
    expect(error.kind).toBe("error")
    if (error.kind === "error") expect(error.status).toBe(500)
  })

  test("Gemini: text, thought, function call, and errors", () => {
    expect(classifyEvent("google", { data: '{"candidates":[{"content":{"parts":[{"text":"x"}]}}]}' }).kind).toBe("visible")
    expect(classifyEvent("google", { data: '{"candidates":[{"content":{"parts":[{"text":"t","thought":true}]}}]}' }).kind).toBe("none")
    expect(classifyEvent("google", { data: '{"candidates":[{"content":{"parts":[{"functionCall":{"name":"f"}}]}}]}' }).kind).toBe("visible")
    expect(classifyEvent("google", { data: '{"candidates":[{"finishReason":"STOP"}]}' }).kind).toBe("finish")
    const error = classifyEvent("google", { data: '{"error":{"code":429}}' })
    expect(error.kind).toBe("error")
  })
})

describe("side-effect detection", () => {
  test("plain client function tools do not serialize", () => {
    const chat = detectSideEffects(
      "openai",
      "/inference/go/openai/v1/chat/completions",
      JSON.stringify({ model: "m", messages: [], tools: [{ type: "function", function: { name: "f" } }] }),
    )
    expect(chat.sideEffects).toBe(false)
    const anthropic = detectSideEffects(
      "anthropic",
      "/inference/go/anthropic/v1/messages",
      JSON.stringify({ model: "m", messages: [], tools: [{ name: "f", input_schema: {} }] }),
    )
    expect(anthropic.sideEffects).toBe(false)
    const gemini = detectSideEffects(
      "google",
      "/inference/go/google/v1beta/models/m:streamGenerateContent",
      JSON.stringify({ contents: [], tools: [{ functionDeclarations: [] }] }),
    )
    expect(gemini.sideEffects).toBe(false)
  })

  test("provider tools and safety-relevant fields serialize", () => {
    const cases: Array<[string, string, string]> = [
      ["openai", "/inference/go/openai/v1/chat/completions", JSON.stringify({ web_search_options: {} })],
      ["openai", "/inference/go/openai/v1/chat/completions", JSON.stringify({ tools: [{ type: "web_search" }] })],
      ["openai", "/inference/go/openai/v1/chat/completions", JSON.stringify({ background: true })],
      ["openai", "/inference/go/openai/v1/chat/completions", JSON.stringify({ store: true })],
      ["openai", "/inference/go/openai/v1/responses", JSON.stringify({ provider_tools: [] })],
      ["anthropic", "/inference/go/anthropic/v1/messages", JSON.stringify({ mcp_servers: [{}] })],
      ["anthropic", "/inference/go/anthropic/v1/messages", JSON.stringify({ tools: [{ type: "web_fetch_20250101" }] })],
      ["google", "/inference/go/google/v1beta/models/m:streamGenerateContent", JSON.stringify({ tools: [{ fileSearch: {} }] })],
      ["google", "/inference/go/google/v1beta/models/m:streamGenerateContent", JSON.stringify({ tools: [{ retrieval: {} }] })],
    ]
    for (const [protocol, path, body] of cases) {
      expect(detectSideEffects(protocol as "openai" | "anthropic" | "google", path, body).sideEffects).toBe(true)
    }
  })

  test("invalid JSON and unknown protocols serialize", () => {
    expect(detectSideEffects("openai", "/x", "{").sideEffects).toBe(true)
    expect(detectSideEffects("unknown", "/x", "{}").sideEffects).toBe(true)
  })
})

describe("status mapping", () => {
  test("classifies retry, terminal, and redirect statuses", () => {
    expect(statusAction(401)).toBe("retry")
    expect(statusAction(429)).toBe("retry")
    expect(statusAction(500)).toBe("retry")
    expect(statusAction(400)).toBe("terminal")
    expect(statusAction(422)).toBe("terminal")
    expect(statusAction(418)).toBe("terminal")
    expect(statusAction(302)).toBe("redirect")
  })

  test("extracts numeric and string statuses", () => {
    expect(extractStatus({ error: { code: 429 } })).toBe(429)
    expect(extractStatus({ response: { error: { code: "rate_limit_error" } } })).toBe(429)
    expect(extractStatus({ error: { type: "invalid_request_error" } })).toBe(400)
    expect(extractStatus({ error: { type: "overloaded_error" } })).toBe(500)
  })

  test("maps protocols from paths", () => {
    expect(protocolFor("/inference/go/openai/v1/x")).toBe("openai")
    expect(protocolFor("/inference/go/anthropic/v1/x")).toBe("anthropic")
    expect(protocolFor("/inference/go/google/v1beta/x")).toBe("google")
    expect(protocolFor("/v1/x")).toBe("openai")
    expect(protocolFor("/inference/commandcode/openai/v1/chat/completions")).toBe("openai")
    expect(protocolFor("/inference/commandcode/anthropic/v1/messages")).toBe("anthropic")
    expect(protocolFor("/admin/config")).toBe("unknown")
  })

  test("does not poison every key when an unknown-model probe returns 404", () => {
    const pool = new Pool(parseOptions({}, process.cwd()))
    pool.sync([{ id: "key_0", label: "OpenCode #1", key: "oc_sk_0", upstream: "opencode", createdAt: 1 }])
    applyStatus(pool, "key_0", "unknown", 404)
    expect(pool.get("key_0")?.modelCooldowns.has("unknown")).toBe(false)
    applyStatus(pool, "key_0", "real-model", 404)
    expect(pool.get("key_0")?.modelCooldowns.has("real-model")).toBe(true)
  })
})

describe("post-commit error events", () => {
  test("uses a non-retry shape for all four protocols", () => {
    expect(postCommitError("openai", "x")).toContain('"type":"invalid_request_error"')
    expect(postCommitError("openai", "x")).toContain("data: [DONE]")
    expect(postCommitError("anthropic", "x")).toContain("event: message_stop")
    expect(postCommitError("google", "x")).toContain('"code":400')
    expect(postCommitError("unknown", "x")).toContain('"code":400')
  })
})
