import { object, type Json, type Format } from "../domain"

export const record = (value: unknown): Json => (object(value) ? value : {})
export const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(object) : [])
export const str = (value: unknown) => (typeof value === "string" ? value : "")
export const textOf = (value: unknown) =>
  typeof value === "string"
    ? value
    : list(value)
        .map((p) => str(p.text))
        .join("")
function reject(): never {
  throw Object.assign(new Error("Invalid or unsupported gateway request"), { status: 400 })
}

export function args(value: string): Json {
  const parsed: unknown = JSON.parse(value || "{}")
  if (!object(parsed)) throw new Error("Invalid tool arguments")
  return parsed
}

function image(url: string, to: Format): Json {
  const match = /^data:([^;]+);base64,(.+)$/.exec(url)
  if (to === "chat") return { type: "image_url", image_url: { url } }
  if (to === "responses") return { type: "input_image", image_url: url }
  if (to === "google")
    return match ? { inlineData: { mimeType: match[1], data: match[2] } } : { fileData: { fileUri: url } }
  return {
    type: "image",
    source: match ? { type: "base64", media_type: match[1], data: match[2] } : { type: "url", url },
  }
}

function history(body: Json, from: Format, to: Format) {
  const input = from === "responses" ? body.input : from === "google" ? body.contents : body.messages
  const messages = typeof input === "string" ? [{ role: "user", content: input }] : list(input)
  if (!messages.length) reject()
  const system = [textOf(body.system ?? body.instructions ?? record(body.systemInstruction).parts)]
  const turns: Json[] = []
  const names = new Map<string, string>()
  function append(role: string, parts: Json[]) {
    const last = turns.at(-1)
    if (to === "messages" && last?.role === role && Array.isArray(last.content)) last.content.push(...parts)
    else if (to === "google") turns.push({ role: role === "assistant" ? "model" : role, parts })
    else turns.push({ role, content: parts })
  }
  for (const item of messages) {
    // Responses can carry opaque reasoning state between turns. It is only
    // meaningful to the provider that issued it.
    if (item.type === "reasoning") {
      if (to === "responses")
        turns.push({ type: "reasoning", id: item.id, summary: item.summary, encrypted_content: item.encrypted_content })
      continue
    }
    const role = item.role === "model" || item.type === "function_call" ? "assistant" : item.role
    if (role === "system" || role === "developer") {
      system.push(textOf(item.content))
      continue
    }
    if (role !== "user" && role !== "assistant" && role !== "tool" && item.type !== "function_call_output") reject()
    const content = typeof item.content === "string" ? [{ text: item.content }] : list(item.content ?? item.parts)
    const parts: Json[] = []
    const calls: Json[] = []
    const results: Json[] = []
    let reasoning = str(item.reasoning_content)
    if (role === "tool" || item.type === "function_call_output" || item.type === "function_call")
      content.splice(0, content.length, item)
    for (const block of [...content, ...list(item.tool_calls)]) {
      if (
        block.type === "tool_result" ||
        block.role === "tool" ||
        block.type === "function_call_output" ||
        block.functionResponse
      ) {
        const fn = record(block.functionResponse)
        const id = str(block.tool_use_id ?? block.tool_call_id ?? block.call_id ?? fn.id ?? fn.name)
        const output = block.output ?? block.content ?? fn.response
        const value =
          typeof output === "string" ? output : Array.isArray(output) ? textOf(output) : JSON.stringify(output)
        if (to === "chat") turns.push({ role: "tool", tool_call_id: id, content: value })
        if (to === "responses") turns.push({ type: "function_call_output", call_id: id, output: value })
        if (to === "messages")
          results.push({ type: "tool_result", tool_use_id: id, content: value, is_error: block.is_error })
        if (to === "google")
          results.push({ functionResponse: { id, name: names.get(id) ?? id, response: { result: value } } })
      } else if (block.function || block.functionCall || block.type === "tool_use" || block.type === "function_call") {
        const fn = record(block.function ?? block.functionCall ?? block)
        const id = str(block.call_id ?? block.id ?? fn.id ?? fn.name)
        const name = str(fn.name)
        if (!name || !id) reject()
        names.set(id, name)
        const raw = str(fn.arguments) || JSON.stringify(fn.input ?? fn.args ?? {})
        let parsed: Json
        try {
          parsed = args(raw)
        } catch {
          reject()
        }
        if (to === "chat") calls.push({ id, type: "function", function: { name, arguments: raw } })
        if (to === "responses") calls.push({ type: "function_call", call_id: id, name, arguments: raw })
        if (to === "messages") parts.push({ type: "tool_use", id, name, input: parsed })
        if (to === "google")
          parts.push({ functionCall: { id, name, args: parsed }, thoughtSignature: block.thoughtSignature })
      } else if (block.type === "thinking" || block.thought) {
        reasoning += str(block.thinking ?? block.text)
        if (from === to && to === "messages" && block.signature)
          parts.push({ type: "thinking", thinking: block.thinking, signature: block.signature })
      } else if (typeof block.text === "string") {
        const type = to === "responses" ? (role === "assistant" ? "output_text" : "input_text") : "text"
        parts.push(to === "google" ? { text: block.text } : { type, text: block.text })
      } else {
        const source = record(block.source ?? block.inlineData)
        const url = str(source.url ?? record(block.image_url).url ?? block.image_url ?? record(block.fileData).fileUri)
        if (!url && !source.data) reject()
        parts.push(image(url || "data:" + (source.media_type ?? source.mimeType) + ";base64," + source.data, to))
      }
    }
    if (results.length) append("user", results)
    if (to === "chat" && (parts.length || calls.length || reasoning)) {
      const content = parts.every((p) => p.type === "text") ? textOf(parts) || null : parts
      turns.push({
        role,
        content,
        tool_calls: calls.length ? calls : undefined,
        reasoning_content: reasoning || undefined,
      })
    } else if (parts.length) append(str(role), parts)
    if (to === "responses") turns.push(...calls)
  }
  if (!turns.length) reject()
  return { system: system.filter(Boolean).join("\n"), turns }
}

