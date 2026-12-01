/**
 * Response translation for the case where a mapped upstream model speaks a different shape than
 * the URL the client called. Non-streaming bodies are converted whole; streaming bodies are
 * converted event by event, keeping the client's own event vocabulary and terminator.
 *
 * Text, reasoning and tool calls are carried; upstream-only extras (citations, redacted thinking,
 * usage details) are dropped rather than guessed at, so a client never sees a half-shaped block.
 *
 * Anthropic needs more care than the other two: its stream is a block machine. Every delta belongs
 * to an open block, a block must be closed before another opens, and a `thinking_delta` is dropped
 * by the real client unless a `thinking` block was opened first. `StreamTranslator` tracks that, so the
 * translated stream is well formed no matter how the upstream groups its deltas.
 */
import { isRecord, postCommitError, type Protocol } from "./protocols"
import type { ChatProtocol } from "./translate-chat"
import {
  finishFrom,
  named,
  num,
  parseJSON,
  readStreamPieces,
  sse,
  writeGooglePiece,
  writeOpenAIPiece,
  type StreamPiece,
} from "./translate-pieces"

export interface ResponseShape {
  /** Shape the client called, and expects back. */
  client: ChatProtocol
  /** Shape the upstream model actually produced. */
  upstream: ChatProtocol
}

/** True when the body needs no conversion at all. */
export function sameShape(shape: ResponseShape): boolean {
  return shape.client === shape.upstream
}

/** Converts one complete (non-streamed) response body. Returns undefined when it cannot be read. */
export function translateResponseBody(shape: ResponseShape, value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  // Always round-trip, even for the same shape: the client must never receive a field the gateway
  // did not choose to forward. Returning the upstream object as-is was the response-side leak.
  const reply = readReply(shape.upstream, value)
  if (!reply) return undefined
  return shape.client === "openai" ? writeOpenAI(reply) : shape.client === "anthropic" ? writeAnthropic(reply) : writeGoogle(reply)
}

interface Reply {
  id: string
  model: string
  text: string
  reasoning: string
  finish: "stop" | "length" | "tool" | "unknown"
  calls: Array<{ id: string; name: string; args: string }>
  usage: { input?: number; output?: number }
}

function readReply(protocol: ChatProtocol, value: Record<string, unknown>): Reply | undefined {
  if (protocol === "openai") return readOpenAI(value)
  if (protocol === "anthropic") return readAnthropic(value)
  return readGoogle(value)
}

/** Reads one object field as a plain record, defaulting to an empty one. */
function record(value: unknown): Record<string, any> {
  return isRecord(value) ? value : {}
}

function readOpenAI(value: Record<string, unknown>): Reply | undefined {
  const choice = Array.isArray(value.choices) ? value.choices[0] : undefined
  // An empty `choices` is not a reply. Treating it as one produced a synthesized empty message
  // that looked like a valid answer.
  if (!isRecord(choice)) return undefined
  const message = record(choice.message)
  const calls = (Array.isArray(message.tool_calls) ? message.tool_calls : []).flatMap((call) => {
    if (!isRecord(call) || !isRecord(call.function)) return []
    const name = typeof call.function.name === "string" ? call.function.name : ""
    if (!name) return []
    return [{ id: typeof call.id === "string" ? call.id : name, name, args: typeof call.function.arguments === "string" ? call.function.arguments : "{}" }]
  })
  const usage = record(value.usage)
  return {
    id: typeof value.id === "string" ? value.id : "",
    model: typeof value.model === "string" ? value.model : "",
    text: typeof message.content === "string" ? message.content : "",
    reasoning: typeof message.reasoning_content === "string" ? message.reasoning_content : "",
    finish: finishFrom(choice.finish_reason, calls.length > 0),
    calls,
    usage: { input: num(usage.prompt_tokens), output: num(usage.completion_tokens) },
  }
}

function readAnthropic(value: Record<string, unknown>): Reply | undefined {
  // A reply has a `content` array. Without one this is some other shape, and reading it as an
  // empty Anthropic message would turn a broken upstream reply into a plausible-looking answer.
  if (!Array.isArray(value.content)) return undefined
  const blocks = value.content
  let text = ""
  let reasoning = ""
  const calls: Reply["calls"] = []
  for (const block of blocks) {
    if (!isRecord(block)) continue
    if (block.type === "text" && typeof block.text === "string") text += block.text
    if (block.type === "thinking" && typeof block.thinking === "string") reasoning += block.thinking
    if (block.type === "tool_use" && typeof block.name === "string") {
      calls.push({ id: typeof block.id === "string" ? block.id : block.name, name: block.name, args: JSON.stringify(block.input ?? {}) })
    }
  }
  const usage = record(value.usage)
  return {
    id: typeof value.id === "string" ? value.id : "",
    model: typeof value.model === "string" ? value.model : "",
    text,
    reasoning,
    finish: finishFrom(value.stop_reason, calls.length > 0),
    calls,
    usage: { input: num(usage.input_tokens), output: num(usage.output_tokens) },
  }
}

