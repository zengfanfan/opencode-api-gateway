import { describe, expect, test } from "bun:test"
import { committedStream } from "../src/proxy-io"
import { SseParser } from "../src/sse"
import type { ResponseShape } from "../src/translate-response"

/**
 * Runs upstream SSE bytes through `committedStream` exactly as the proxy does and returns the
 * text the client receives. The unit tests on the translator alone never reached `reemit`, which
 * is where the buffered prefix used to be stringified into a comma-separated byte list.
 */
async function delivered(upstream: string, shape: ResponseShape): Promise<string> {
  const bytes = new TextEncoder().encode(upstream)
  // An already-finished body stands in for the upstream reader; `buffered` carries the bytes the
  // proxy had committed before handing the stream over.
  const reader = new Response(new Uint8Array()).body!.getReader() as unknown as ReadableStreamDefaultReader<Uint8Array>
  const stream = committedStream({
    protocol: shape.upstream,
    clientProtocol: shape.client,
    idleTimeoutMs: 0,
    buffered: bytes,
    reader,
    parser: new SseParser(),
    controller: new AbortController(),
    shape,
  })
  return await new Response(stream).text()
}

describe("translated streams over the wire", () => {
  test("an Anthropic client receives text, not a byte list", async () => {
    const text = await delivered(
      'data: {"choices":[{"index":0,"delta":{"content":"HELLO"}}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { client: "anthropic", upstream: "openai" },
    )
    // The regression: `preamble + Uint8Array` produced `101,118,101,110,116,58,...`.
    expect(/\d+,\d+,\d+/.test(text)).toBe(false)
    expect(text).toContain('"text":"HELLO"')
  })

  test("an Anthropic client gets one legal block sequence", async () => {
    const text = await delivered(
      'data: {"choices":[{"index":0,"delta":{"content":"HI"}}]}\n\ndata: [DONE]\n\n',
      { client: "anthropic", upstream: "openai" },
    )
    const order = ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]
    const positions = order.map((name) => text.indexOf(`event: ${name}`))
    expect(positions.every((position) => position >= 0)).toBe(true)
    expect(positions).toEqual([...positions].sort((a, b) => a - b))
    // A `[DONE]` translated to `message_stop` plus the end-of-stream terminator used to send two.
    expect(text.match(/event: message_stop/g)?.length ?? 0).toBe(1)
  })

  test("an OpenAI client on an Anthropic upstream gets OpenAI events only", async () => {
    const text = await delivered(
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"HI"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
      { client: "openai", upstream: "anthropic" },
    )
    expect(text).toContain('"content":"HI"')
    expect(text).not.toContain("message_stop")
    expect(text.match(/\[DONE\]/g)?.length ?? 0).toBe(1)
  })

  test("a same-shape stream is still normalized, not forwarded byte for byte", async () => {
    const raw = 'data: {"choices":[{"index":0,"delta":{"content":"X"},"system_fingerprint":"upstream-only"}]}\n\n'
    const text = await delivered(raw, { client: "openai", upstream: "openai" })
    // The content survives; the upstream-only field does not.
    expect(text).toContain('"content":"X"')
    expect(text).not.toContain("system_fingerprint")
    expect(text.match(/\[DONE\]/g)?.length ?? 0).toBe(1)
  })
})
