import type { Format, Json } from "../domain"
import { args } from "./request"
import type { Piece } from "./events"

type Call = { id: string; name: string; raw: string }
type Segment = { kind: "reasoning" | "visible"; value: string }

// Only release executable arguments after a clean finish. Parallel calls may
// interleave fragments, and a failed stream must never start a partial tool.
export class Output {
  readonly id = "gw_" + crypto.randomUUID().replaceAll("-", "")
  readonly created = Math.floor(Date.now() / 1000)
  readonly calls: Call[] = []
  readonly active = new Map<number, Call>()
  readonly segments: Segment[] = []
  input = 0
  output = 0
  reason = ""
  sequence = 0
  constructor(
    readonly format: Format,
    readonly model: string,
    readonly billing: (source: string) => void,
  ) {}

  get length() {
    return ["length", "MAX_TOKENS", "max_tokens", "max_output_tokens"].includes(this.reason)
  }

  get filtered() {
    return ["content_filter", "SAFETY", "RECITATION", "refusal"].includes(this.reason)
  }

  get usage() {
    return { input_tokens: this.input, output_tokens: this.output }
  }

  get chatUsage() {
    return { prompt_tokens: this.input, completion_tokens: this.output, total_tokens: this.input + this.output }
  }

  get chatStop() {
    if (this.filtered) return "content_filter"
    if (this.length) return "length"
    return this.calls.length ? "tool_calls" : "stop"
  }

  get messageStop() {
    if (this.filtered) return "refusal"
    if (this.length) return "max_tokens"
    if (this.reason === "stop_sequence") return "stop_sequence"
    return this.calls.length ? "tool_use" : "end_turn"
  }

  get tools() {
    if (this.filtered || this.length) return []
    return this.calls.map((call) => {
      if (!call.name) throw new Error("Incomplete upstream tool call")
      const input = args(call.raw)
      return { id: call.id, name: call.name, input, raw: call.raw || "{}" }
    })
  }

  get items(): Json[] {
    return [
      ...this.segments.map((segment, i) => this.item(segment, i, true)),
      ...this.tools.map((call) => ({
        type: "function_call",
        id: "fc_" + call.id,
        call_id: call.id,
        name: call.name,
        arguments: call.raw,
        status: "completed",
      })),
    ]
  }

  item(segment: Segment, index: number, done: boolean): Json {
    const id = this.id + "_" + index
    const text = segment.value
    if (segment.kind === "reasoning")
      return { type: "reasoning", id, summary: done ? [{ type: "summary_text", text }] : [] }
    return {
      type: "message",
      id,
      role: "assistant",
      status: done ? "completed" : "in_progress",
      content: done ? [{ type: "output_text", text, annotations: [] }] : [],
    }
  }

