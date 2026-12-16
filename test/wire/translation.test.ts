import { describe, expect, test } from "bun:test"
import { decode, encode, inspect } from "../../src/wire"
import type { Format, Json } from "../../src/domain"

const clients = ["chat", "messages", "responses"] as const
const formats = [...clients, "google"] as const
const prompt = {
  messages: [
    { role: "system", content: "brief" },
    { role: "user", content: "hello" },
    {
      role: "assistant",
      tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"a":1}' } }],
    },
    { role: "tool", tool_call_id: "c1", content: "result" },
  ],
  tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
  max_tokens: 100,
  private_field: "secret",
}
const replies: Record<Format, Json> = {
  chat: {
    choices: [
      {
        message: {
          content: "hi",
          reasoning_content: "think",
          tool_calls: [{ id: "c1", function: { name: "read", arguments: '{"a":1}' } }],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 11, completion_tokens: 4 },
  },
  messages: {
    content: [
      { type: "thinking", thinking: "think" },
      { type: "text", text: "hi" },
      { type: "tool_use", id: "c1", name: "read", input: { a: 1 } },
    ],
    usage: { input_tokens: 11, output_tokens: 4 },
  },
  responses: {
    output: [
      { type: "reasoning", summary: [{ text: "think" }] },
      { type: "message", content: [{ text: "hi" }] },
      { type: "function_call", name: "read", call_id: "c1", arguments: '{"a":1}' },
    ],
    usage: { input_tokens: 11, output_tokens: 4 },
  },
  google: {
    candidates: [
      {
        content: {
          parts: [
            { thought: true, text: "think" },
            { text: "hi" },
            { functionCall: { name: "read", id: "c1", args: { a: 1 } } },
          ],
        },
      },
    ],
    usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 4 },
  },
}

function frame(body: Json) {
  return "data: " + JSON.stringify(body) + "\r\n\r\n"
}
function chunk(delta: Json) {
  return frame({ choices: [{ delta }] })
}
async function stream(bytes: string, from: Format, to: Format) {
  const data = new TextEncoder().encode(bytes)
  let i = 0
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i === data.length) return controller.close()
      controller.enqueue(data.slice(i, ++i))
    },
  })
  const response = await decode(new Response(source), from, to, "opus", true, () => {})
  return response.text()
}

describe("wire compatibility", () => {
  for (const from of formats) {
    for (const to of clients) {
      test(from + " -> " + to + " plain reply and reverse request", async () => {
        const body = encode(prompt, "chat", to, "sonnet", "high")
        const wire = JSON.stringify(encode(body, to, from, "upstream", "high"))
        for (const part of ["brief", "hello", "read", "result", "c1", "100"]) expect(wire).toContain(part)
        expect(wire).not.toContain("secret")
        const response = await decode(
          Response.json({ ...replies[from], private_field: "secret" }),
          from,
          to,
          "opus",
          false,
          () => {},
        )
        expect(response.status).toBe(200)
        const value = await response.text()
        for (const part of ["think", "hi", "read", "c1", "11", "opus"]) expect(value).toContain(part)
        expect(value).not.toContain("secret")
      })
      test(from + " -> " + to + " SSE survives byte splits", async () => {
        const upstream = {
          chat: chunk({ content: "好" }) + "data: [DONE]\n\n",
          messages: frame({ type: "content_block_delta", delta: { text: "好" } }) + frame({ type: "message_stop" }),
          responses: frame({ type: "response.output_text.delta", delta: "好" }) + frame({ type: "response.completed" }),
          google: frame({ candidates: [{ content: { parts: [{ text: "好" }] }, finishReason: "STOP" }] }),
        }
        const wire = await stream(": heartbeat\n\n" + upstream[from], from, to)
        const done = { chat: "data: [DONE]", messages: "event: message_stop", responses: "event: response.completed" }
        expect(wire).toContain("好")
        expect(wire.split(done[to])).toHaveLength(2)
        expect(wire).not.toContain("upstream_error")
      })
    }
  }

  test("effort, image and tool result order", () => {
    const data = "data:image/png;base64,AAAA"
    const request = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: data } }] }] }
    const body = encode(request, "chat", "messages", "m", "thinking")
    expect(body.output_config).toEqual({ effort: "medium" })
    expect(JSON.stringify(encode(body, "messages", "chat", "m", null))).toContain(data)
    expect(encode(request, "chat", "google", "m", "high").generationConfig).toMatchObject({
      thinkingConfig: { thinkingBudget: 16384 },
    })
    const ordered = encode(
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "next" },
              { type: "tool_result", tool_use_id: "c1", content: "result" },
            ],
          },
        ],
      },
      "messages",
      "chat",
      "m",
      null,
    )
    expect(ordered.messages).toEqual([
      { role: "tool", tool_call_id: "c1", content: "result" },
      { role: "user", content: "next" },
    ])
    expect(() => encode({}, "chat", "messages", "m", null)).toThrow()
  })

  test("interleaved calls and a reused slot keep independent arguments", async () => {
    const first = chunk({
      tool_calls: [
        { index: 0, id: "a", function: { name: "one", arguments: '{"p":' } },
        { index: 1, id: "b", function: { name: "two", arguments: "{}" } },
      ],
    })
    const second = chunk({ tool_calls: [{ index: 0, function: { arguments: "1}" } }] })
    const third = chunk({ tool_calls: [{ index: 0, id: "c", function: { name: "three", arguments: "{}" } }] })
    const wire = await stream(first + second + third + "data: [DONE]\n\n", "chat", "messages")
    expect(wire.match(/event: content_block_start/g)).toHaveLength(3)
    expect(wire).toContain(JSON.stringify('{"p":1}'))
    const failure = await stream(first + frame({ error: { message: "secret" } }), "chat", "messages")
    expect(failure).toContain("event: error")
    expect(failure).not.toContain("tool_use")
    expect(failure).not.toContain("secret")
  })

  test("inspect distinguishes reasoning, side effects, errors and finish", () => {
    expect(inspect(chunk({ reasoning_content: "think" }), "chat")).toBe("reasoning")
    expect(inspect(frame({ type: "content_block_start", content_block: { type: "tool_use" } }), "messages")).toBe(
      "tool",
    )
    expect(inspect(frame({ type: "response.failed" }), "responses")).toBe("error")
    expect(inspect(frame({ error: null, choices: [{ delta: { content: "ok" } }] }), "chat")).toBe("visible")
    expect(inspect(frame({ error: {}, choices: [{ delta: { content: "ok" } }] }), "chat")).toBe("visible")
    expect(inspect("data: [DONE]", "chat")).toBe("done")
    expect(inspect(": pulse", "chat")).toBe("other")
    expect(inspect("data: {", "chat")).toBe("error")
  })

  test("billing is reported from a usage-only trailer; malformed response is rejected", async () => {
    const sources: string[] = []
    const wire =
      chunk({ content: "x" }) + frame({ usage: { opencode: { billing_source: "go-plus" } } }) + "data: [DONE]\n\n"
    const reply = await decode(new Response(wire), "chat", "chat", "m", true, (value) => sources.push(value))
    await reply.text()
    expect(sources).toEqual(["go-plus"])
    expect((await decode(new Response("bad"), "chat", "chat", "m", false, () => {})).status).toBe(502)
  })
})

