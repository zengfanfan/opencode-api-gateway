/**
 * Chat request translation between the three shapes the gateway exposes (OpenAI, Anthropic,
 * Google) and the one shape a mapped upstream model actually accepts. The client's URL decides
 * the shape it speaks; the model catalog decides the shape the upstream wants. Every difference
 * is normalized through `ChatRequest` here, so no caller ever has to know which upstream answered.
 *
 * Command Code is the reason this exists: it serves 12 Claude models only on `/messages` and most
 * other models only on `/chat/completions`. A tier may map either kind on any base.
 */
import { isRecord } from "./protocols"
import { parseResponses, renderResponses } from "./translate-responses"

export type ChatProtocol = "openai" | "anthropic" | "google" | "responses"

export type ContentPart =
  | { type: "text"; text: string }
  /** A data: URL or an http(s) URL; each renderer converts it to its own image shape. */
  | { type: "image"; url: string }
  | { type: "tool-call"; id: string; name: string; args: string }
  | { type: "tool-result"; id: string; content: string; isError: boolean }

export interface ChatMessage {
  role: "user" | "assistant"
  parts: ContentPart[]
}

export interface ChatTool {
  name: string
  description?: string
  parameters?: unknown
}

export type ToolChoice = "auto" | "none" | "required" | { name: string }

export interface ChatRequest {
  model: string
  system?: string
  messages: ChatMessage[]
  tools: ChatTool[]
  toolChoice?: ToolChoice
  maxTokens?: number
  temperature?: number
  topP?: number
  stop?: string[]
  /** Named reasoning effort, or null when the cell takes none. */
  effort: string | null
  stream: boolean
}

/** Reads a request body of any supported shape. Returns undefined when it is not a chat request. */
export function parseChatRequest(
  protocol: ChatProtocol,
  value: unknown,
  effort: string | null,
): ChatRequest | undefined {
  if (!isRecord(value)) return undefined
  const parsed =
    protocol === "openai"
      ? parseOpenAI(value)
      : protocol === "anthropic"
        ? parseAnthropic(value)
        : protocol === "responses"
          ? parseResponses(value)
          : parseGoogle(value)
  return parsed ? { ...parsed, effort, stream: value.stream === true } : undefined
}

interface ParsedRequest extends Omit<ChatRequest, "model" | "effort" | "stream"> {
  model: string
}

function parseOpenAI(value: Record<string, unknown>): ParsedRequest | undefined {
  const rawMessages = Array.isArray(value.messages) ? value.messages : undefined
  if (!rawMessages) return undefined
  const messages: ChatMessage[] = []
  const system: string[] = []
  for (const item of rawMessages) {
    if (!isRecord(item)) continue
    const role = text(item.role)
    if (role === "system" || role === "developer") {
      const content = flattenText(item.content)
      if (content) system.push(content)
      continue
    }
    if (role === "tool") {
      messages.push({
        role: "user",
        parts: [{ type: "tool-result", id: text(item.tool_call_id) ?? "", content: flattenText(item.content), isError: false }],
      })
      continue
    }
    const assistant = role === "assistant"
    const parts = openAIContentParts(item.content)
    if (assistant && Array.isArray(item.tool_calls)) {
      for (const call of item.tool_calls) {
        if (!isRecord(call)) continue
        const fn = isRecord(call.function) ? call.function : {}
        const name = text(fn.name)
        if (!name) continue
        parts.push({ type: "tool-call", id: text(call.id) ?? "", name, args: text(fn.arguments) ?? "{}" })
      }
    }
    if (parts.length) messages.push({ role: assistant ? "assistant" : "user", parts })
  }
  return {
    model: text(value.model) ?? "",
    system: system.length ? system.join("\n\n") : undefined,
    messages,
    tools: openAITools(value.tools),
    toolChoice: openAIToolChoice(value.tool_choice),
    maxTokens: number(value.max_completion_tokens) ?? number(value.max_tokens),
    temperature: number(value.temperature),
    topP: number(value.top_p),
    stop: stringList(value.stop),
  }
}

