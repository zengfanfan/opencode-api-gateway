/** How often the stream compares its payload; it writes only when the payload really changed. */
const CHECK_MS = 2_000
const PING_MS = 20_000

/**
 * Streams `snapshot()` as server-sent events. The function returns the JSON the page should show,
 * or undefined while there is nothing to send. Nothing is written while the text stays the same,
 * so an idle page costs one open connection and no requests.
 */
export function eventStream(snapshot: () => string | undefined, request: Request): Response {
  const encoder = new TextEncoder()
  let stop = () => {}
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let last = ""
      let done = false
      // Declared first so close() can clear them even when a write fails inside start().
      let check: ReturnType<typeof setInterval> | undefined
      let ping: ReturnType<typeof setInterval> | undefined
      const close = () => {
        if (done) return
        done = true
        if (check) clearInterval(check)
        if (ping) clearInterval(ping)
        try {
          controller.close()
        } catch {
          // The client is already gone.
        }
      }
      const write = (text: string) => {
        if (done) return
        try {
          controller.enqueue(encoder.encode(text))
        } catch {
          close()
        }
      }
      check = setInterval(() => {
        const next = snapshot()
        if (next === undefined || next === last) return
        last = next
        write(`data: ${next}\n\n`)
      }, CHECK_MS)
      ping = setInterval(() => write(": ping\n\n"), PING_MS)
      stop = close
      // A page that just connected gets the current data at once instead of waiting for a change.
      const initial = snapshot()
      if (initial !== undefined) {
        last = initial
        write(`data: ${initial}\n\n`)
      }
    },
    cancel() {
      stop()
    },
  })
  request.signal.addEventListener("abort", () => stop())
  const headers = new Headers({
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-accel-buffering": "no",
  })
  return new Response(stream, { headers })
}