function readGoogle(value: Record<string, unknown>): Reply | undefined {
  const candidate = Array.isArray(value.candidates) ? value.candidates[0] : undefined
  if (!isRecord(candidate)) return undefined
  // Same rule as the other readers: no candidate content means this is not a Gemini reply.
  const content = record(candidate.content)
  let text = ""
  let reasoning = ""
  const calls: Reply["calls"] = []
  for (const part of Array.isArray(content.parts) ? content.parts : []) {
    if (!isRecord(part)) continue
    if (typeof part.text === "string") {
      if (part.thought === true) reasoning += part.text
      else text += part.text
    }
    if (isRecord(part.functionCall) && typeof part.functionCall.name === "string") {
      calls.push({ id: part.functionCall.name, name: part.functionCall.name, args: JSON.stringify(part.functionCall.args ?? {}) })
    }
  }
  const usage = record(value.usageMetadata)
  return {
    id: typeof value.responseId === "string" ? value.responseId : "",
    model: typeof value.modelVersion === "string" ? value.modelVersion : "",
    text,
    reasoning,
    finish: finishFrom(candidate.finishReason, calls.length > 0),
    calls,
    usage: { input: num(usage.promptTokenCount), output: num(usage.candidatesTokenCount) },
  }
}

function writeOpenAI(reply: Reply): Record<string, unknown> {
  return {
    id: reply.id || `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: reply.model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: reply.text || null,
          ...(reply.reasoning ? { reasoning_content: reply.reasoning } : {}),
          ...(reply.calls.length
            ? {
                tool_calls: reply.calls.map((call) => ({
                  id: call.id,
                  type: "function",
                  function: { name: call.name, arguments: call.args },
                })),
              }
            : {}),
        },
        finish_reason: reply.finish === "tool" ? "tool_calls" : reply.finish === "length" ? "length" : "stop",
      },
    ],
    ...(reply.usage.input !== undefined || reply.usage.output !== undefined
      ? { usage: { prompt_tokens: reply.usage.input ?? 0, completion_tokens: reply.usage.output ?? 0, total_tokens: (reply.usage.input ?? 0) + (reply.usage.output ?? 0) } }
      : {}),
  }
}

function writeAnthropic(reply: Reply): Record<string, unknown> {
  const content: unknown[] = []
  if (reply.reasoning) content.push({ type: "thinking", thinking: reply.reasoning, signature: "" })
  if (reply.text) content.push({ type: "text", text: reply.text })
  for (const call of reply.calls) content.push({ type: "tool_use", id: call.id, name: call.name, input: parseJSON(call.args) ?? {} })
  return {
    id: reply.id || `msg_${Date.now()}`,
    type: "message",
    role: "assistant",
    model: reply.model,
    content,
    stop_reason: reply.finish === "tool" ? "tool_use" : reply.finish === "length" ? "max_tokens" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: reply.usage.input ?? 0, output_tokens: reply.usage.output ?? 0 },
  }
}

function writeGoogle(reply: Reply): Record<string, unknown> {
  const parts: unknown[] = []
  if (reply.reasoning) parts.push({ text: reply.reasoning, thought: true })
  if (reply.text) parts.push({ text: reply.text })
  for (const call of reply.calls) parts.push({ functionCall: { name: call.name, args: parseJSON(call.args) ?? {} } })
  return {
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: reply.finish === "tool" ? "STOP" : reply.finish === "length" ? "MAX_TOKENS" : "STOP",
        index: 0,
      },
    ],
    ...(reply.usage.input !== undefined || reply.usage.output !== undefined
      ? {
          usageMetadata: {
            promptTokenCount: reply.usage.input ?? 0,
            candidateTokenCount: reply.usage.output ?? 0,
            candidatesTokenCount: reply.usage.output ?? 0,
          },
        }
      : {}),
  }
}

// ---------------------------------------------------------------- streaming

/** One accumulated tool call, in the order the upstream first named it. */
interface PendingTool {
  id: string
  name: string
  args: string
  /** Arrival order, so the client sees the tools in the order they were called. */
  order: number
}

/**
 * One streaming translation. A single instance must serve a whole stream, because the pieces of
 * one answer arrive across many upstream events.
 *
 * The tricky part is Anthropic: its block indexes are client-local, not upstream slots. An
 * upstream interleaves parallel tool calls (id for #0, id for #1, args for #0, args for #1, ...),
 * while Anthropic needs each tool to be one block whose deltas are contiguous. Reusing the
 * upstream index as the block index opened the same tool repeatedly, so the client ran it twice
 * with empty arguments. Tools are therefore buffered by upstream slot and emitted as complete
 * blocks when the answer ends.
 */
export class StreamTranslator {
  private readonly shape: ResponseShape
  private readonly translating: boolean
  /** The open Anthropic block, or -1 while none is open. */
  private block = -1
  private blockKind: "text" | "thinking" | undefined
  private terminated = false
  private sawTool = false
  /** Tool calls being accumulated, keyed by the upstream's slot. */
  private readonly tools = new Map<number, PendingTool>()
  private nextOrder = 0

  constructor(shape: ResponseShape) {
    this.shape = shape
    // Always translating: the client's own vocabulary is re-emitted from the IR even when the
    // upstream already speaks it, so no upstream-only event reaches the client untouched.
    this.translating = true
  }

  /** Events every Anthropic client needs before the first delta. */
  preamble(): string {
    if (!this.translating || this.shape.client !== "anthropic") return ""
    return named("message_start", {
      type: "message_start",
      message: {
        id: `msg_${Date.now()}`,
        type: "message",
        role: "assistant",
        model: "",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    })
  }

  /** Rewrites one upstream event. Empty when nothing should reach the client. */
  translate(event: { event?: string; data: string }): string {
    // Nothing may follow a terminator or an error: the client treats any later event as a hard
    // failure ("Provider emitted ... after the terminal event") and drops the whole turn.
    if (!this.translating || this.terminated) return ""
    const data = event.data.trim()
    if (!data) return ""
    // `[DONE]` is the upstream's own terminator. Handling it here, and again at the end of the
    // stream, is what used to produce two `message_stop` events.
    if (data === "[DONE]") return this.finish()
    const value = parseJSON(data)
    if (!isRecord(value)) return ""
    let output = ""
    for (const piece of readStreamPieces(this.shape.upstream, value)) output += this.write(piece)
    return output
  }

  /** Closes whatever is open and emits the client's terminator, at most once. */
  finish(reason: "stop" | "length" | "tool" | "unknown" = "stop"): string {
    if (!this.translating || this.terminated) return ""
    this.terminated = true
    // The upstream may end a tool-calling turn with a plain `stop`; the client still has to know
    // it must run the tools, so a stream that collected one ends as a tool turn.
    const ended = this.sawTool && reason === "stop" ? "tool" : reason
    // Order matters: both helpers advance `this.block`, so the open block has to be closed while
    // its index is still current. Evaluating the tools first closed the wrong block.
    let output = this.closeBlock()
    output += this.renderTools()
    if (this.shape.client === "anthropic") {
      const stop = ended === "tool" ? "tool_use" : ended === "length" ? "max_tokens" : "end_turn"
      output += named("message_delta", { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 0 } })
      output += named("message_stop", { type: "message_stop" })
      return output
    }
    if (this.shape.client === "openai") {
      output += sse({
        choices: [{ index: 0, delta: {}, finish_reason: ended === "tool" ? "tool_calls" : ended === "length" ? "length" : "stop" }],
      })
      return output + "data: [DONE]\n\n"
    }
    // Gemini signals the end in the body of a chunk; without it the SDK reports a truncated stream
    // even though every byte of content arrived.
    const finishReason = ended === "length" ? "MAX_TOKENS" : "STOP"
    return output + sse({ candidates: [{ content: { role: "model", parts: [] }, finishReason, index: 0 }] })
  }

  /**
   * An error event in the client's own vocabulary, so its SDK can surface it. Once the stream has
   * already ended there is nothing to report: a client treats any event after the terminator as a
   * hard failure, which would replace the real reason with "event after terminal".
   */
  error(message: string): string {
    if (!this.translating || this.terminated) return ""
    this.terminated = true
    // An error means the answer never completed, so its tools are not trustworthy: emitting them
    // would ask the client to run a tool whose arguments may be cut off mid-stream.
    this.tools.clear()
    const output = this.closeBlock()
    // Delegated rather than written out again: the non-translated path already knew the right
    // shape per client, and two copies of it drifted (this one said `api_error` where the client
    // expects `invalid_request_error`, which the client reported as an internal error).
    const responses = this.shape.client === "responses"
    const protocol = responses ? "openai" : (this.shape.client as Protocol)
    return output + postCommitError(protocol, message, responses)
  }

  private write(piece: StreamPiece): string {
    if (piece.kind === "finish") return this.finish(piece.reason)
    // Tools are collected for every client, before any per-client shaping: they are emitted whole
    // once the answer ends, because no client can accept interleaved partial arguments.
    if (piece.kind === "call") {
      this.sawTool = true
      const existing = this.tools.get(piece.index)
      // A lax upstream may reuse a stream slot for a different call once the first is finished.
      // Appending to the old buffer would concatenate two objects into invalid JSON, so a call
      // that names a different tool gets its own entry and keeps its own arguments.
      const reuse = existing !== undefined && piece.id !== undefined && existing.id !== piece.id
      if (reuse) {
        // Keep the displaced call where it was in the answer's order: slots are a routing detail,
        // and the client should see the tools in the order they were called.
        this.tools.set(this.freshSlot(), existing)
      }
      const next: PendingTool = reuse || existing === undefined
        ? { id: piece.id ?? `tool_${piece.index}`, name: piece.name ?? "", args: piece.args ?? "", order: this.nextOrder++ }
        : { ...existing, name: piece.name ?? existing.name, args: existing.args + (piece.args ?? "") }
      this.tools.set(piece.index, next)
      return ""
    }
    if (this.shape.client === "google") return writeGooglePiece(piece)
    if (this.shape.client === "openai") return writeOpenAIPiece(piece)
    return this.writeAnthropic(piece)
  }

  /** A slot beyond every key in use, so a displaced call cannot collide with a later one. */
  private freshSlot(): number {
    return Math.max(-1, ...this.tools.keys()) + 1
  }

  /** Tools in the order the upstream first named them, whatever slots they ended up on. */
  private orderedTools(): PendingTool[] {
    return [...this.tools.values()].sort((left, right) => left.order - right.order)
  }

  private writeAnthropic(piece: Extract<StreamPiece, { kind: "text" | "reasoning" }>): string {
    const kind = piece.kind === "text" ? "text" : "thinking"
    const opened = this.openBlock(kind, () =>
      named("content_block_start", {
        type: "content_block_start",
        index: this.block,
        content_block: kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" },
      }),
    )
    const delta =
      piece.kind === "text"
        ? { type: "text_delta", text: piece.text }
        : { type: "thinking_delta", thinking: piece.text }
    return opened + named("content_block_delta", { type: "content_block_delta", index: this.block, delta })
  }

  /**
   * Emits the buffered tools in the client's own vocabulary. Each client expresses a tool call
   * differently, so a shared renderer would hand two of them events they cannot parse.
   */
  private renderTools(): string {
    if (this.shape.client === "openai") return this.openaiTools()
    if (this.shape.client === "google") return this.googleTools()
    return this.flushTools()
  }

  /**
   * OpenAI takes each call as one delta carrying the complete argument string. The `index` here is
   * OpenAI's own stream slot for the call, so it has to count from zero per call: reusing the
   * Anthropic block counter gave every call index 0, which merged them into one malformed call.
   */
  private openaiTools(): string {
    let output = ""
    let slot = 0
    for (const tool of this.orderedTools()) {
      output += sse({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: slot++,
                  id: tool.id,
                  type: "function",
                  function: { name: tool.name, arguments: tool.args || "{}" },
                },
              ],
            },
          },
        ],
      })
    }
    this.tools.clear()
    return output
  }

  /** Anthropic takes a block per call, opened, filled and closed, with client-local indexes. */
  private flushTools(): string {
    let output = ""
    for (const tool of this.orderedTools()) {
      this.block = this.nextIndex()
      output += named("content_block_start", {
        type: "content_block_start",
        index: this.block,
        content_block: { type: "tool_use", id: tool.id, name: tool.name, input: {} },
      })
      if (tool.args) {
        output += named("content_block_delta", {
          type: "content_block_delta",
          index: this.block,
          delta: { type: "input_json_delta", partial_json: tool.args },
        })
      }
      output += named("content_block_stop", { type: "content_block_stop", index: this.block })
    }
    this.tools.clear()
    return output
  }

  /** Emits the buffered tool calls in the Gemini shape, at the end of the stream. */
  private googleTools(): string {
    let output = ""
    for (const tool of this.orderedTools()) {
      output += sse({
        candidates: [
          {
            content: { role: "model", parts: [{ functionCall: { name: tool.name || tool.id, args: parseJSON(tool.args || "{}") ?? {} } }] },
            index: 0,
          },
        ],
      })
    }
    this.tools.clear()
    return output
  }

  /** Opens a block of `kind`, closing the previous one first. No-op while it is already open. */
  private openBlock(kind: "text" | "thinking", start: () => string): string {
    if (this.blockKind === kind) return ""
    const output = this.closeBlock()
    this.block = this.nextIndex()
    this.blockKind = kind
    return output + start()
  }

  private closeBlock(): string {
    if (this.blockKind === undefined || this.block < 0) return ""
    const index = this.block
    this.blockKind = undefined
    return named("content_block_stop", { type: "content_block_stop", index })
  }

  /** Block indexes are client-local counters, never the upstream's own slot numbers. */
  private nextIndex(): number {
    return this.block + 1
  }
}