function parseAnthropic(value: Record<string, unknown>): ParsedRequest | undefined {
  const rawMessages = Array.isArray(value.messages) ? value.messages : undefined
  if (!rawMessages) return undefined
  const messages: ChatMessage[] = []
  for (const item of rawMessages) {
    if (!isRecord(item)) continue
    const role = text(item.role) === "assistant" ? "assistant" : "user"
    const parts: ContentPart[] = []
    if (typeof item.content === "string") {
      if (item.content) parts.push({ type: "text", text: item.content })
    } else if (Array.isArray(item.content)) {
      for (const block of item.content) {
        if (!isRecord(block)) continue
        const kind = text(block.type)
        if (kind === "text") {
          const body = text(block.text)
          if (body) parts.push({ type: "text", text: body })
        } else if (kind === "image") {
          const url = anthropicImageURL(block)
          if (url) parts.push({ type: "image", url })
        } else if (kind === "tool_use") {
          const name = text(block.name)
          if (!name) continue
          parts.push({ type: "tool-call", id: text(block.id) ?? "", name, args: JSON.stringify(block.input ?? {}) })
        } else if (kind === "tool_result") {
          parts.push({
            type: "tool-result",
            id: text(block.tool_use_id) ?? "",
            content: flattenText(block.content),
            isError: block.is_error === true,
          })
        }
      }
    }
    if (parts.length) messages.push({ role, parts })
  }
  return {
    model: text(value.model) ?? "",
    system: anthropicSystem(value.system),
    messages,
    tools: anthropicTools(value.tools),
    toolChoice: anthropicToolChoice(value.tool_choice),
    maxTokens: number(value.max_tokens),
    temperature: number(value.temperature),
    topP: number(value.top_p),
    stop: stringList(value.stop_sequences),
  }
}

function parseGoogle(value: Record<string, unknown>): ParsedRequest | undefined {
  const contents = Array.isArray(value.contents) ? value.contents : undefined
  if (!contents) return undefined
  const messages: ChatMessage[] = []
  for (const item of contents) {
    if (!isRecord(item)) continue
    const role = text(item.role) === "model" ? "assistant" : "user"
    const parts: ContentPart[] = []
    for (const part of Array.isArray(item.parts) ? item.parts : []) {
      if (!isRecord(part)) continue
      if (part.thought === true) continue
      if (typeof part.text === "string" && part.text) parts.push({ type: "text", text: part.text })
      if (isRecord(part.inlineData)) {
        const mimeType = text(part.inlineData.mimeType) ?? "application/octet-stream"
        const data = text(part.inlineData.data)
        if (data) parts.push({ type: "image", url: `data:${mimeType};base64,${data}` })
      }
      if (isRecord(part.functionCall)) {
        const name = text(part.functionCall.name)
        if (name) parts.push({ type: "tool-call", id: name, name, args: JSON.stringify(part.functionCall.args ?? {}) })
      }
      if (isRecord(part.functionResponse)) {
        const name = text(part.functionResponse.name) ?? ""
        parts.push({ type: "tool-result", id: name, content: JSON.stringify(part.functionResponse.response ?? {}), isError: false })
      }
    }
    if (parts.length) messages.push({ role, parts })
  }
  const config = isRecord(value.generationConfig) ? value.generationConfig : {}
  return {
    model: text(value.model) ?? "",
    system: googleSystem(value.systemInstruction),
    messages,
    tools: googleTools(value.tools),
    toolChoice: googleToolChoice(value.toolConfig),
    maxTokens: number(config.maxOutputTokens),
    temperature: number(config.temperature),
    topP: number(config.topP),
    stop: stringList(config.stopSequences),
  }
}

// ---------------------------------------------------------------- rendering

/** Renders a request in one upstream shape. `model` and `effort` come from the tier cell. */
export function renderChatRequest(protocol: ChatProtocol, request: ChatRequest): Record<string, unknown> {
  if (protocol === "openai") return renderOpenAI(request)
  if (protocol === "anthropic") return renderAnthropic(request)
  if (protocol === "responses") return renderResponses(request)
  return renderGoogle(request)
}

