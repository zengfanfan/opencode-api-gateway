import { object, type Format, type Json } from "../domain"
import { list, record, str, textOf } from "./request"

export type Piece =
  | { kind: "visible" | "reasoning"; value: string }
  | { kind: "tool"; slot: number; id: string; name: string; raw: string; complete?: boolean }
  | { kind: "usage"; input?: number; output?: number; source: string }
  | { kind: "done"; reason: string }
  | { kind: "error" }

export function packet(event: string): Json | undefined {
  const lines = event.split(/\r\n|\r|\n/)
  const data = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n")
  const error = lines.some((line) => /^event:\s*error\s*$/.test(line))
  if (!data) return error ? { type: "error" } : undefined
  if (data === "[DONE]") return { type: "[DONE]" }
  try {
    const value = record(JSON.parse(data))
    return error ? { ...value, type: "error" } : value
  } catch {
    return { type: "error" }
  }
}

const statusNames = new Map([
  ["invalid_request_error", 400], ["authentication_error", 401], ["invalid_api_key", 401],
  ["unauthorized", 401], ["permission_error", 403], ["forbidden", 403],
  ["rate_limit_error", 429], ["rate_limit_exceeded", 429], ["rate_limited", 429],
  ["too_many_requests", 429], ["resource_exhausted", 429], ["overloaded_error", 500],
])

// Keep provider text out of both the scheduler and the translated error.
export function failureStatus(body: Json) {
  const response = record(body.response)
  for (const value of [record(body.error), record(response.error), response, body]) {
    for (const field of [value.status, value.status_code, value.code, value.type]) {
      if (typeof field !== "string" && typeof field !== "number") continue
      if (/^[45]\d\d$/.test(String(field))) return Number(field)
      const status = statusNames.get(String(field).toLowerCase())
      if (status) return status
    }
  }
  return 502
}

export function pieces(body: Json, format: Format): Piece[] {
  const out: Piece[] = []
  const envelope = record(body.response ?? body.message ?? body)
  const usage = record(envelope.usage ?? body.usage ?? body.usageMetadata)
  if (Object.keys(usage).length) {
    const input = usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokenCount
    const output = usage.output_tokens ?? usage.completion_tokens ?? usage.candidatesTokenCount
    out.push({
      kind: "usage",
      input: typeof input === "number" ? input : undefined,
      output: typeof output === "number" ? output : undefined,
      source: str(record(usage.opencode).billing_source),
    })
  }
  function emit(value: unknown, reasoning = false) {
    if (typeof value === "string" && value) out.push({ kind: reasoning ? "reasoning" : "visible", value })
  }
  function call(slot: number, fn: Json, id: unknown, raw: unknown) {
    out.push({ kind: "tool", slot, id: str(id), name: str(fn.name), raw: str(raw) })
  }
  function finish(reason: unknown) {
    if (reason) out.push({ kind: "done", reason: str(reason) })
  }
  const failure = body.error ?? envelope.error
  const populated = object(failure) ? Object.keys(failure).length > 0 : !!failure
  if (populated || body.type === "error" || body.type === "response.failed") return [{ kind: "error" }]
  if (body.type === "[DONE]") return [{ kind: "done", reason: "" }]
  if (format === "chat") {
    const first = list(body.choices)[0] ?? {}
    const msg = record(first.delta ?? first.message)
    emit(msg.reasoning_content ?? msg.reasoning, true)
    emit(textOf(msg.content) || msg.refusal)
    list(msg.tool_calls).forEach((tool, i) => {
      const fn = record(tool.function)
      call(Number(tool.index ?? i), fn, tool.id, fn.arguments)
    })
    finish(first.finish_reason)
  } else if (format === "messages") {
    const delta = record(body.delta)
    const index = Number(body.index ?? 0)
    const blocks = body.content_block ? [record(body.content_block)] : list(body.content)
    blocks.forEach((block, i) => {
      emit(block.text)
      emit(block.thinking, true)
      if (block.type === "tool_use" || block.type === "server_tool_use") {
        call(index + i, block, block.id, Object.keys(record(block.input)).length ? JSON.stringify(block.input) : "")
      }
    })
    emit(delta.thinking, true)
    emit(delta.text)
    if (delta.type === "input_json_delta") call(index, {}, "", delta.partial_json)
    finish(delta.stop_reason ?? body.stop_reason)
    if (body.type === "message_stop") finish("stop")
  } else if (format === "google") {
    const candidate = list(body.candidates)[0] ?? {}
    list(record(candidate.content).parts).forEach((block, i) => {
      emit(block.text, !!block.thought)
      const fn = record(block.functionCall)
      if (fn.name) call(i, fn, fn.id, JSON.stringify(fn.args ?? {}))
    })
    finish(candidate.finishReason)
  } else {
    const item = record(body.item)
    const slot = Number(body.output_index ?? 0)
    if (body.type === "response.output_text.delta" || body.type === "response.refusal.delta") emit(body.delta)
    if (body.type === "response.reasoning_summary_text.delta" || body.type === "response.reasoning_text.delta")
      emit(body.delta, true)
    if (body.type === "response.output_item.added" && item.type === "function_call")
      call(slot, item, item.call_id ?? item.id, item.arguments)
    if (body.type === "response.function_call_arguments.delta") call(slot, {}, "", body.delta)
    // Some Responses endpoints send the final argument string without deltas.
    if (
      body.type === "response.function_call_arguments.done" ||
      (body.type === "response.output_item.done" && item.type === "function_call")
    ) {
      out.push({
        kind: "tool",
        slot,
        id: str(item.call_id),
        name: str(item.name),
        raw: str(body.arguments ?? item.arguments),
        complete: true,
      })
    }
    if (body.type === "response.completed" || body.status === "completed") finish("stop")
    if (body.type === "response.incomplete" || body.status === "incomplete")
      finish(record(envelope.incomplete_details).reason ?? "length")
    list(body.output).forEach((block, i) => {
      if (block.type === "function_call") call(i, block, block.call_id ?? block.id, block.arguments)
      emit(textOf(block.summary), true)
      emit(textOf(block.content))
    })
  }
  return out
}

export function inspect(event: string, format: Format) {
  const body = packet(event)
  if (!body) return "other"
  const changes = pieces(body, format)
  for (const kind of ["error", "tool", "visible", "done", "reasoning"] as const) {
    if (changes.some((piece) => piece.kind === kind)) return kind
  }
  return "other"
}
