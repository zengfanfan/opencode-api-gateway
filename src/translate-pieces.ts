/**
 * The pieces one upstream stream event carries, and the per-client renderers for them. Kept apart
 * from `StreamTranslator` so the stream state machine and the wire formats can be read separately.
 */
import { isRecord } from "./protocols"
import type { ChatProtocol } from "./translate-chat"

/** Reads one object field as a plain record, defaulting to an empty one. */
function record(value: unknown): Record<string, any> {
  return isRecord(value) ? value : {}
}

export type StreamPiece =
  | { kind: "text"; text: string }
  | { kind: "reasoning"; text: string }
  | { kind: "call"; index: number; id?: string; name?: string; args?: string }
  | { kind: "finish"; reason: "stop" | "length" | "tool" | "unknown" }

/** Reads every piece one upstream event carries; a delta may hold several parallel tool calls. */
export function readStreamPieces(protocol: ChatProtocol, value: Record<string, unknown>): StreamPiece[] {
  if (protocol === "openai") {
    const choice = Array.isArray(value.choices) ? value.choices[0] : undefined
    if (!isRecord(choice)) return []
    const delta = record(choice.delta)
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) return [{ kind: "reasoning", text: delta.reasoning_content }]
    if (typeof delta.content === "string" && delta.content) return [{ kind: "text", text: delta.content }]
    if (Array.isArray(delta.tool_calls)) {
      const calls = delta.tool_calls.flatMap((call, position): StreamPiece[] => {
        if (!isRecord(call)) return []
        const fn = record(call.function)
        return [{
          kind: "call",
          index: num(call.index) ?? position,
          id: typeof call.id === "string" ? call.id : undefined,
          name: typeof fn.name === "string" && fn.name ? fn.name : undefined,
          args: typeof fn.arguments === "string" && fn.arguments ? fn.arguments : undefined,
        }]
      })
      if (calls.length) return calls
    }
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) return [{ kind: "finish", reason: finishFrom(choice.finish_reason, false) }]
    return []
  }
  if (protocol === "anthropic") {
    const type = typeof value.type === "string" ? value.type : ""
    if (type === "content_block_start" && isRecord(value.content_block)) {
      const block = value.content_block
      if (block.type === "tool_use" && typeof block.name === "string") {
        return [{ kind: "call", index: num(value.index) ?? 0, id: typeof block.id === "string" ? block.id : undefined, name: block.name }]
      }
      if (block.type === "text" && typeof block.text === "string" && block.text) return [{ kind: "text", text: block.text }]
      return []
    }
    if (type === "content_block_delta" && isRecord(value.delta)) {
      const delta = value.delta
      if (typeof delta.text === "string" && delta.text) return [{ kind: "text", text: delta.text }]
      if (typeof delta.thinking === "string" && delta.thinking) return [{ kind: "reasoning", text: delta.thinking }]
      if (typeof delta.partial_json === "string" && delta.partial_json) return [{ kind: "call", index: num(value.index) ?? 0, args: delta.partial_json }]
      return []
    }
    if (type === "message_delta" && isRecord(value.delta) && value.delta.stop_reason !== undefined) {
      return [{ kind: "finish", reason: finishFrom(value.delta.stop_reason, false) }]
    }
    return []
  }
  // No upstream shape currently reads Gemini: a tier sends the caller's own shape to OpenCode, and
  // CommandCode only speaks OpenAI or Anthropic. Kept so a future Gemini upstream has a reader.
  const candidate = Array.isArray(value.candidates) ? value.candidates[0] : undefined
  if (!isRecord(candidate)) return []
  const content = record(candidate.content)
  const pieces: StreamPiece[] = []
  for (const part of Array.isArray(content.parts) ? content.parts : []) {
    if (!isRecord(part)) continue
    if (isRecord(part.functionCall) && typeof part.functionCall.name === "string") {
      pieces.push({ kind: "call", index: pieces.length, id: part.functionCall.name, name: part.functionCall.name, args: JSON.stringify(part.functionCall.args ?? {}) })
    } else if (typeof part.text === "string" && part.text) {
      pieces.push(part.thought === true ? { kind: "reasoning", text: part.text } : { kind: "text", text: part.text })
    }
  }
  if (pieces.length) return pieces
  if (candidate.finishReason !== undefined) return [{ kind: "finish", reason: finishFrom(candidate.finishReason, false) }]
  return []
}

export function writeOpenAIPiece(piece: Exclude<StreamPiece, { kind: "finish" }>): string {
  if (piece.kind === "text") return sse({ choices: [{ index: 0, delta: { content: piece.text } }] })
  if (piece.kind === "reasoning") return sse({ choices: [{ index: 0, delta: { reasoning_content: piece.text } }] })
  return sse({
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: piece.index,
              ...(piece.id ? { id: piece.id } : {}),
              type: "function",
              function: { ...(piece.name ? { name: piece.name } : {}), arguments: piece.args ?? "" },
            },
          ],
        },
      },
    ],
  })
}

/** Text and reasoning only: tool calls are collected first and rendered whole by `googleTools`. */
export function writeGooglePiece(piece: Extract<StreamPiece, { kind: "text" | "reasoning" }>): string {
  if (piece.kind === "reasoning") return sse({ candidates: [{ content: { role: "model", parts: [{ text: piece.text, thought: true }] }, index: 0 }] })
  return sse({ candidates: [{ content: { role: "model", parts: [{ text: piece.text }] }, index: 0 }] })
}

export function sse(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`
}

export function named(event: string, value: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`
}

export function finishFrom(value: unknown, hasCalls: boolean): "stop" | "length" | "tool" | "unknown" {
  if (hasCalls) return "tool"
  if (typeof value !== "string") return "unknown"
  if (["tool_calls", "tool_use", "function_call"].includes(value)) return "tool"
  if (["length", "max_tokens", "MAX_TOKENS"].includes(value)) return "length"
  return "stop"
}

export function parseJSON(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

/** A finite number, or undefined: shared by both readers so one definition decides. */
export function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}
