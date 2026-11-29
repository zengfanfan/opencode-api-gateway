import { describe, expect, test } from "bun:test"
import { StreamTranslator } from "../src/translate-response"

describe("a lax upstream that reuses a stream slot", () => {
  test("a second call on the same slot keeps its own arguments", () => {
    // Real OpenAI never reuses a slot within one answer, but lax compatible gateways do. Appending
    // to the old buffer concatenated two objects into invalid JSON, which the client drops.
    const translator = new StreamTranslator({ client: "openai", upstream: "anthropic" })
    translator.translate({ data: JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "read", input: {} } }) })
    translator.translate({ data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"p":1}' } }) })
    // Same slot, different call.
    translator.translate({ data: JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t2", name: "bash", input: {} } }) })
    translator.translate({ data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"c":2}' } }) })
    const end = translator.finish("tool")

    const calls = [...end.matchAll(/"name":"([^"]+)","arguments":"((?:[^"\\]|\\.)*)"/g)].map((m) => `${m[1]}=${JSON.parse(`"${m[2]!}"`)}`)
    expect(calls).toEqual(['read={"p":1}', 'bash={"c":2}'])
  })

  test("the same holds on the Anthropic shape", () => {
    const translator = new StreamTranslator({ client: "anthropic", upstream: "openai" })
    let wire = translator.preamble()
    wire += translator.translate({ data: JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "read", arguments: '{"p":1}' } }] } }] }) })
    wire += translator.translate({ data: JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t2", function: { name: "bash", arguments: '{"c":2}' } }] } }] }) })
    wire += translator.finish("tool")
    const opens = [...wire.matchAll(/"type":"tool_use","id":"([^"]+)","name":"([^"]+)"/g)].map((m) => `${m[1]}/${m[2]}`)
    expect(opens).toEqual(["t1/read", "t2/bash"])
    // Two distinct blocks, each closed at its own index.
    const starts = [...wire.matchAll(/"type":"content_block_start","index":(\d+)/g)].map((m) => Number(m[1]))
    const stops = [...wire.matchAll(/"type":"content_block_stop","index":(\d+)/g)].map((m) => Number(m[1]))
    expect(stops).toEqual(starts)
  })
})

describe("an error ends the answer without tools", () => {
  test("a buffered tool call is not emitted on the error path", () => {
    // The answer never completed, so its arguments may be cut off: running it would be worse than
    // not running it.
    const translator = new StreamTranslator({ client: "openai", upstream: "anthropic" })
    translator.translate({ data: JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "read", input: {} } }) })
    translator.translate({ data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"p":' } }) })
    const end = translator.error("upstream failed")
    expect(end).toContain("upstream failed")
    expect(end).not.toContain("read")
    expect(end).not.toContain("tool_calls")
  })

  test("the same holds on the Anthropic shape", () => {
    const translator = new StreamTranslator({ client: "anthropic", upstream: "openai" })
    translator.preamble()
    translator.translate({ data: JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t1", function: { name: "read", arguments: "{}" } }] } }] }) })
    const end = translator.error("upstream failed")
    expect(end).not.toContain("tool_use")
    expect(end).toContain("event: error")
  })
})
