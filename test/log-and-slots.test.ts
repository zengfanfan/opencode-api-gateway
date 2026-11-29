import { describe, expect, test } from "bun:test"
import { StreamTranslator } from "../src/translate-response"
import { setLogging } from "../src/log"
import { logFailure } from "../src/log"

describe("stream logs", () => {
  test("an upstream error quoting a key is scrubbed", () => {
    // The stream catch passes its key list through; a Command Code key has a `cmd_` prefix that the
    // generic fallback patterns never covered, so it has to arrive in the list.
    const lines: string[] = []
    const original = console.error
    console.error = (message: string) => void lines.push(message)
    try {
      setLogging(true)
      logFailure("stream", new Error("upstream said: invalid key cmd_live_ZZZ111222333444"), ["cmd_live_ZZZ111222333444"])
      logFailure("stream", new Error("rejected oc_sk_ZZZ111222333444"), ["oc_sk_ZZZ111222333444"])
    } finally {
      console.error = original
    }
    const joined = lines.join("\n")
    expect(joined).not.toContain("cmd_live_ZZZ111222333444")
    expect(joined).not.toContain("oc_sk_ZZZ111222333444")
    expect(joined).toContain("[redacted]")
  })
})

describe("an Anthropic client with text and several tools", () => {
  test("blocks open and close in pairs", () => {
    // Text before tools and more than one tool is the common shape; a single-tool test misses
    // index pairing mistakes between the text block and the tool blocks.
    const translator = new StreamTranslator({ client: "anthropic", upstream: "openai" })
    let wire = translator.preamble()
    wire += translator.translate({ data: JSON.stringify({ choices: [{ index: 0, delta: { content: "looking" } }] }) })
    for (const [index, id, name] of [[0, "t1", "read"], [1, "t2", "bash"]] as const) {
      wire += translator.translate({
        data: JSON.stringify({
          choices: [{ index: 0, delta: { tool_calls: [{ index, id, function: { name, arguments: "{}" } }] } }],
        }),
      })
    }
    wire += translator.finish("tool")

    const starts = [...wire.matchAll(/"type":"content_block_start","index":(\d+)/g)].map((m) => Number(m[1]))
    const stops = [...wire.matchAll(/"type":"content_block_stop","index":(\d+)/g)].map((m) => Number(m[1]))
    expect(starts).toEqual([0, 1, 2])
    expect(stops).toEqual(starts)
    // The text came first, so its block is the first one.
    expect(wire.indexOf('"type":"text"')).toBeLessThan(wire.indexOf('"type":"tool_use"'))
  })
})

describe("an OpenAI client with several tools", () => {
  test("every tool survives with its own arguments", () => {
    // The wire assertions alone would not catch an argument mix-up; this reads it the way a client
    // does, merging by slot.
    const translator = new StreamTranslator({ client: "openai", upstream: "anthropic" })
    for (const [index, id, name, args] of [[0, "t1", "read", '{"p":"a"}'], [1, "t2", "bash", '{"c":"ls"}'], [2, "t3", "now", "{}"]] as const) {
      translator.translate({ data: JSON.stringify({ type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } }) })
      translator.translate({ data: JSON.stringify({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: args } }) })
    }
    const end = translator.finish("tool")

    const calls = new Map<number, { name: string; args: string }>()
    for (const line of end.split("\n")) {
      if (!line.startsWith("data: ") || line.includes("[DONE]")) continue
      const value = JSON.parse(line.slice(6)) as any
      for (const call of value.choices?.[0]?.delta?.tool_calls ?? []) {
        const entry = calls.get(call.index) ?? { name: "", args: "" }
        calls.set(call.index, { name: call.function?.name || entry.name, args: entry.args + (call.function?.arguments ?? "") })
      }
    }
    const merged = [...calls.entries()].sort((left, right) => left[0] - right[0]).map(([, call]) => `${call.name}=${call.args}`)
    expect(merged).toEqual(['read={"p":"a"}', 'bash={"c":"ls"}', "now={}"])
  })
})
