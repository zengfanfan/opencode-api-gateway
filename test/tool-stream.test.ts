import { describe, expect, test } from "bun:test"
import { StreamTranslator, translateResponseBody } from "../src/translate-response"

/** Feeds upstream OpenAI chunks and returns the wire text plus the translator. */
function run(chunks: unknown[]) {
  const translator = new StreamTranslator({ client: "anthropic", upstream: "openai" })
  let wire = translator.preamble()
  for (const chunk of chunks) wire += translator.translate({ data: JSON.stringify(chunk) })
  return { wire, translator }
}

const call = (index: number, id: string, name: string, args = "") => ({
  choices: [{ index: 0, delta: { tool_calls: [{ index, id, function: { name, arguments: args } }] } }],
})
const args = (index: number, partial: string) => ({
  choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: partial } }] } }],
})

describe("parallel tool calls", () => {
  test("interleaved arguments produce one block per tool, with whole arguments", () => {
    // The real OpenAI interleaving: both ids first, then arguments alternate between slots. Using
    // the upstream slot as the block index reopened the same tool, so a consumer ran it twice,
    // once with empty arguments.
    const { wire, translator } = run([
      { choices: [{ index: 0, delta: { tool_calls: [
        { index: 0, id: "call_a", function: { name: "read", arguments: "" } },
        { index: 1, id: "call_b", function: { name: "bash", arguments: "" } },
      ] } }] },
      args(0, '{"path":"a.txt"}'),
      args(1, '{"command":"ls"}'),
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ])
    const full = wire + translator.finish()
    const starts = [...full.matchAll(/"type":"tool_use","id":"([^"]+)","name":"([^"]+)"/g)].map((m) => `${m[1]}/${m[2]}`)
    expect(starts).toEqual(["call_a/read", "call_b/bash"])
    expect(full).toContain('\\"path\\":\\"a.txt\\"')
    expect(full).toContain('\\"command\\":\\"ls\\"')
    // Every opened block is closed.
    const opens = (full.match(/event: content_block_start/g) ?? []).length
    const closes = (full.match(/event: content_block_stop/g) ?? []).length
    expect(closes).toBe(opens)
  })

  test("a tool whose name and arguments share one delta keeps both", () => {
    const { wire, translator } = run([{
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "f", arguments: '{"a":1}' } }] } }],
    }])
    const full = wire + translator.finish()
    expect(full).toContain('"name":"f"')
    expect(full).toContain('partial_json":"{\\"a\\":1}')
  })

  test("block indexes are client-local and never repeat when upstream slots do", () => {
    const { wire, translator } = run([
      { choices: [{ index: 0, delta: { content: "text" } }] },
      call(0, "c1", "a"), // upstream reuses slot 0 after text
      args(0, "{}"),
      call(0, "c2", "b"), // and again for a different tool
      args(0, "{}"),
    ])
    const full = wire + translator.finish()
    const indexes = [...full.matchAll(/"type":"content_block_start","index":(\d+)/g)].map((m) => Number(m[1]))
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b))
    expect(new Set(indexes).size).toBe(indexes.length)
  })
})

describe("after the terminator", () => {
  test("no content is emitted once the stream has ended", () => {
    // A client treats any event after the terminal one as a hard failure and drops the turn.
    const { translator } = run([])
    translator.finish()
    expect(translator.translate({ data: JSON.stringify({ choices: [{ index: 0, delta: { content: "late" } }] }) })).toBe("")
  })

  test("[DONE] terminates and later events are still dropped", () => {
    const translator = new StreamTranslator({ client: "anthropic", upstream: "openai" })
    expect(translator.translate({ data: "[DONE]" })).toContain("message_stop")
    expect(translator.translate({ data: JSON.stringify({ choices: [{ index: 0, delta: { content: "x" } }] }) })).toBe("")
  })
})

describe("Google clients", () => {
  const google = () => new StreamTranslator({ client: "google", upstream: "anthropic" })

  test("the stream ends with a finishReason, or the SDK reports truncation", () => {
    const translator = google()
    translator.translate({ data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }) })
    const end = translator.translate({ data: "[DONE]" })
    expect(end).toContain('"finishReason":"STOP"')
  })

  test("tool arguments arrive as one complete call", () => {
    // Gemini carries whole calls, never partial JSON, so fragments cannot be emitted as they come.
    const translator = google()
    translator.translate({ data: JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "read", input: {} } }) })
    translator.translate({ data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":' } }) })
    translator.translate({ data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"a.txt"}' } }) })
    const end = translator.finish("tool")
    const calls = [...end.matchAll(/"functionCall":\{"name":"([^"]*)","args":(\{[^}]*\})/g)].map((m) => `${m[1]}=${m[2]}`)
    expect(calls).toEqual(['read={"path":"a.txt"}'])
  })
})