function definitions(body: Json, from: Format, to: Format) {
  const tools = list(body.tools).flatMap((t) => (t.functionDeclarations ? list(t.functionDeclarations) : [t]))
  if (!tools.length) return undefined
  const declarations = tools.map((tool) => {
    if (tool.type && tool.type !== "function" && !tool.input_schema) {
      if (from !== to) reject()
      return tool
    }
    const fn = record(tool.function ?? tool)
    const parameters = fn.parameters ?? fn.input_schema ?? { type: "object", properties: {} }
    const base = { name: fn.name, description: fn.description }
    if (to === "messages") return { ...base, input_schema: parameters }
    if (to === "google") return { ...base, parameters }
    if (to === "responses") return { type: "function", ...base, parameters, strict: fn.strict }
    return { type: "function", function: { ...base, parameters, strict: fn.strict } }
  })
  return to === "google" ? [{ functionDeclarations: declarations }] : declarations
}

export function encode(body: Json, from: Format, to: Format, model: string, effort: string | null): Json {
  const { system, turns } = history(body, from, to)
  const generation = record(body.generationConfig)
  const max = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens ?? generation.maxOutputTokens
  const temperature = body.temperature ?? generation.temperature
  const top = body.top_p ?? generation.topP
  const tools = definitions(body, from, to)
  const stop = body.stop_sequences ?? body.stop ?? generation.stopSequences
  const stops = typeof stop === "string" ? [stop] : stop
  const stream = body.stream === true
  const choice = record(body.tool_choice)
  const name = record(choice.function).name ?? choice.name
  const mode = choice.type ?? body.tool_choice
  const selected = mode === "any" ? "required" : mode
  if (to === "google") {
    const budgets: Record<string, number> = {
      minimal: 512,
      low: 2048,
      medium: 8192,
      high: 16384,
      max: 32768,
      xhigh: 32768,
      none: 0,
    }
    const config = {
      temperature,
      topP: top,
      maxOutputTokens: max,
      stopSequences: stops,
      thinkingConfig: effort
        ? { thinkingBudget: budgets[effort] ?? 8192, includeThoughts: effort !== "none" }
        : undefined,
    }
    const callMode = name || selected === "required" ? "ANY" : selected === "none" ? "NONE" : "AUTO"
    return {
      contents: turns,
      systemInstruction: system ? { parts: [{ text: system }] } : undefined,
      tools,
      toolConfig: mode
        ? { functionCallingConfig: { mode: callMode, allowedFunctionNames: name ? [name] : undefined } }
        : undefined,
      generationConfig: Object.values(config).some((v) => v !== undefined) ? config : undefined,
    }
  }
  const base = { model, stream, temperature, top_p: top, tools }
  if (to === "messages") {
    const adaptive = effort && effort !== "none"
    return {
      ...base,
      system: system || undefined,
      messages: turns,
      max_tokens: max ?? 4096,
      stop_sequences: stops,
      tool_choice: name
        ? { type: "tool", name }
        : mode
          ? { type: selected === "required" ? "any" : selected }
          : undefined,
      thinking: adaptive ? { type: "adaptive" } : undefined,
      output_config: adaptive ? { effort: effort === "thinking" ? "medium" : effort } : undefined,
    }
  }
  if (to === "responses")
    return {
      ...base,
      input: turns,
      instructions: system || undefined,
      max_output_tokens: max,
      reasoning: effort ? { effort } : undefined,
      tool_choice: name ? { type: "function", name } : selected,
      parallel_tool_calls: body.parallel_tool_calls,
      store: body.store,
      previous_response_id: body.previous_response_id,
      text: body.text,
      include: body.include,
    }
  if (system) turns.unshift({ role: "system", content: system })
  return {
    ...base,
    messages: turns,
    max_tokens: max,
    stop,
    reasoning_effort: effort ?? undefined,
    tool_choice: name ? { type: "function", function: { name } } : selected,
    parallel_tool_calls: body.parallel_tool_calls,
    response_format: body.response_format,
    web_search_options: body.web_search_options,
    stream_options: stream ? { include_usage: true } : undefined,
  }
}
