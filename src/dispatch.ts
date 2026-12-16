import { object, platforms, tiers, type Catalog, type Format, type Json, type Key, type Platform,
  type State, type Strength, type Transport } from "./domain"
import { encode, decode } from "./wire"
import { commitStream } from "./commit-stream"
import type { Availability } from "./availability"
import type { Settings } from "./settings"

type Target = { platform: Platform; model: string; format: Format; effort: string | null }
type Context = {
  state: State
  settings: Settings
  catalog: Catalog
  pool: Availability
  transport: Transport
  billing(key: Key, source: string): void
}

export function problem(status: number, message: string, retry = 0) {
  const headers = new Headers({ "cache-control": "no-store" })
  if (retry) headers.set("retry-after", String(retry))
  return Response.json({ error: { type: "gateway_error", message, code: status } }, { status, headers })
}

function routes(body: Json, from: Format, context: Context) {
  const match = typeof body.model === "string" && /^(haiku|sonnet|opus)(?:[#_-](low|medium|high))?$/.exec(body.model)
  const tier = tiers.find(id => match && match[1] === id)
  if (!match || !tier) return problem(400, "Unknown gateway tier")
  const effort = body.reasoning_effort ?? (object(body.reasoning) ? body.reasoning.effort : null)
  const strength = (match[2] ?? (effort === "low" ? "low" : effort === "max" ? "high" : "medium")) as Strength
  const slot = context.state.tiers[tier][strength]
  const result: Target[] = []
  for (const platform of platforms) {
    const choice = slot[platform]
    if (!choice.id) continue
    const list = context.catalog[platform]
    const item = list.find(m => m.id === choice.id)
    const priority: Format[] = platform === "opencode" ? ["messages", "chat", "google", "responses"] : ["messages", "chat"]
    // Provider tools are specific to their native protocol.
    if (serial(body) && priority.includes(from)) priority.unshift(from)
    const format = !list.length && platform === "opencode" ? from : priority.find(f => item?.formats.includes(f))
    if (format) result.push({ platform, format, model: choice.id, effort: choice.effort })
  }
  if (result.length) return result
  if (!slot.opencode.id && !slot.commandcode.id) return problem(503, "No model configured for this strength")
  return problem(400, "No compatible model in the catalog")
}

function endpoint(target: Target, stream: boolean) {
  const suffix = target.format === "messages" ? "messages" : target.format === "responses" ? "responses" : "chat/completions"
  if (target.platform === "commandcode") return "https://api.commandcode.ai/provider/v1/" + suffix
  const base = "https://opencode.ai/inference/go/"
  if (target.format === "google") {
    const action = stream ? ":streamGenerateContent?alt=sse" : ":generateContent"
    return base + "google/v1beta/models/" + encodeURIComponent(target.model) + action
  }
  return base + (target.format === "messages" ? "anthropic" : "openai") + "/v1/" + suffix
}

function serial(body: Json) {
  // Only client-side functions can safely race. Provider tools may have already run.
  if (body.web_search_options || body.background || body.computer || body.mcp_servers) return true
  if (!body.tools) return false
  return !Array.isArray(body.tools) || body.tools.some(tool => !object(tool) ||
    (tool.type !== "function" && !(tool.type === undefined && object(tool.input_schema))))
}

function retryDelay(header: string | null) {
  if (!header) return 60
  const value = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000
  return Number.isFinite(value) ? Math.max(1, Math.ceil(value)) : 60
}

type Attempt = { key: Key; controller: AbortController }
type Outcome = { attempt: Attempt; response?: Response; fatal?: Response }

async function attemptCall(attempt: Attempt, target: Target, ctx: Context, request: Request, from: Format,
  payload: string, stream: boolean, session: string, clientModel: string, unsafe: boolean): Promise<Outcome> {
  const { key, controller } = attempt
  const signal = AbortSignal.any([controller.signal, request.signal])
  const config = ctx.settings
  const start = Date.now()
  let timeout = setTimeout(() => controller.abort(), config.attemptTimeoutMs)
  const release = () => clearTimeout(timeout)
  function reasoning() {
    release()
    timeout = setTimeout(() => controller.abort(), Math.max(0, start + config.reasoningBudgetMs - Date.now()))
  }
  const headers = new Headers({ "content-type": "application/json" })
  if (target.format === "messages") headers.set("anthropic-version", request.headers.get("anthropic-version") || "2023-06-01")
  if (target.platform === "opencode") headers.set("x-opencode-session", session)
  if (target.platform === "opencode" && target.format === "messages") headers.set("x-api-key", key.key)
  else if (target.format === "google") headers.set("x-goog-api-key", key.key)
  else headers.set("authorization", "Bearer " + key.key)
  const send = () => ctx.transport(endpoint(target, stream), {
    method: "POST", redirect: "manual", body: payload, headers, signal,
  })
  try {
    let upstream = await send()
    if (upstream.status === 401 && key.workspaceID && key.upstream === "opencode") {
      void upstream.body?.cancel()
      headers.set("x-opencode-org-id", key.workspaceID)
      upstream = await send()
    }
    signal.throwIfAborted()
    if (!upstream.ok) {
      const status = upstream.status
      void upstream.body?.cancel()
      ctx.pool.mark(key, target.model, status, retryDelay(upstream.headers.get("retry-after")))
      if ([401, 402, 403, 429].includes(status)) return { attempt }
      if (!unsafe && (status >= 500 || status === 408 || status === 409)) return { attempt }
      return { attempt, fatal: problem(status < 400 ? 502 : status, "Upstream rejected the request") }
    }
    const translated = await decode(upstream, target.format, from, clientModel, stream, source => ctx.billing(key, source), {
      onFailure: status => {
        if (!signal.aborted) ctx.pool.mark(key, target.model, status)
      },
      maxPrecommitBytes: config.maxPrecommitBytes,
    })
    if (!translated.ok) {
      void translated.body?.cancel()
      throw new Error("Invalid upstream response")
    }
    const response = stream
      ? await commitStream(translated, from, config, signal, reasoning, release)
      : translated
    signal.throwIfAborted()
    return { attempt, response }
  } catch {
    if (unsafe) return { attempt, fatal: problem(502, "Upstream interrupted, tool execution uncertain") }
    return { attempt }
  } finally {
    release()
  }
}

// Each pool has one race coordinator. A completed attempt removes itself before another slot opens.
async function race(keys: Key[], settings: Settings, unsafe: boolean, signal: AbortSignal,
  launch: (attempt: Attempt) => Promise<Outcome>) {
  const pending = new Map<Attempt, Promise<Outcome>>()
  const capacity = unsafe ? 1 : settings.maxInflight
  const deadline = Date.now() + settings.globalDeadlineMs
  const budget = unsafe ? Math.floor((settings.globalDeadlineMs - 5000) / keys.length) : Infinity
  let index = 0
  let next = 0
  let interrupt!: () => void
  const aborted = new Promise<undefined>(resolve => { interrupt = () => resolve(undefined) })
  signal.addEventListener("abort", interrupt, { once: true })
  try {
    while (pending.size || index < keys.length) {
      if (signal.aborted) return problem(499, "Cancelled")
      const now = Date.now()
      if (now >= deadline) return problem(504, "Gateway deadline reached")
      if (index < keys.length && pending.size < capacity && (!pending.size || now >= next)) {
        const attempt = { key: keys[index++]!, controller: new AbortController() }
        const timer = unsafe ? setTimeout(() => attempt.controller.abort(), budget) : undefined
        pending.set(attempt, launch(attempt).finally(() => clearTimeout(timer)))
        next = now + settings.hedgeDelayMs
      }
      const wake = index < keys.length && pending.size < capacity ? Math.min(next, deadline) : deadline
      let timer: ReturnType<typeof setTimeout> | undefined
      const tick = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), wake - now) })
      const outcome = await Promise.race([...pending.values(), tick, aborted])
      clearTimeout(timer)
      if (!outcome) continue
      pending.delete(outcome.attempt)
      if (outcome.response) return outcome
      outcome.attempt.controller.abort()
      if (outcome.fatal) return outcome.fatal
      next = 0
    }
  } finally {
    signal.removeEventListener("abort", interrupt)
    for (const candidate of pending.keys()) candidate.controller.abort()
  }
}

