import type { Protocol } from "./protocols"
import { classifyEvent, postCommitError } from "./protocols"
import { concat } from "./upstream"
import { HttpError } from "./security"
import { SseParser } from "./sse"
import { sameShape, StreamTranslator, type ResponseShape } from "./translate-response"
import { logFailure } from "./log"

export async function readRequestBody(request: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "0")
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, "PayloadTooLarge", "Request body is too large")
  if (!request.body) return new Uint8Array()
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => undefined)
        throw new HttpError(413, "PayloadTooLarge", "Request body is too large")
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return concat(chunks, total)
}

export async function readAllLimited(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => undefined)
        throw new Error("upstream response is too large")
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return concat(chunks, total)
}

export interface CommittedStreamInput {
  protocol: Protocol
  /** The protocol the caller speaks; differs from `protocol` while translating. */
  clientProtocol?: Protocol
  responses?: boolean
  idleTimeoutMs: number
  buffered: Uint8Array
  reader: ReadableStreamDefaultReader<Uint8Array>
  parser: SseParser
  controller: AbortController
  /** Set when the mapped upstream speaks a different shape than the client called. */
  shape?: ResponseShape
  /** Keys to scrub from any log line this stream writes. */
  secrets?: readonly string[]
  /** Called with each upstream event's data so callers can read response metadata. */
  onData?: (data: string) => void
}

export function committedStream(input: CommittedStreamInput): ReadableStream<Uint8Array> {
  let closed = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const idleMs = input.idleTimeoutMs
  const encoder = new TextEncoder()
  const shape = input.shape
  // The translator always runs: a same-shape stream is re-emitted through the IR rather than
  // forwarded verbatim, so upstream-only fields cannot reach the client.
  const translating = shape !== undefined
  const translator = translating && shape ? new StreamTranslator(shape) : undefined
  // Errors must reach the caller in the caller's own vocabulary, which is not always the
  // upstream's: a translated stream that emits the upstream's error shape cannot be parsed.
  const clientProtocol = input.clientProtocol ?? input.protocol
  // While translating, the client's own event vocabulary replaces whatever the upstream sent, so
  // the buffered prefix and every later chunk have to be re-emitted through the translator.
  const emit = translator ? reemit(encoder, translator, input.buffered) : input.buffered
  const armIdle = (stream: ReadableStreamDefaultController<Uint8Array>) => {
    if (!idleMs) return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      if (closed) return
      input.controller.abort()
      try {
        const body = translator ? translator.error("gateway stream idle timeout") : postCommitError(clientProtocol, "gateway stream idle timeout", input.responses)
        stream.enqueue(new TextEncoder().encode(body))
        stream.close()
      } catch {
        // stream already closed
      }
      closed = true
      void input.reader.cancel().catch(() => undefined)
    }, idleMs)
  }
  return new ReadableStream<Uint8Array>({
    start(stream) {
      void (async () => {
        try {
          if (emit.byteLength) stream.enqueue(emit)
          armIdle(stream)
          while (true) {
            const { done, value } = await input.reader.read()
            if (done) break
            const events = input.parser.push(value)
            if (input.onData) for (const event of events) input.onData(event.data)
            if (events.some((event) => classifyEvent(input.protocol, event).kind === "error")) {
              if (idleTimer) clearTimeout(idleTimer)
              const body = translator ? translator.error("upstream error after commit") : postCommitError(clientProtocol, "upstream error after commit", input.responses)
              stream.enqueue(new TextEncoder().encode(body))
              stream.close()
              closed = true
              input.controller.abort()
              void input.reader.cancel().catch(() => undefined)
              return
            }
            stream.enqueue(translator ? encodeEvents(encoder, translator, events) : value)
            if (events.length) armIdle(stream)
          }
          if (!closed) {
            // The translator owns the terminator and emits it at most once, so a `[DONE]` the
            // upstream already sent does not turn into a second `message_stop`.
            if (translator) {
              const tail = translator.finish()
              if (tail) stream.enqueue(encoder.encode(tail))
            }
            stream.close()
          }
        } catch (error) {
          // A stream that dies mid-flight is the hardest thing to diagnose from the outside.
          logFailure("stream", error, input.secrets ?? [])
          if (!closed) {
            if (idleTimer) clearTimeout(idleTimer)
            try {
              const body = translator ? translator.error("gateway stream interrupted") : postCommitError(clientProtocol, "gateway stream interrupted", input.responses)
              stream.enqueue(new TextEncoder().encode(body))
            } catch {
              // already closed
            }
            try {
              stream.close()
            } catch {
              // already closed
            }
          }
        } finally {
          closed = true
          if (idleTimer) clearTimeout(idleTimer)
        }
      })()
    },
    cancel() {
      closed = true
      if (idleTimer) clearTimeout(idleTimer)
      input.controller.abort()
      void input.reader.cancel().catch(() => undefined)
    },
  })
}

/**
 * Translates already-buffered SSE bytes into the client's vocabulary, prefixed by a preamble.
 * The preamble and the translated events are separate byte arrays: concatenating a string with a
 * Uint8Array stringifies the bytes, which is what garbled this stream.
 */
function reemit(encoder: TextEncoder, translator: StreamTranslator, buffered: Uint8Array): Uint8Array {
  const head = encoder.encode(translator.preamble())
  if (!buffered.byteLength) return head
  const parser = new SseParser()
  const body = encodeEvents(encoder, translator, [...parser.push(buffered), ...parser.flush()])
  if (head.byteLength === 0) return body
  const output = new Uint8Array(head.byteLength + body.byteLength)
  output.set(head)
  output.set(body, head.byteLength)
  return output
}

function encodeEvents(encoder: TextEncoder, translator: StreamTranslator, events: Array<{ event?: string; data: string }>): Uint8Array {
  let output = ""
  for (const event of events) output += translator.translate(event)
  return encoder.encode(output)
}

export function jsonHeaders(): Headers {
  return new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
}

export function encodeError(type: string, message: string): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ error: { type, message } }))
}
