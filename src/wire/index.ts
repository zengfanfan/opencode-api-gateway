import { object, type Format } from "../domain"
import { failureStatus, packet, pieces } from "./events"
import { Output } from "./output"

export { encode } from "./request"
export { inspect } from "./events"

const encoder = new TextEncoder()
type DecodeOptions = { onFailure?: (status: number) => void; maxPrecommitBytes?: number }

// Read on demand. A canceled downstream request must release a pending
// upstream read even when the provider has stopped producing events.
function translate(input: ReadableStream<Uint8Array>, from: Format, output: Output, options: DecodeOptions) {
  const reader = input.getReader()
  const decoder = new TextDecoder()
  let pending = ""
  let opened = false
  let stopped = false
  let canceled = false
  let visible = false
  let remaining = options.maxPrecommitBytes ?? 1024 * 1024
  function consume(event: string) {
    if (stopped) return ""
    if (!visible) {
      remaining -= Buffer.byteLength(event)
      if (remaining < 0) throw new Error("Precommit limit exceeded")
    }
    const body = packet(event)
    if (!body) return ""
    const changes = pieces(body, from)
    let chunk = ""
    for (const change of changes) {
      if (!visible && change.kind === "error") options.onFailure?.(failureStatus(body))
      // Tool fragments remain private until finish() validates their arguments.
      if (change.kind === "visible") visible = true
      if (!opened && change.kind !== "usage") {
        chunk += output.start()
        opened = true
      }
      chunk += output.accept(change)
    }
    if (["[DONE]", "message_stop", "response.completed", "response.incomplete"].includes(String(body.type)))
      stopped = true
    return chunk
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (!canceled) {
          const { value, done } = await reader.read()
          if (canceled) return
          pending += decoder.decode(value, { stream: !done })
          // Charge each complete frame including its delimiter. A single network
          // chunk can span both the precommit and the postcommit phases.
          let offset = 0
          for (const separator of pending.matchAll(/\r?\n\r?\n|\r\r/g)) {
            const end = separator.index + separator[0].length
            const wire = consume(pending.slice(offset, end))
            offset = end
            if (wire) controller.enqueue(encoder.encode(wire))
            if (stopped) break
          }
          pending = stopped ? "" : pending.slice(offset)
          if (Buffer.byteLength(pending) > (visible ? 8 * 1024 * 1024 : remaining)) throw new Error("Oversized SSE event")
          if (done && pending) {
            const wire = consume(pending)
            if (wire) controller.enqueue(encoder.encode(wire))
          }
          if (done || stopped) {
            if (!output.reason) throw new Error("Incomplete upstream stream")
            controller.enqueue(encoder.encode(output.finish()))
            controller.close()
            if (!done) await reader.cancel().catch(() => {})
            return
          }
          if (controller.desiredSize !== null && controller.desiredSize <= 0) return
        }
      } catch {
        if (canceled) return
        controller.enqueue(encoder.encode(output.error()))
        controller.close()
        await reader.cancel().catch(() => {})
      }
    },
    cancel(reason) {
      canceled = true
      return reader.cancel(reason)
    },
  })
}

export async function decode(
  response: Response,
  from: Format,
  to: Format,
  model: string,
  stream: boolean,
  billing: (source: string) => void,
  options: DecodeOptions = {},
) {
  const output = new Output(to, model, billing)
  const headers = { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" }
  if (response.ok && response.body && stream && !response.headers.get("content-type")?.includes("application/json")) {
    return new Response(translate(response.body, from, output, options), { headers })
  }
  try {
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error("Upstream request failed")
    }
    const body: unknown = await response.json()
    if (!object(body)) throw new Error("Invalid upstream response")
    const events = pieces(body, from)
    if (events.some((event) => event.kind === "error")) options.onFailure?.(failureStatus(body))
    if (!events.some((e) => e.kind === "visible" || e.kind === "tool" || e.kind === "reasoning" || e.kind === "done")) {
      throw new Error("Empty upstream response")
    }
    let wire = stream ? output.start() : ""
    for (const event of events) wire += output.accept(event)
    return stream ? new Response(wire + output.finish(), { headers }) : Response.json(output.body())
  } catch {
    return Response.json(
      { error: { type: "api_error", message: "Invalid upstream response" } },
      { status: response.ok ? 502 : response.status },
    )
  }
}
