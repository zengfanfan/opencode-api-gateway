import type { Pool } from "./pool"

export type Protocol = "openai" | "anthropic" | "google" | "unknown"

export { protocolFor } from "./routing"

export type EventVerdict =
  | { kind: "none" }
  | { kind: "reasoning" }
  | { kind: "visible" }
  | { kind: "finish" }
  | { kind: "error"; status?: number; message?: string }

export function classifyEvent(protocol: Protocol, event: { event?: string; data: string }): EventVerdict {
  const data = event.data.trim()
  if (!data) return { kind: "none" }
  if (data === "[DONE]") return { kind: "finish" }
  let value: unknown
  try {
    value = JSON.parse(data)
  } catch {
    return { kind: "none" }
  }
  if (isErrorEnvelope(value)) {
    return { kind: "error", status: extractStatus(value), message: errorMessage(value) }
  }
  if (event.event === "error" || event.event?.endsWith(".error")) {
    return { kind: "error", status: extractStatus(value), message: errorMessage(value) }
  }
  const result =
    protocol === "openai"
      ? classifyOpenAI(value)
      : protocol === "anthropic"
        ? classifyAnthropic(value)
        : protocol === "google"
          ? classifyGoogle(value)
          : classifyGeneric(value)
  if (result !== "none") return { kind: result }
  return { kind: "none" }
}

function classifyOpenAI(value: unknown): "none" | "reasoning" | "visible" | "finish" | "error" {
  if (!isRecord(value)) return "none"
  if (isErrorEnvelope(value)) return "error"
  const type = typeof value.type === "string" ? value.type : ""
  if (type === "response.failed" || type.endsWith(".error")) return "error"
  if (type === "response.completed" || type === "response.incomplete") return "finish"
  if (
    type === "response.output_text.delta" ||
    type === "response.refusal.delta" ||
    type === "response.function_call_arguments.delta" ||
    type.includes("web_search_call") ||
    type.includes("file_search_call") ||
    type.includes("code_interpreter_call") ||
    type.includes("mcp_call")
  ) {
    return "visible"
  }
  if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
    return "reasoning"
  }
  if (type === "response.output_item.added" && isRecord(value.item)) {
    const item = value.item
    if (item.type === "function_call" && typeof item.name === "string" && item.name) return "visible"
    if (
      typeof item.type === "string" &&
      ["web_search_call", "file_search_call", "code_interpreter_call", "mcp_call"].includes(item.type)
    ) {
      return "visible"
    }
  }
  if (Array.isArray(value.choices)) {
    for (const choice of value.choices) {
      if (!isRecord(choice)) continue
      const delta = isRecord(choice.delta) ? choice.delta : undefined
      if (delta) {
        if (typeof delta.content === "string" && delta.content) return "visible"
        if (typeof delta.refusal === "string" && delta.refusal) return "visible"
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) return "visible"
        if (isRecord(delta.function_call)) {
          const fn = delta.function_call
          if ((typeof fn.name === "string" && fn.name) || (typeof fn.arguments === "string" && fn.arguments)) return "visible"
        }
        if (typeof delta.reasoning_content === "string" && delta.reasoning_content) return "reasoning"
        if (typeof delta.reasoning === "string" && delta.reasoning) return "reasoning"
      }
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) return "finish"
    }
  }
  const message = isRecord(value.message) ? value.message : undefined
  if (message && typeof message.content === "string" && message.content) return "visible"
  return "none"
}

function classifyAnthropic(value: unknown): "none" | "reasoning" | "visible" | "finish" | "error" {
  if (!isRecord(value)) return "none"
  const type = typeof value.type === "string" ? value.type : ""
  if (type === "error" || type.endsWith(".error")) return "error"
  if (type === "message_stop") return "finish"
  if (type === "content_block_start" && isRecord(value.content_block)) {
    const block = value.content_block
    if (block.type === "tool_use" || block.type === "server_tool_use" || block.type === "web_search_tool_result") return "visible"
    if (block.type === "thinking" || block.type === "redacted_thinking") return "reasoning"
    if (block.type === "text" && typeof block.text === "string" && block.text) return "visible"
  }
  if (type === "content_block_delta" && isRecord(value.delta)) {
    const delta = value.delta
    if (typeof delta.text === "string" && delta.text) return "visible"
    if (typeof delta.partial_json === "string" && delta.partial_json) return "visible"
    if (typeof delta.thinking === "string" && delta.thinking) return "reasoning"
  }
  if (type === "message_start" && isRecord(value.message) && Array.isArray(value.message.content)) {
    for (const block of value.message.content) {
      if (!isRecord(block)) continue
      if (block.type === "text" && typeof block.text === "string" && block.text) return "visible"
      if (block.type === "tool_use") return "visible"
    }
  }
  if (type === "message_delta" && isRecord(value.delta) && value.delta.stop_reason !== undefined) return "finish"
  return "none"
}

