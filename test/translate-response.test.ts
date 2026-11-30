import { describe, expect, test } from "bun:test"
import { sameShape, StreamTranslator, translateResponseBody } from "../src/translate-response"

/** Collects a translated stream so a test can assert on the text the client would receive. */
function streamOf(shape: Parameters<typeof sameShape> extends never ? never : { client: "openai" | "anthropic" | "google"; upstream: "openai" | "anthropic" | "google" }, events: unknown[]) {
  const translator = new StreamTranslator(shape)
  let output = translator.preamble()
  for (const event of events) output += translator.translate({ data: JSON.stringify(event) })
  return { output, translator }
}

describe("response translation", () => {
  test("same shape still goes through the IR", () => {
    // The shape pair is still reported as same-shaped; only the body stops being forwarded as-is.
    expect(sameShape({ client: "openai", upstream: "openai" })).toBe(true)
    const body = {
      choices: [{ message: { role: "assistant", content: "hi" } }],
      system_fingerprint: "upstream-only",
    }
    const translated = translateResponseBody({ client: "openai", upstream: "openai" }, body)
    // Rebuilt from the IR, so an upstream-only field cannot ride along.
    expect(translated?.system_fingerprint).toBeUndefined()
    expect((translated?.choices as any[])[0].message.content).toBe("hi")
    const translator = new StreamTranslator({ client: "openai", upstream: "openai" })
    expect(translator.translate({ data: "{}" })).toBe("")
  })

  test("an Anthropic reply becomes an OpenAI completion, tool calls included", () => {
    const translated = translateResponseBody(
      { client: "openai", upstream: "anthropic" },
      {
        id: "msg_1",
        model: "claude-haiku-5-5",
        content: [
          { type: "thinking", thinking: "pondering" },
          { type: "text", text: "let me check" },
          { type: "tool_use", id: "toolu_1", name: "get_time", input: { zone: "utc" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 11, output_tokens: 7 },
      },
    ) as any
    expect(translated.object).toBe("chat.completion")
    expect(translated.choices[0].message.content).toBe("let me check")
    expect(translated.choices[0].message.reasoning_content).toBe("pondering")
    expect(translated.choices[0].message.tool_calls[0].function).toEqual({ name: "get_time", arguments: '{"zone":"utc"}' })
    expect(translated.choices[0].finish_reason).toBe("tool_calls")
    expect(translated.usage.prompt_tokens).toBe(11)
  })

  test("an OpenAI reply becomes an Anthropic message, tool calls included", () => {
    const translated = translateResponseBody(
      { client: "anthropic", upstream: "openai" },
      {
        id: "chatcmpl-1",
        model: "kimi",
        choices: [
          {
            message: { role: "assistant", content: "let me check", tool_calls: [{ id: "c1", function: { name: "get_time", arguments: '{"zone":"utc"}' } }] },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 3 },
      },
    ) as any
    expect(translated.type).toBe("message")
    expect(translated.content[0]).toEqual({ type: "text", text: "let me check" })
    expect(translated.content[1]).toEqual({ type: "tool_use", id: "c1", name: "get_time", input: { zone: "utc" } })
    expect(translated.stop_reason).toBe("tool_use")
    expect(translated.usage).toEqual({ input_tokens: 5, output_tokens: 3 })
  })

  test("an unreadable body is reported as untranslatable, not passed off as the wrong shape", () => {
    // Returning the OpenAI body to an Anthropic client makes its SDK fail with an unrelated error.
    expect(translateResponseBody({ client: "anthropic", upstream: "openai" }, { object: "chat.completion", choices: [] })).toBeUndefined()
  })

  test("an upstream-only reply field never reaches a same-shape client", () => {
    // Both sides speak OpenAI, which used to return the upstream object untouched.
    const upstream = {
      id: "chatcmpl-1",
      model: "deepseek-v4.1-flash",
      system_fingerprint: "fp_upstream",
      service_tier: "default",
      choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    }
    const translated = translateResponseBody({ client: "openai", upstream: "openai" }, upstream)
    expect(translated?.system_fingerprint).toBeUndefined()
    expect(translated?.service_tier).toBeUndefined()
    // What the reply IR does carry still arrives.
    expect(translated?.model).toBe("deepseek-v4.1-flash")
    expect((translated?.choices as any[])[0].message.content).toBe("hi")
  })

  test("an upstream-only stream field never reaches a same-shape client", () => {
    const { output } = streamOf({ client: "openai", upstream: "openai" }, [
      { choices: [{ index: 0, delta: { content: "X" } }], system_fingerprint: "fp_upstream", obfuscation: "abc" },
    ])
    expect(output).toContain('"content":"X"')
    expect(output).not.toContain("system_fingerprint")
    expect(output).not.toContain("obfuscation")
  })

  test("streamed text is rewritten into the client's event vocabulary", () => {
    const { output } = streamOf({ client: "openai", upstream: "anthropic" }, [
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
    ])
    expect(output).toContain('"content":"hi"')
    expect(output).not.toContain("content_block_delta")
  })

  test("an Anthropic client gets well-formed blocks: open, delta, close, stop", () => {
    const { output, translator } = streamOf({ client: "anthropic", upstream: "openai" }, [
      { choices: [{ index: 0, delta: { content: "hello" } }] },
    ])
    const full = output + translator.finish()
    const order = ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"].map(
      (name) => [name, full.indexOf(`event: ${name}`)] as const,
    )
    for (const [name, index] of order) expect(`${name}@${index >= 0}`).toBe(`${name}@true`)
    // The order is what a real Anthropic consumer requires; a block may not close after the stop.
    expect(order.map(([, index]) => index)).toEqual([...order.map(([, index]) => index)].sort((a, b) => a - b))
  })

  test("reasoning opens a thinking block before its delta, or the client drops it", () => {
    const { output } = streamOf({ client: "anthropic", upstream: "openai" }, [
      { choices: [{ index: 0, delta: { reasoning_content: "let me think" } }] },
    ])
    expect(output).toContain('"type":"thinking"')
    expect(output.indexOf("thinking")).toBeLessThan(output.indexOf("thinking_delta"))
  })

  test("a tool call whose name and arguments share one delta is emitted whole", () => {
    // Tools are buffered until the answer ends, so both parts come out in one block.
    const { output, translator } = streamOf({ client: "anthropic", upstream: "openai" }, [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "f", arguments: '{"a":1}' } }] } }] },
    ])
    const full = output + translator.finish()
    expect(full).toContain('"type":"tool_use"')
    expect(full).toContain('"partial_json":"{\\"a\\":1}"')
  })

  test("parallel tool calls in one delta are all kept", () => {
    const { output, translator } = streamOf({ client: "anthropic", upstream: "openai" }, [
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: "a", function: { name: "a", arguments: "{}" } },
                { index: 1, id: "b", function: { name: "b", arguments: "{}" } },
              ],
            },
          },
        ],
      },
    ])
    const full = output + translator.finish()
    expect(full).toContain('"name":"a"')
    expect(full).toContain('"name":"b"')
  })

  test("the terminator is emitted exactly once even when upstream sends [DONE]", () => {
    const translator = new StreamTranslator({ client: "anthropic", upstream: "openai" })
    translator.preamble()
    translator.translate({ data: JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" } }] }) })
    const first = translator.translate({ data: "[DONE]" })
    const second = translator.finish()
    expect(first).toContain("message_stop")
    expect(second).toBe("")
  })

  test("an OpenAI client gets its own terminator", () => {
    const translator = new StreamTranslator({ client: "openai", upstream: "anthropic" })
    const text = translator.finish()
    expect(text).toContain('"finish_reason"')
    expect(text).toContain("[DONE]")
  })

  test("an error after commit is reported in the client's vocabulary", () => {
    const translator = new StreamTranslator({ client: "anthropic", upstream: "openai" })
    translator.preamble()
    const text = translator.error("upstream failed")
    expect(text).toContain("event: error")
    expect(text).not.toContain("[DONE]")
  })
})