function renderOpenAI(request: ChatRequest): Record<string, unknown> {
  const messages: unknown[] = []
  if (request.system) messages.push({ role: "system", content: request.system })
  for (const message of request.messages) {
    if (message.role === "assistant") {
      const text = joinText(message.parts)
      const calls = message.parts.filter((part) => part.type === "tool-call")
      messages.push({
        role: "assistant",
        content: text || null,
        ...(calls.length
          ? {
              tool_calls: calls.map((part) => ({
                id: part.id,
                type: "function",
                function: { name: part.name, arguments: part.args },
              })),
            }
          : {}),
      })
    } else {
      const results = message.parts.filter((part) => part.type === "tool-result")
      const rest = message.parts.filter((part) => part.type !== "tool-result")
      // OpenAI requires a `role:"tool"` message to directly follow the assistant turn whose
      // tool_calls it answers. Emitting the user text first would separate the two.
      for (const part of results) messages.push({ role: "tool", tool_call_id: part.id, content: part.content })
      const content = openAIContent(rest)
      if (content) messages.push({ role: "user", content })
    }
  }
  const body: Record<string, unknown> = { model: request.model, messages, stream: request.stream }
  if (request.tools.length) {
    body.tools = request.tools.map((tool) => ({
      type: "function",
      function: { name: tool.name, ...(tool.description ? { description: tool.description } : {}), parameters: tool.parameters ?? { type: "object", properties: {} } },
    }))
    if (request.toolChoice) body.tool_choice = openAIToolChoiceOut(request.toolChoice)
  }
  if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens
  if (request.temperature !== undefined) body.temperature = request.temperature
  if (request.topP !== undefined) body.top_p = request.topP
  if (request.stop?.length) body.stop = request.stop
  if (request.effort && request.effort !== "none") body.reasoning_effort = request.effort
  return body
}

function renderAnthropic(request: ChatRequest): Record<string, unknown> {
  const messages: Array<{ role: string; content: unknown[] }> = []
  for (const message of request.messages) {
    const blocks = message.parts.flatMap((part) => anthropicBlock(part))
    if (!blocks.length) continue
    const last = messages.at(-1)
    // Anthropic requires alternating roles, and a tool_result must ride in a user turn.
    if (last && last.role === message.role) last.content.push(...blocks)
    else messages.push({ role: message.role, content: blocks })
  }
  const body: Record<string, unknown> = {
    model: request.model,
    max_tokens: request.maxTokens ?? 8192,
    messages,
    stream: request.stream,
  }
  if (request.system) body.system = request.system
  if (request.tools.length) {
    body.tools = request.tools.map((tool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      input_schema: tool.parameters ?? { type: "object", properties: {} },
    }))
    if (request.toolChoice) body.tool_choice = anthropicToolChoiceOut(request.toolChoice)
  }
  if (request.temperature !== undefined) body.temperature = request.temperature
  if (request.topP !== undefined) body.top_p = request.topP
  if (request.stop?.length) body.stop_sequences = request.stop
  if (request.effort && request.effort !== "none") {
    body.thinking = { type: "adaptive" }
    body.output_config = { effort: anthropicEffort(request.effort) }
  }
  return body
}

