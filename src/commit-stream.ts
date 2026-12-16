import type { Format } from "./domain"
import { inspect } from "./wire"
import type { Settings } from "./settings"

function failure(format: Format) {
  const error = { type: "invalid_request_error", message: "Upstream interrupted after output started", code: 400 }
  if (format === "messages") {
    return 'event: error\ndata: ' + JSON.stringify({ type: "error", error }) +
      '\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'
  }
  if (format === "responses") {
    return "event: error\ndata: " + JSON.stringify({ type: "error", status: 400,
      error: { ...error, code: error.type } }) + "\n\n"
  }
  return "data: " + JSON.stringify({ error }) + "\n\ndata: [DONE]\n\n"
}

// Keep the parser alive across the commit boundary, including the rest of the winning chunk.
async function* blocks(reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read">, limit: number) {
  const decoder = new TextDecoder()
  let pending = ""
  while (true) {
    const chunk = await reader.read()
    pending += decoder.decode(chunk.value, { stream: !chunk.done })
    const parts = pending.split(/\r?\n\r?\n/)
    pending = parts.pop()!
    for (const part of parts) if (part) yield part + "\n\n"
    if (pending.length > limit) throw new Error("Event too large")
    if (chunk.done) {
      if (pending.trim()) yield pending + "\n\n"
      return
    }
  }
}

export async function commitStream(response: Response, format: Format, settings: Settings,
  signal: AbortSignal, reasoning: () => void, release: () => void) {
  const reader = response.body!.getReader()
  const events = blocks(reader, settings.maxPrecommitBytes)
  const encoder = new TextEncoder()
  let ended = false
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  function stop() {
    if (closed) return
    closed = true
    clearTimeout(timer)
    signal.removeEventListener("abort", stop)
    void reader.cancel().catch(() => {})
    release()
  }
  signal.addEventListener("abort", stop, { once: true })
  const prefix: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      signal.throwIfAborted()
      const event = await events.next()
      if (event.done) throw new Error("No output")
      const kind = inspect(event.value, format)
      if (kind === "error") throw new Error("Early stream failure")
      const bytes = encoder.encode(event.value)
      size += bytes.length
      if (size > settings.maxPrecommitBytes) throw new Error("Precommit buffer exceeded")
      prefix.push(bytes)
      if (kind === "reasoning") reasoning()
      ended = kind === "done"
      if (ended || kind === "visible" || kind === "tool") break
    }
  } catch (error) {
    stop()
    throw error
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const bytes of prefix) controller.enqueue(bytes)
    },
    async pull(controller) {
      if (closed) return controller.close()
      const idle = settings.postCommitIdleTimeoutMs
      if (idle) timer = setTimeout(stop, idle)
      try {
        const next = await events.next()
        clearTimeout(timer)
        if (next.done && ended) {
          controller.close()
          stop()
          return
        }
        if (next.done || closed) throw new Error("Interrupted")
        const kind = inspect(next.value, format)
        if (kind === "error") throw new Error("Late stream failure")
        ended ||= kind === "done"
        controller.enqueue(encoder.encode(next.value))
      } catch {
        if (controller.desiredSize !== null) {
          if (!signal.aborted) controller.enqueue(encoder.encode(failure(format)))
          controller.close()
        }
        stop()
      }
    },
    cancel: stop,
  })
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } })
}
