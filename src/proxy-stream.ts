import type { KeyState, Pool } from "./pool"
import type { Config } from "./config"
import { applyStatus, classifyEvent, networkCooldown, statusAction, type Protocol } from "./protocols"
import { SseParser } from "./sse"
import { concat, responseHeaders } from "./upstream"
import { committedStream } from "./proxy-io"
import type { ResponseShape } from "./translate-response"

export type StreamResult =
  | { kind: "commit"; response: Response; key: KeyState }
  | { kind: "retry"; status?: number; retryAfter?: number; message?: string }
  | { kind: "terminal"; status: number; body: Uint8Array; headers: Headers; message?: string }

export interface ConsumeInput {
  request: Request
  protocol: Protocol
  path: string
  pool: Pool
  modelID: string
  key: KeyState
  config: Config
  response: Response
  controller: AbortController
  armAttempt(): void
  clearTimers(): void
  clientAbort(): Error
  onCommitKey(keyID: string): void
  /** Set when the mapped upstream model speaks a different shape than the client called. */
  shape?: ResponseShape
  /** Keys to scrub from any log line this stream writes. */
  secrets?: readonly string[]
  /** Called with each upstream event's data so callers can read response metadata. */
  onData?: (data: string) => void
}

/**
 * Buffers reasoning/thinking and commits at the first visible content. Before that point a failure
 * can still switch keys; afterwards the response is final and must never be retried or rewritten.
 */
export async function consumeSse(input: ConsumeInput): Promise<StreamResult> {
  const reader = input.response.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined
  if (!reader) {
    input.clearTimers()
    return {
      kind: "commit",
      key: input.key,
      response: new Response(null, { status: 200, headers: responseHeaders(input.response, { "x-should-retry": "false" }) }),
    }
  }
  const parser = new SseParser()
  const chunks: Uint8Array[] = []
  let total = 0
  let sawFinish = false
  let sawVisible = false
  const commit = (): StreamResult => {
    input.clearTimers()
    input.onCommitKey(input.key.id)
    const stream = committedStream({
      protocol: input.protocol,
      clientProtocol: input.shape?.client,
      responses: input.path.includes("/responses"),
      idleTimeoutMs: input.config.postCommitIdleTimeoutMs,
      buffered: concat(chunks, total),
      reader,
      parser,
      controller: input.controller,
      shape: input.shape,
      secrets: input.secrets,
      onData: input.onData,
    })
    return {
      kind: "commit",
      key: input.key,
      response: new Response(stream, {
        status: 200,
        headers: responseHeaders(input.response, { "x-should-retry": "false" }),
      }),
    }
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      input.armAttempt()
      chunks.push(value)
      total += value.byteLength
      const events = parser.push(value)
      for (const event of events) {
        input.armAttempt()
        input.onData?.(event.data)
        const verdict = classifyEvent(input.protocol, event)
        if (verdict.kind === "error") {
          const status = verdict.status
          if (status !== undefined) applyStatus(input.pool, input.key.id, input.modelID, status)
          if (status === undefined || statusAction(status) === "retry") {
            input.clearTimers()
            return { kind: "retry", status, message: verdict.message ?? "upstream stream error" }
          }
          input.clearTimers()
          return { kind: "terminal", status, body: concat(chunks, total), headers: responseHeaders(input.response) }
        }
        if (verdict.kind === "visible") {
          sawVisible = true
          return commit()
        }
        if (verdict.kind === "finish") {
          sawFinish = true
          if (!sawVisible) return commit()
        }
      }
      if (total > input.config.maxPrecommitBytes) return commit()
    }
    if (sawFinish) return commit()
    input.clearTimers()
    return { kind: "retry", message: "stream ended before visible content" }
  } catch (error) {
    input.clearTimers()
    if (input.request.signal?.aborted) throw input.clientAbort()
    if (input.controller.signal.aborted) return { kind: "retry", message: "upstream stream aborted" }
    networkCooldown(input.pool, input.key.id)
    return { kind: "retry", message: error instanceof Error ? error.message : String(error) }
  }
}