describe("block bookkeeping", () => {
  test("every stop closes the block that was actually opened", () => {
    // `closeBlock()` and the tool renderers both advance the block counter. Computing the tools
    // first closed the wrong index, which a strict Anthropic client rejects.
    const translator = new StreamTranslator({ client: "anthropic", upstream: "openai" })
    let wire = translator.preamble()
    wire += translator.translate({ data: JSON.stringify({ choices: [{ index: 0, delta: { content: "look" } }] }) })
    wire += translator.translate({
      data: JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "read", arguments: '{"p":1}' } }] } }] }),
    })
    wire += translator.finish()

    const starts = [...wire.matchAll(/"type":"content_block_start","index":(\d+)/g)].map((m) => Number(m[1]))
    const stops = [...wire.matchAll(/"type":"content_block_stop","index":(\d+)/g)].map((m) => Number(m[1]))
    expect(starts.length).toBeGreaterThan(0)
    expect(stops).toEqual(starts)
  })

  test("a reasoning block followed by a tool also closes in order", () => {
    const translator = new StreamTranslator({ client: "anthropic", upstream: "openai" })
    let wire = translator.preamble()
    wire += translator.translate({ data: JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "think" } }] }) })
    wire += translator.translate({
      data: JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "opencode", arguments: "{}" } }] } }] }),
    })
    wire += translator.finish()
    const starts = [...wire.matchAll(/"type":"content_block_start","index":(\d+)/g)].map((m) => Number(m[1]))
    const stops = [...wire.matchAll(/"type":"content_block_stop","index":(\d+)/g)].map((m) => Number(m[1]))
    expect(stops).toEqual(starts)
  })

  test("an error closes the open block at its own index", () => {
    const translator = new StreamTranslator({ client: "anthropic", upstream: "openai" })
    // The start event was already delivered by an earlier call, so the whole stream is assembled.
    let wire = translator.preamble()
    wire += translator.translate({ data: JSON.stringify({ choices: [{ index: 0, delta: { content: "partial" } }] }) })
    wire += translator.error("boom")
    const starts = [...wire.matchAll(/"type":"content_block_start","index":(\d+)/g)].map((m) => Number(m[1]))
    const stops = [...wire.matchAll(/"type":"content_block_stop","index":(\d+)/g)].map((m) => Number(m[1]))
    expect(stops).toEqual(starts)
  })

  test("no error event once the stream already ended", () => {
    // Anything after the terminator makes the client fail with "event after terminal event",
    // hiding the real reason.
    const translator = new StreamTranslator({ client: "anthropic", upstream: "openai" })
    translator.preamble()
    translator.finish()
    expect(translator.error("late")).toBe("")
  })
})

describe("an OpenAI client on an Anthropic upstream", () => {
  test("tool calls arrive as OpenAI deltas, not Anthropic blocks", () => {
    // The OpenAI base is the primary one, and this combination (an OpenAI caller reaching a
    // messages-only model) is what the gateway exists for. Reusing the Anthropic renderer here
    // gave the client `content_block_start` lines and no tool at all.
    const translator = new StreamTranslator({ client: "openai", upstream: "anthropic" })
    translator.translate({ data: JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} } }) })
    translator.translate({ data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":' } }) })
    translator.translate({ data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"a.txt"}' } }) })
    const end = translator.finish("tool")

    // No Anthropic vocabulary may reach an OpenAI client.
    expect(end).not.toContain("content_block_start")
    expect(end).not.toContain("content_block_delta")
    expect(end).not.toContain("content_block_stop")
    // The tool must be there, with the whole argument string.
    expect(end).toContain('"tool_calls"')
    expect(end).toContain('"name":"read"')
    expect(end).toContain('"arguments":"{\\"path\\":\\"a.txt\\"}"')
  })

  test("several tool calls keep distinct OpenAI slots", () => {
    // OpenAI merges calls by `tool_calls[].index`. Giving every call index 0 concatenated their
    // arguments into invalid JSON, so the client received no tool at all.
    const translator = new StreamTranslator({ client: "openai", upstream: "anthropic" })
    for (const [index, id, name, args] of [[0, "t1", "read", '{"p":1}'], [1, "t2", "bash", '{"c":2}'], [2, "t3", "opencode", "{}"]] as const) {
      translator.translate({ data: JSON.stringify({ type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } }) })
      translator.translate({ data: JSON.stringify({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: args } }) })
    }
    const end = translator.finish("tool")
    const slots = [...end.matchAll(/"tool_calls":\[\{"index":(\d+)/g)].map((m) => Number(m[1]))
    expect(slots).toEqual([0, 1, 2])
    expect(end).toContain('"name":"read"')
    expect(end).toContain('"name":"bash"')
    expect(end).toContain('"name":"opencode"')
  })
})

describe("unreadable replies", () => {
  test("an empty choices list is not a completion", () => {
    expect(translateResponseBody({ client: "anthropic", upstream: "openai" }, { object: "chat.completion", choices: [] })).toBeUndefined()
  })

  test("a reply without content is not an Anthropic message", () => {
    expect(translateResponseBody({ client: "openai", upstream: "anthropic" }, { object: "chat.completion" })).toBeUndefined()
  })
})