function renderGoogle(request: ChatRequest): Record<string, unknown> {
  const contents: unknown[] = []
  for (const message of request.messages) {
    const parts = message.parts.flatMap((part) => googlePart(part))
    if (!parts.length) continue
    const role = message.role === "assistant" ? "model" : "user"
    const last = contents.at(-1) as { role: string; parts: unknown[] } | undefined
    if (last && last.role === role) last.parts.push(...parts)
    else contents.push({ role, parts })
  }
  const body: Record<string, unknown> = { contents }
  if (request.system) body.systemInstruction = { parts: [{ text: request.system }] }
  if (request.tools.length) {
    body.tools = [
      {
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          parameters: tool.parameters ?? { type: "object", properties: {} },
        })),
      },
    ]
    if (request.toolChoice) body.toolConfig = googleToolChoiceOut(request.toolChoice)
  }
  const config: Record<string, unknown> = {}
  if (request.maxTokens !== undefined) config.maxOutputTokens = request.maxTokens
  if (request.temperature !== undefined) config.temperature = request.temperature
  if (request.topP !== undefined) config.topP = request.topP
  if (request.stop?.length) config.stopSequences = request.stop
  if (request.effort && request.effort !== "none") {
    config.thinkingConfig = { thinkingBudget: THINKING_BUDGET[request.effort] ?? THINKING_BUDGET.medium, includeThoughts: true }
  }
  if (Object.keys(config).length) body.generationConfig = config
  return body
}

// ---------------------------------------------------------------- shared pieces

/** Token budgets for each named effort, kept well inside the smallest usable output limit. */
export const THINKING_BUDGET: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32000,
}

export function anthropicEffort(effort: string): string {
  if (effort === "thinking") return "medium"
  if (effort === "minimal") return "low"
  return effort
}

function openAIContentParts(content: unknown): ContentPart[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : []
  const parts: ContentPart[] = []
  for (const item of Array.isArray(content) ? content : []) {
    if (!isRecord(item)) continue
    if (item.type === "text" && typeof item.text === "string" && item.text) parts.push({ type: "text", text: item.text })
    if (item.type === "image_url") {
      const image = isRecord(item.image_url) ? item.image_url : {}
      const url = text(image.url)
      if (url) parts.push({ type: "image", url })
    }
  }
  return parts
}

function openAIContent(parts: ContentPart[]): unknown {
  const images = parts.flatMap((part) => (part.type === "image" ? [{ type: "image_url", image_url: { url: part.url } }] : []))
  if (!images.length) return joinText(parts)
  const content: unknown[] = []
  const text = joinText(parts)
  if (text) content.push({ type: "text", text })
  content.push(...images)
  return content
}

function anthropicBlock(part: ContentPart): unknown[] {
  if (part.type === "text") return part.text ? [{ type: "text", text: part.text }] : []
  if (part.type === "image") {
    const data = dataURL(part.url)
    // Anthropic takes base64 bytes or a URL, never a bare data: string.
    if (data) return [{ type: "image", source: { type: "base64", media_type: data.mediaType, data: data.data } }]
    return [{ type: "image", source: { type: "url", url: part.url } }]
  }
  if (part.type === "tool-call") {
    return [{ type: "tool_use", id: part.id, name: part.name, input: parseJSON(part.args) ?? {} }]
  }
  return [
    {
      type: "tool_result",
      tool_use_id: part.id,
      content: part.content,
      ...(part.isError ? { is_error: true } : {}),
    },
  ]
}

function googlePart(part: ContentPart): unknown[] {
  if (part.type === "text") return part.text ? [{ text: part.text }] : []
  if (part.type === "image") {
    const data = dataURL(part.url)
    if (data) return [{ inlineData: { mimeType: data.mediaType, data: data.data } }]
    return [{ fileData: { fileUri: part.url } }]
  }
  if (part.type === "tool-call") return [{ functionCall: { name: part.name, args: parseJSON(part.args) ?? {} } }]
  return [{ functionResponse: { name: part.id, response: parseJSON(part.content) ?? { result: part.content } } }]
}

function openAITools(value: unknown): ChatTool[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!isRecord(item)) return []
    const fn = isRecord(item.function) ? item.function : isRecord(item.custom) ? item.custom : undefined
    const name = text(fn?.name)
    if (!name) return []
    return [{ name, description: text(fn?.description), parameters: fn?.parameters }]
  })
}

function anthropicTools(value: unknown): ChatTool[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!isRecord(item)) return []
    const name = text(item.name)
    if (!name) return []
    return [{ name, description: text(item.description), parameters: item.input_schema }]
  })
}