function classifyGoogle(value: unknown): "none" | "reasoning" | "visible" | "finish" | "error" {
  if (Array.isArray(value)) {
    let result: "none" | "reasoning" | "visible" | "finish" | "error" = "none"
    for (const item of value) {
      const next = classifyGoogle(item)
      if (next === "error") return "error"
      if (next === "visible") result = "visible"
      else if (next === "finish" && result === "none") result = "finish"
      else if (next === "reasoning" && result === "none") result = "reasoning"
    }
    return result
  }
  if (!isRecord(value)) return "none"
  if (isErrorEnvelope(value)) return "error"
  if (!Array.isArray(value.candidates)) return "none"
  for (const candidate of value.candidates) {
    if (!isRecord(candidate)) continue
    if (candidate.finishReason !== undefined) return "finish"
    const content = isRecord(candidate.content) ? candidate.content : undefined
    if (!content || !Array.isArray(content.parts)) continue
    for (const part of content.parts) {
      if (!isRecord(part)) continue
      if (typeof part.text === "string" && part.text) {
        if (part.thought === true) continue
        return "visible"
      }
      if (part.functionCall || part.inlineData || part.executableCode || part.codeExecutionResult) return "visible"
    }
  }
  return "none"
}

function classifyGeneric(value: unknown): "none" | "reasoning" | "visible" | "finish" | "error" {
  if (!isRecord(value)) return "none"
  if (isErrorEnvelope(value)) return "error"
  if (value.finish_reason !== undefined || value.stop_reason !== undefined) return "finish"
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string" || !item) continue
    if (key.includes("thinking") || key.includes("reasoning")) return "reasoning"
    if (["text", "content", "delta", "arguments", "partial_json"].includes(key)) return "visible"
  }
  return "none"
}

export function isErrorEnvelope(value: unknown): boolean {
  if (!isRecord(value)) return false
  // `error: null` and `error: {}` appear in normal chunks of some OpenAI-compatible servers, so
  // only a populated error counts. Some gateways report a failure as a bare string instead, which
  // is still an error: treating it as content hands the caller a 200 with no completion.
  if (typeof value.error === "string" && value.error) return true
  if (isRecord(value.error) && Object.keys(value.error).length > 0) return true
  if (typeof value.type === "string" && (value.type === "error" || value.type.endsWith(".error"))) return true
  return false
}

export function extractStatus(value: unknown): number | undefined {
  if (typeof value === "number") return validStatus(value)
  if (typeof value === "string") return statusFromString(value)
  if (!isRecord(value)) return undefined
  const candidates: unknown[] = [value.status, value.code]
  if (isRecord(value.error)) candidates.push(value.error.status, value.error.code, value.error.type)
  if (isRecord(value.response) && isRecord(value.response.error)) {
    candidates.push(value.response.error.status, value.response.error.code, value.response.error.type)
  }
  for (const candidate of candidates) {
    const status = typeof candidate === "number" ? validStatus(candidate) : typeof candidate === "string" ? statusFromString(candidate) : undefined
    if (status !== undefined) return status
  }
  return undefined
}

function statusFromString(value: string): number | undefined {
  const direct = Number(value)
  if (Number.isInteger(direct) && direct >= 100 && direct <= 599) return direct
  const lower = value.toLowerCase()
  if (["authentication_error", "invalid_api_key", "unauthorized"].includes(lower)) return 401
  if (["permission_error", "permission_denied", "forbidden"].includes(lower)) return 403
  if (["not_found_error", "model_not_found", "not_found"].includes(lower)) return 404
  if (["rate_limit_error", "rate_limit_exceeded", "rate_limited", "too_many_requests"].includes(lower)) return 429
  if (["invalid_request_error", "validation_error", "invalid_request"].includes(lower)) return 400
  if (["overloaded_error", "server_error", "api_error", "internal_error"].includes(lower)) return 500
  if (lower.includes("invalid") && lower.includes("request")) return 400
  return undefined
}

export function statusAction(status: number): "retry" | "terminal" | "redirect" {
  if (status >= 300 && status < 400) return "redirect"
  if (status === 400 || status === 422) return "terminal"
  if (status >= 400 && status < 500) {
    return [401, 402, 403, 404, 408, 409, 425, 429].includes(status) ? "retry" : "terminal"
  }
  if (status >= 500) return "retry"
  return "terminal"
}

export function applyStatus(
  pool: Pool,
  keyID: string,
  modelID: string,
  status: number,
  retryAfterSeconds?: number,
): void {
  if (status === 401) pool.markInvalid(keyID, 300)
  else if (status === 402) pool.markNoGo(keyID, 60)
  else if ((status === 403 || status === 404) && modelID !== "unknown") pool.markModelCooldown(keyID, modelID, 600)
  else if (status === 408 || status === 409 || status === 425) pool.markTransient(keyID, 30)
  else if (status === 429) pool.markRateLimited(keyID, retryAfterSeconds ?? 60)
  else if (status >= 500) pool.markTransient(keyID, 30)
}