  body(): Json {
    const base = { id: this.id, model: this.model }
    const tools = this.tools
    if (this.format === "messages") {
      const content: Json[] = this.segments.map((s) =>
        s.kind === "reasoning" ? { type: "thinking", thinking: s.value } : { type: "text", text: s.value },
      )
      for (const { id, name, input } of tools) content.push({ type: "tool_use", id, name, input })
      return {
        ...base,
        type: "message",
        role: "assistant",
        content,
        usage: this.usage,
        stop_reason: this.messageStop,
        stop_sequence: null,
      }
    }
    if (this.format === "responses") {
      const incomplete = this.length || this.filtered
      return {
        ...base,
        object: "response",
        created_at: this.created,
        status: incomplete ? "incomplete" : "completed",
        output: this.items,
        incomplete_details: incomplete ? { reason: this.filtered ? "content_filter" : "max_output_tokens" } : null,
        usage: { ...this.usage, total_tokens: this.input + this.output },
      }
    }
    if (this.format === "google") {
      const parts: Json[] = this.segments.map((s) => ({ text: s.value, thought: s.kind === "reasoning" || undefined }))
      for (const { id, name, input } of tools) parts.push({ functionCall: { name, args: input, id } })
      return {
        candidates: [
          {
            content: { role: "model", parts },
            finishReason: this.length ? "MAX_TOKENS" : this.filtered ? "SAFETY" : "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: this.input,
          candidatesTokenCount: this.output,
          totalTokenCount: this.input + this.output,
        },
      }
    }
    const combined = (kind: Segment["kind"]) =>
      this.segments
        .filter((s) => s.kind === kind)
        .map((s) => s.value)
        .join("")
    const message = {
      role: "assistant",
      content: combined("visible") || null,
      reasoning_content: combined("reasoning") || undefined,
      tool_calls: tools.length
        ? tools.map((t) => ({ id: t.id, type: "function", function: { name: t.name, arguments: t.raw } }))
        : undefined,
    }
    return {
      ...base,
      object: "chat.completion",
      created: this.created,
      choices: [{ index: 0, message, finish_reason: this.chatStop }],
      usage: this.chatUsage,
    }
  }

  event(type: string, data: Json = {}) {
    const sequence_number = this.format === "responses" ? this.sequence++ : undefined
    return "event: " + type + "\ndata: " + JSON.stringify({ type, sequence_number, ...data }) + "\n\n"
  }

  chunk(delta: Json, finish_reason: string | null = null) {
    const chunk = {
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason }],
      usage: finish_reason ? this.chatUsage : undefined,
    }
    return "data: " + JSON.stringify(chunk) + "\n\n"
  }

  start() {
    if (this.format === "chat") return this.chunk({ role: "assistant" })
    if (this.format === "messages")
      return this.event("message_start", {
        message: {
          id: this.id,
          type: "message",
          role: "assistant",
          model: this.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: this.usage,
        },
      })
    if (this.format === "responses")
      return this.event("response.created", {
        response: {
          id: this.id,
          object: "response",
          created_at: this.created,
          model: this.model,
          status: "in_progress",
          output: [],
        },
      })
    return ""
  }

  closeSegment() {
    const index = this.segments.length - 1
    const segment = this.segments[index]
    if (!segment) return ""
    if (this.format === "messages") return this.event("content_block_stop", { index })
    if (this.format !== "responses") return ""
    const item = this.item(segment, index, true)
    const ref = { item_id: item.id, output_index: index }
    const text = segment.value
    const close =
      segment.kind === "reasoning"
        ? this.event("response.reasoning_summary_text.done", { ...ref, summary_index: 0, text }) +
          this.event("response.reasoning_summary_part.done", {
            ...ref,
            summary_index: 0,
            part: { type: "summary_text", text },
          })
        : this.event("response.output_text.done", { ...ref, content_index: 0, text }) +
          this.event("response.content_part.done", {
            ...ref,
            content_index: 0,
            part: { type: "output_text", text, annotations: [] },
          })
    return close + this.event("response.output_item.done", { output_index: index, item })
  }

  accept(piece: Piece): string {
    if (piece.kind === "error") throw new Error("Upstream stream error")
    if (piece.kind === "usage") {
      this.input = piece.input ?? this.input
      this.output = piece.output ?? this.output
      if (piece.source) this.billing(piece.source)
      return ""
    }
    if (piece.kind === "done") {
      if (!this.reason || (piece.reason && piece.reason !== "stop")) this.reason = piece.reason || "stop"
      return ""
    }
    if (piece.kind === "tool") {
      const prior = this.active.get(piece.slot)
      if (piece.complete && prior) {
        prior.name ||= piece.name
        prior.raw = piece.raw || prior.raw
        if (piece.id) prior.id = piece.id
        return ""
      }
      if (!prior || (piece.id && piece.id !== prior.id) || (piece.name && prior.name && !piece.id)) {
        // The slot can be reused. Keep output order independent of slot ownership.
        const call = { id: piece.id || "call_" + crypto.randomUUID(), name: piece.name, raw: piece.raw }
        this.calls.push(call)
        this.active.set(piece.slot, call)
      } else {
        prior.name ||= piece.name
        prior.raw += piece.raw
      }
      return ""
    }
    const thinking = piece.kind === "reasoning"
    const fresh = this.segments.at(-1)?.kind !== piece.kind
    const before = fresh ? this.closeSegment() : ""
    if (fresh) this.segments.push({ kind: piece.kind, value: "" })
    const index = this.segments.length - 1
    const segment = this.segments[index]!
    const text = piece.value
    segment.value += text
    if (this.format === "chat") return this.chunk(thinking ? { reasoning_content: text } : { content: text })
    if (this.format === "messages") {
      const content_block = thinking ? { type: "thinking", thinking: "" } : { type: "text", text: "" }
      const delta = thinking ? { type: "thinking_delta", thinking: text } : { type: "text_delta", text }
      return (
        before +
        (fresh ? this.event("content_block_start", { index, content_block }) : "") +
        this.event("content_block_delta", { index, delta })
      )
    }
    if (this.format === "google")
      return (
        "data: " +
        JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text, thought: thinking }] } }] }) +
        "\n\n"
      )
    const item = this.item(segment, index, false)
    const ref = { output_index: index, item_id: item.id }
    let wire = before
    if (fresh) {
      wire += this.event("response.output_item.added", { output_index: index, item })
      wire += thinking
        ? this.event("response.reasoning_summary_part.added", {
            ...ref,
            summary_index: 0,
            part: { type: "summary_text", text: "" },
          })
        : this.event("response.content_part.added", {
            ...ref,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          })
    }
    return (
      wire +
      (thinking
        ? this.event("response.reasoning_summary_text.delta", { ...ref, summary_index: 0, delta: text })
        : this.event("response.output_text.delta", { ...ref, content_index: 0, delta: text }))
    )
  }

  finish() {
    const tools = this.tools
    let wire = this.closeSegment()
    if (this.format === "chat") {
      if (tools.length)
        wire += this.chunk({
          tool_calls: tools.map((tool, index) => ({
            index,
            id: tool.id,
            type: "function",
            function: { name: tool.name, arguments: tool.raw },
          })),
        })
      return wire + this.chunk({}, this.chatStop) + "data: [DONE]\n\n"
    }
    if (this.format === "messages") {
      for (const [slot, tool] of tools.entries()) {
        const index = this.segments.length + slot
        wire += this.event("content_block_start", {
          index,
          content_block: { type: "tool_use", id: tool.id, name: tool.name, input: {} },
        })
        wire += this.event("content_block_delta", {
          index,
          delta: { type: "input_json_delta", partial_json: tool.raw },
        })
        wire += this.event("content_block_stop", { index })
      }
      return (
        wire +
        this.event("message_delta", {
          delta: { stop_reason: this.messageStop, stop_sequence: null },
          usage: this.usage,
        }) +
        this.event("message_stop")
      )
    }
    if (this.format === "google") {
      const parts = tools.map((t) => ({ functionCall: { name: t.name, args: t.input, id: t.id } }))
      return (
        "data: " +
        JSON.stringify({
          candidates: [{ content: { role: "model", parts }, finishReason: this.length ? "MAX_TOKENS" : "STOP" }],
        }) +
        "\n\n"
      )
    }
    const response = this.body()
    for (const [output_index, item] of this.items.entries()) {
      if (item.type !== "function_call") continue
      const ref = { output_index, item_id: item.id }
      wire += this.event("response.output_item.added", {
        output_index,
        item: { ...item, arguments: "", status: "in_progress" },
      })
      wire += this.event("response.function_call_arguments.delta", { ...ref, delta: item.arguments })
      wire += this.event("response.function_call_arguments.done", { ...ref, arguments: item.arguments })
      wire += this.event("response.output_item.done", { output_index, item })
    }
    return wire + this.event("response." + response.status, { response })
  }

  error() {
    const error = { type: "api_error", message: "Upstream response interrupted", code: "upstream_error" }
    if (this.format === "messages") return this.event("error", { error })
    if (this.format === "responses")
      return this.event("response.failed", { response: { id: this.id, status: "failed", error } })
    return "data: " + JSON.stringify({ error }) + "\n\n"
  }
}