test("Responses authoritative arguments are not appended to their partial deltas", async () => {
  const item = { type: "function_call", name: "search", call_id: "c234", arguments: "" }
  const input = [
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"q":' },
    { type: "response.function_call_arguments.done", output_index: 0, arguments: '{"q":1}' },
    { type: "response.output_item.done", output_index: 0, item: { ...item, arguments: '{"q":1}' } },
    { type: "response.completed" },
  ]
  const reply = await stream(input.map(frame).join(""), "responses", "chat")
  expect(reply.match(/"name":"search"/g)).toHaveLength(1)
  expect(reply).toContain(JSON.stringify('{"q":1}'))
  expect(reply).not.toContain("upstream_error")
})

test("downstream cancellation propagates without waiting for a provider event", async () => {
  let canceled = false
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(chunk({ content: "ok" })))
    },
    cancel() {
      canceled = true
    },
  })
  const reply = await decode(new Response(source), "chat", "chat", "m", true, () => {})
  const reader = reply.body!.getReader()
  await reader.read()
  await reader.cancel()
  expect(canceled).toBe(true)
})

test("truncated tools are dropped and an abrupt EOF is never presented as success", async () => {
  const call = chunk({ tool_calls: [{ index: 0, id: "c1", function: { name: "run", arguments: '{"a":' } }] })
  const stopped = await stream(call + frame({ choices: [{ finish_reason: "length" }] }), "chat", "messages")
  expect(stopped).toContain('"stop_reason":"max_tokens"')
  expect(stopped).not.toContain('"type":"tool_use"')
  const broken = await stream(chunk({ content: "ok" }) + call, "chat", "responses")
  expect(broken).toContain("response.failed")
  expect(broken).not.toContain("response.completed")
  expect(broken).not.toContain('"name":"run"')
})

test("embedded failures keep their status until visible output, without leaking provider text", async () => {
  const failures: number[] = []
  const options = { onFailure: (status: number) => failures.push(status) }
  const json = Response.json({ error: { code: "invalid_api_key", message: "private" } })
  const answer = await decode(json, "chat", "chat", "m", false, () => {}, options)
  expect(await answer.text()).not.toContain("private")
  const error = "event: error\n" + frame({ response: { error: { code: "rate_limit_error", message: "private" } } })
  for (const prefix of [chunk({ reasoning_content: "think" }), chunk({ content: "shown" })]) {
    const response = await decode(new Response(prefix + error), "chat", "messages", "m", true, () => {}, options)
    expect(await response.text()).not.toContain("private")
  }
  expect(failures).toEqual([401, 429])
})

test("a cumulative precommit limit bounds tool fragments, including delimited and unfinished frames", async () => {
  const first = chunk({ tool_calls: [{ index: 0, id: "x", function: { name: "run", arguments: "{" } }] })
  const next = chunk({ tool_calls: [{ index: 0, function: { arguments: "}" } }] })
  for (const wire of [first + next, first + next.trimEnd(), chunk({ reasoning_content: "字".repeat(80) })]) {
    let canceled = false
    const source = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(wire)) },
      cancel() { canceled = true },
    })
    const response = await decode(new Response(source), "chat", "chat", "m", true, () => {}, { maxPrecommitBytes: first.length + 4 })
    const result = await response.text()
    expect(result).toContain("upstream_error")
    expect(result).not.toContain('"name":"run"')
    expect(canceled).toBe(true)
  }
})

test("a later large event in the same chunk does not count against the precommit budget", async () => {
  const first = chunk({ content: "ok" })
  const wire = first + chunk({ content: "x".repeat(4096) }) + "data: [DONE]\n\n"
  const response = await decode(new Response(wire), "chat", "chat", "m", true, () => {}, { maxPrecommitBytes: first.length })
  expect(await response.text()).toContain("x".repeat(4096))
})