export async function dispatch(request: Request, body: Json, from: Format, ctx: Context) {
  const targets = routes(body, from, ctx)
  if (targets instanceof Response) return targets
  const session = (request.headers.get("x-opencode-session") || request.headers.get("x-opencode-session-id")
    || request.headers.get("x-session-id") || "").slice(0, 512)
  const identity = session || crypto.randomUUID()
  const stream = body.stream === true
  const unsafe = serial(body)
  const considered: Key[] = []
  for (const target of targets) {
    const keys = ctx.pool.candidates(ctx.state.keys, target.platform, target.model, session)
    considered.push(...ctx.state.keys.filter(key => key.upstream === target.platform))
    if (!keys.length) continue
    let payload: string
    try {
      payload = JSON.stringify(encode(body, from, target.format, target.model, target.effort))
    } catch {
      return problem(400, "Unsupported request body")
    }
    const winner = await race(keys, ctx.settings, unsafe, request.signal, candidate =>
      attemptCall(candidate, target, ctx, request, from, payload, stream, identity, String(body.model), unsafe))
    if (winner instanceof Response) return winner
    if (winner?.response) {
      ctx.pool.bind(winner.attempt.key, session)
      return winner.response
    }
  }
  const retry = ctx.pool.retry(considered)
  if (retry) return problem(429, "Quota exhausted", retry)
  return problem(503, "No usable upstream key")
}