function googleTools(value: unknown): ChatTool[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!isRecord(item) || !Array.isArray(item.functionDeclarations)) return []
    return item.functionDeclarations.flatMap((declaration) => {
      if (!isRecord(declaration)) return []
      const name = text(declaration.name)
      if (!name) return []
      return [{ name, description: text(declaration.description), parameters: declaration.parameters }]
    })
  })
}

function openAIToolChoice(value: unknown): ToolChoice | undefined {
  if (typeof value === "string" && (value === "auto" || value === "none" || value === "required")) return value
  if (isRecord(value) && isRecord(value.function)) {
    const name = text(value.function.name)
    if (name) return { name }
  }
  return undefined
}

function anthropicToolChoice(value: unknown): ToolChoice | undefined {
  if (!isRecord(value)) return undefined
  if (value.type === "auto") return "auto"
  if (value.type === "any") return "required"
  if (value.type === "none") return "none"
  if (value.type === "tool") {
    const name = text(value.name)
    if (name) return { name }
  }
  return undefined
}

function googleToolChoice(value: unknown): ToolChoice | undefined {
  if (!isRecord(value) || !isRecord(value.functionCallingConfig)) return undefined
  const mode = text(value.functionCallingConfig.mode)
  const names = stringList(value.functionCallingConfig.allowedFunctionNames)
  if (mode === "AUTO") return "auto"
  if (mode === "NONE") return "none"
  if (mode === "ANY") return names?.[0] ? { name: names[0] } : "required"
  return undefined
}

function openAIToolChoiceOut(choice: ToolChoice): unknown {
  if (typeof choice === "string") return choice
  return { type: "function", function: { name: choice.name } }
}

function anthropicToolChoiceOut(choice: ToolChoice): unknown {
  // Anthropic has no "none" mode: leaving tools off entirely is how a forced-none call is expressed.
  if (choice === "auto") return { type: "auto" }
  if (choice === "required") return { type: "any" }
  if (choice === "none") return { type: "none" }
  return { type: "tool", name: choice.name }
}

function googleToolChoiceOut(choice: ToolChoice): unknown {
  const config = typeof choice === "string"
    ? { mode: choice === "auto" ? "AUTO" : choice === "none" ? "NONE" : "ANY" }
    : { mode: "ANY", allowedFunctionNames: [choice.name] }
  return { functionCallingConfig: config }
}

function anthropicSystem(value: unknown): string | undefined {
  if (typeof value === "string") return value || undefined
  if (!Array.isArray(value)) return undefined
  const text = value.flatMap((block) => (isRecord(block) && typeof block.text === "string" ? [block.text] : [])).join("\n\n")
  return text || undefined
}

function googleSystem(value: unknown): string | undefined {
  if (!isRecord(value) || !Array.isArray(value.parts)) return undefined
  const text = value.parts.flatMap((part) => (isRecord(part) && typeof part.text === "string" ? [part.text] : [])).join("\n\n")
  return text || undefined
}

function anthropicImageURL(block: Record<string, unknown>): string | undefined {
  if (!isRecord(block.source)) return undefined
  if (block.source.type === "base64") {
    const mediaType = text(block.source.media_type) ?? "application/octet-stream"
    const data = text(block.source.data) ?? ""
    return data ? `data:${mediaType};base64,${data}` : undefined
  }
  if (block.source.type === "url") return text(block.source.url)
  return undefined
}

function flattenText(value: unknown): string {
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    return value
      .flatMap((item) => (isRecord(item) && typeof item.text === "string" ? [item.text] : typeof item === "string" ? [item] : []))
      .join("\n")
  }
  if (isRecord(value) && typeof value.text === "string") return value.text
  return ""
}

function joinText(parts: ContentPart[]): string {
  return parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
}

function dataURL(url: string): { mediaType: string; data: string } | undefined {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url)
  if (!match) return undefined
  return { mediaType: match[1] ?? "application/octet-stream", data: match[3] ?? "" }
}

function parseJSON(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function stringList(value: unknown): string[] | undefined {
  if (typeof value === "string") return value ? [value] : undefined
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === "string")
  return items.length ? items : undefined
}
