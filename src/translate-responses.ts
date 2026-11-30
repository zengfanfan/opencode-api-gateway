/**
 * The OpenAI Responses shape, read into and written out of the same `ChatRequest` the other three
 * shapes use. Kept apart from `translate-chat.ts` so neither file carries two vocabularies at once.
 *
 * Only the conversation-carrying subset is supported: `store`, `conversation` and
 * `previous_response_id` are state, which this gateway does not keep (requirements §4 item 4).
 */
import { isRecord } from "./protocols"
import type { ChatMessage, ChatRequest, ChatTool, ContentPart, ToolChoice } from "./translate-chat"

/** A client asking the gateway to remember the turn. Refused rather than silently ignored. */
export function readResponsesState(value: Record<string, unknown>): string | undefined {
  if (value.store === true) return "store"
  if (typeof value.conversation === "string" && value.conversation) return "conversation"
  if (isRecord(value.conversation)) return "conversation"
  if (typeof value.previous_response_id === "string" && value.previous_response_id) return "previous_response_id"
  return undefined
}

export function parseResponses(value: Record<string, unknown>): Omit<ChatRequest, "model" | "effort" | "stream"> & { model: string } | undefined {
  const input = value.input
  const messages: ChatMessage[] = []
  if (typeof input === "string") {
    if (input) messages.push({ role: "user", parts: [{ type: "text", text: input }] })
  } else if (Array.isArray(input)) {
    let pending: ContentPart[] = []
    for (const item of input) {
      if (!isRecord(item)) continue
      const type = text(item.type)
      if (type === "function_call_output") {
        const id = text(item.call_id) ?? ""
        messages.push({ role: "user", parts: [{ type: "tool-result", id, content: flatten(item.output), isError: false }] })
        continue
      }
      const role = text(item.role) === "assistant" ? "assistant" : "user"
      const parts = responsesParts(item)
      if (parts.length) messages.push({ role, parts })
      pending = []
    }
    void pending
  } else {
    return undefined
  }
  return {
    model: text(value.model) ?? "",
    system: text(value.instructions) ?? undefined,
    messages,
    tools: responsesTools(value.tools),
    toolChoice: responsesToolChoice(value.tool_choice),
    maxTokens: number(value.max_output_tokens),
    temperature: number(value.temperature),
    topP: number(value.top_p),
    stop: undefined,
  }
}

/** Renders a request as the Responses body. `model` and `effort` come from the tier cell. */
export function renderResponses(request: ChatRequest): Record<string, unknown> {
  const input: unknown[] = []
  for (const message of request.messages) {
    if (message.role === "assistant") {
      const body = joinText(message.parts)
      if (body) input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: body }] })
      for (const part of message.parts) {
        if (part.type !== "tool-call") continue
        input.push({ type: "function_call", call_id: part.id, name: part.name, arguments: part.args })
      }
      continue
    }
    const results = message.parts.filter((part) => part.type === "tool-result")
    const rest = message.parts.filter((part) => part.type !== "tool-result")
    for (const part of results) input.push({ type: "function_call_output", call_id: part.id, output: part.content })
    const body = joinText(rest)
    if (body) input.push({ type: "message", role: "user", content: [{ type: "input_text", text: body }] })
  }
  const out: Record<string, unknown> = { model: request.model, input, stream: request.stream }
  if (request.system) out.instructions = request.system
  if (request.tools.length) {
    out.tools = request.tools.map((tool) => ({
      type: "function",
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      parameters: tool.parameters ?? { type: "object", properties: {} },
    }))
  }
  if (request.toolChoice) out.tool_choice = responsesToolChoiceOut(request.toolChoice)
  if (request.maxTokens !== undefined) out.max_output_tokens = request.maxTokens
  if (request.temperature !== undefined) out.temperature = request.temperature
  if (request.topP !== undefined) out.top_p = request.topP
  return out
}

// ---------------------------------------------------------------- shared pieces

function responsesParts(item: Record<string, unknown>): ContentPart[] {
  const parts: ContentPart[] = []
  const content = item.content
  if (typeof content === "string") {
    if (content) parts.push({ type: "text", text: content })
    return parts
  }
  for (const block of Array.isArray(content) ? content : []) {
    if (!isRecord(block)) continue
    const body = text(block.text)
    if (body) parts.push({ type: "text", text: body })
  }
  return parts
}

function responsesTools(value: unknown): ChatTool[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!isRecord(item)) return []
    const name = text(item.name)
    if (!name) return []
    return [{ name, description: text(item.description), parameters: item.parameters }]
  })
}

function responsesToolChoice(value: unknown): ToolChoice | undefined {
  if (typeof value === "string" && (value === "auto" || value === "none" || value === "required")) return value
  if (isRecord(value)) {
    const name = text(value.name)
    if (name) return { name }
  }
  return undefined
}

function responsesToolChoiceOut(choice: ToolChoice): unknown {
  if (typeof choice === "string") return choice
  return { type: "function", name: choice.name }
}

function flatten(value: unknown): string {
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    return value.flatMap((item) => (isRecord(item) && typeof item.text === "string" ? [item.text] : typeof item === "string" ? [item] : [])).join("\n")
  }
  if (isRecord(value) && typeof value.text === "string") return value.text
  return ""
}

function joinText(parts: ContentPart[]): string {
  return parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}