export function networkCooldown(pool: Pool, keyID: string): void {
  pool.markTransient(keyID, 10)
}

export function retryAfterSeconds(headers: Headers): number | undefined {
  const value = headers.get("retry-after")
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(1, Math.floor(seconds))
  const date = Date.parse(value)
  if (!Number.isFinite(date)) return undefined
  return Math.max(1, Math.ceil((date - Date.now()) / 1000))
}

export const AUTH_HEADERS = ["authorization", "x-api-key", "x-goog-api-key", "api-key", "x-opencode-org-id"]

export function postCommitError(protocol: Protocol, message: string, responses = false): string {
  const safe = JSON.stringify(message)
  if (protocol === "anthropic") {
    return `event: error\ndata: {"type":"error","error":{"type":"invalid_request_error","message":${safe}}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`
  }
  if (protocol === "google") {
    return `data: {"error":{"code":400,"message":${safe}}}\n\n`
  }
  if (protocol === "openai" && responses) {
    return `event: error\ndata: {"type":"error","status":400,"error":{"type":"invalid_request_error","code":"invalid_request_error","message":${safe}}}\n\n`
  }
  if (protocol === "openai") {
    return `data: {"error":{"message":${safe},"type":"invalid_request_error","code":400}}\n\ndata: [DONE]\n\n`
  }
  return `data: {"error":{"code":400,"message":${safe}}}\n\n`
}

export interface BodySideEffects {
  sideEffects: boolean
  reason?: string
}

const CHAT_ALLOW = new Set([
  "model", "messages", "temperature", "top_p", "n", "stream", "stream_options", "stop", "max_tokens",
  "max_completion_tokens", "presence_penalty", "frequency_penalty", "logit_bias", "logprobs",
  "top_logprobs", "user", "response_format", "seed", "tools", "tool_choice", "parallel_tool_calls",
  "functions", "function_call", "reasoning_effort", "reasoning", "verbosity", "service_tier",
  "metadata", "modalities", "prediction", "audio", "prompt_cache_key", "safety_identifier",
  "chat_template_kwargs", "thinking", "enable_thinking", "thinking_budget", "store", "background",
])

const RESPONSES_ALLOW = new Set([
  "model", "input", "instructions", "max_output_tokens", "temperature", "top_p", "tools",
  "tool_choice", "parallel_tool_calls", "reasoning", "text", "stream", "include", "metadata",
  "service_tier", "prompt_cache_key", "safety_identifier", "truncation", "previous_response_id",
  "conversation", "modalities", "prediction", "audio", "store", "background",
])

export function detectSideEffects(protocol: Protocol, path: string, body: string): BodySideEffects {
  if (!body.trim()) return { sideEffects: false }
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    return { sideEffects: true, reason: "body is not JSON" }
  }
  if (!isRecord(value)) return { sideEffects: true, reason: "body is not an object" }
  if (protocol === "anthropic") {
    if (Array.isArray(value.mcp_servers) && value.mcp_servers.length) return { sideEffects: true, reason: "mcp_servers" }
    if (Array.isArray(value.tools)) {
      for (const tool of value.tools) {
        if (!isRecord(tool)) continue
        if (tool.type !== undefined && tool.type !== "custom") return { sideEffects: true, reason: "provider tool" }
      }
    }
    return { sideEffects: false }
  }
  if (protocol === "google") {
    if (!Array.isArray(value.tools)) return { sideEffects: false }
    for (const group of value.tools) {
      if (!isRecord(group)) return { sideEffects: true, reason: "tools" }
      for (const key of Object.keys(group)) {
        if (key !== "functionDeclarations") return { sideEffects: true, reason: `google tool ${key}` }
      }
    }
    return { sideEffects: false }
  }
  if (protocol === "unknown") return { sideEffects: true, reason: "unknown protocol" }
  const responses = path.includes("/responses")
  const allow = responses ? RESPONSES_ALLOW : CHAT_ALLOW
  for (const key of Object.keys(value)) {
    if (!allow.has(key)) return { sideEffects: true, reason: `unknown field ${key}` }
  }
  if (!responses && "web_search_options" in value) return { sideEffects: true, reason: "web_search_options" }
  if (value.background === true) return { sideEffects: true, reason: "background" }
  if (value.store === true) return { sideEffects: true, reason: "store" }
  if (Array.isArray(value.mcp_servers) && value.mcp_servers.length) return { sideEffects: true, reason: "mcp_servers" }
  if (Array.isArray(value.tools)) {
    for (const tool of value.tools) {
      if (!isRecord(tool)) continue
      const type = tool.type
      const allowed = type === undefined || type === "function" || type === "custom"
      if (!allowed) return { sideEffects: true, reason: "provider tool" }
    }
  }
  return { sideEffects: false }
}

export function errorMessage(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const error = isRecord(value.error) ? value.error : value
  if (typeof error.message === "string") return error.message
  if (typeof value.message === "string") return value.message
  return undefined
}

export function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validStatus(value: number): number | undefined {
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined
}
