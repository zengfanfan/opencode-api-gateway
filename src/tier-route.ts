import type { ProxyTarget, Route } from "./routing"
import { commandcodeEndpointFor, commandcodeProtocolFor, routeFor } from "./routing"
import type { ProxyDeps } from "./proxy"
import { isRecord, retryAfterSeconds } from "./protocols"
import { jsonResponse } from "./security"
import { anthropicEffort, parseChatRequest, renderChatRequest, THINKING_BUDGET, type ChatProtocol } from "./translate-chat"
import type { UpstreamID } from "./upstream-id"
import { sameShape, type ResponseShape } from "./translate-response"
import {
  STRENGTH_LABELS,
  isStrengthID,
  isTierID,
  strengthFromEffort,
  tierLabel,
  tierModelFor,
  upstreamOrder,
  type StrengthID,
  type TierID,
} from "./tiers"


export interface TierRequest {
  tier: TierID
  strength: StrengthID
}

/** What the tier router needs from the proxy, injected to keep the module graph acyclic. */
export interface TierRouteDeps {
  deps: ProxyDeps
  race(input: {
    request: Request
    route: Route
    upstream: "opencode" | "commandcode"
    modelID: string
    body: Uint8Array
    keys: ReturnType<ProxyDeps["pools"]["opencode"]["candidates"]>
    /** Set when the mapped upstream model speaks a different shape than the client called. */
    shape?: ResponseShape
  }): Promise<Response>
  limitedResponse(seconds: number): Response
  limitedFor(upstreams: readonly UpstreamID[], seconds: number): Response
  clientAbort(): Error
  sessionKey(request: Request): string | undefined
}

/**
 * `haiku`, `haiku#high`, `haiku-medium` all resolve to a tier cell; anything else is a plain model
 * id. The body decides the strength when it carries one, because a real OpenCode client sends the
 * variant's effort rather than the variant's name.
 *
 * Only the id is matched. The label is display, so a client never sends it.
 */
export function parseTierModel(value: string, body?: unknown): TierRequest | undefined {
  const [head, variant] = value.split("#", 2)
  if (!head) return undefined
  const fromBody = strengthFromEffort(isRecord(body) ? body.reasoning_effort : undefined)
  // The dashed form keeps the id and the strength in one segment, e.g. `haiku-high`.
  const dashed = /^([a-z]+)[-_](low|medium|high)$/.exec(head)
  if (dashed) {
    const tier = dashed[1]!
    const strength = dashed[2]!
    return isTierID(tier) && isStrengthID(strength) ? { tier, strength } : undefined
  }
  if (!isTierID(head)) return undefined
  if (variant !== undefined) return isStrengthID(variant) ? { tier: head, strength: variant } : undefined
  return { tier: head, strength: fromBody ?? "medium" }
}

/**
 * A tier resolves to its OpenCode model first and falls back to the mapped CommandCode model
 * only when that pool has no usable key. The client keeps calling whatever URL it likes; the body
 * is translated into the shape the mapped model actually accepts, so a cell works on every base.
 */
export async function routeTier(
  parsed: TierRequest,
  request: Request,
  target: ProxyTarget,
  original: Uint8Array,
  text: string,
  context: TierRouteDeps,
): Promise<Response> {
  // A tier is registered as one chat model, so only the chat actions can be re-expressed from one
  // shape into another. Anything else (Gemini streaming, a token counter) would be forwarded with
  // the wrong action or body, which the upstream rejects as malformed. This answers before the
  // cell's configuration is consulted: an unsupported action is unsupported whether or not a model
  // happens to be mapped.
  const action = unsupportedAction(target.path)
  if (action) {
    return jsonResponse(
      {
        error: {
          type: "UnsupportedModel",
          message: `${tierLabel(parsed.tier, context.deps.store.tierLabels)} tiers are served on the chat endpoints; ${action} is not supported on a tier model`,
        },
      },
      400,
    )
  }
  const slot = context.deps.store.tiers[parsed.tier][parsed.strength]
  const order = upstreamOrder(slot)
  if (order.length === 0) {
    return jsonResponse(
      {
        error: {
          type: "TierUnconfigured",
          message: `${tierLabel(parsed.tier, context.deps.store.tierLabels)} ${STRENGTH_LABELS[parsed.strength]} has no model configured`,
        },
      },
      503,
    )
  }
  const clientRoute = routeFor(target.path, target.search)
  if (!clientRoute) {
    return jsonResponse({ error: { type: "UnsupportedModel", message: "This model cannot be used on this endpoint" } }, 400)
  }
  const clientProtocol = clientRoute.protocol as ChatProtocol
  const catalog = context.deps.commandcodeModels()
  const sessionKey = context.sessionKey(request)
  let lastLimited: number | undefined
  let lastUnsupported: string | undefined
  // How many mapped halves were skipped for declaring nothing usable, and how many were actually
  // called. Requirement A4.2 turns on the difference: only when *nothing* could be attempted is
  // the cell itself unusable.
  let declaredOut = 0
  let attempted = 0
  // The prompt must name the pools that are really out. A cell may map only one upstream.
  const limited: UpstreamID[] = []
  for (const upstream of order) {
    const mapped = tierModelFor(slot, upstream)
    if (!mapped) continue
    const upstreamModel = mapped.id!
    // The mapped model's own declaration decides the upstream endpoint; the client's URL only
    // decides the shape it speaks back. For OpenCode there is no other source for that declaration than
    // the catalog, so a model with no usable declaration is skipped rather than guessed at.
    let upstreamProtocol: ChatProtocol
    if (upstream === "commandcode") {
      const entry = catalog.find((model) => model.id === upstreamModel)
      if (!entry) {
        // The catalog refresh may not have landed yet; never send an id CommandCode cannot know.
        continue
      }
      const required = commandcodeProtocolFor(entry.endpoints)
      if (!required) {
        lastUnsupported = `${upstreamModel} cannot be called by this gateway`
        declaredOut++
        continue
      }
      upstreamProtocol = required
    } else {
      const entry = context.deps.opencodeCatalog?.().find((model) => model.id === upstreamModel)
      if (!entry) {
        // The declaration is the only source for the endpoint, but a catalog that has not
        // fetched yet or failed to fetch is not a reason to stop serving OpenCode. Falling back to the
        // caller's shape is what this gateway did before declarations existed, and it keeps a
        // transient catalog failure from taking the whole upstream out. This is NOT capability
        // probing: once the catalog is there, the declaration decides.
        const catalogReady = (context.deps.opencodeCatalog?.().length ?? 0) > 0
        if (catalogReady) {
          lastUnsupported = `${upstreamModel} has no API declaration`
          declaredOut++
          continue
        }
        upstreamProtocol = clientProtocol
      } else {
        const required = opencodeProtocolFor(entry.apis)
        if (!required) {
          lastUnsupported = `${upstreamModel} declares no usable API`
          declaredOut++
          continue
        }
        upstreamProtocol = required
      }
    }
    // The mapped model's own shape decides the upstream endpoint; the client's URL only decides
    // the shape it speaks back. A cell therefore behaves the same on /v1, /anthropic/v1 and
    // /google/v1beta even when its model only exists on one of them.
    const route = upstreamRoute(upstream, upstreamProtocol, upstreamModel)
    if (!route) {
      declaredOut++
      continue
    }
    const pool = context.deps.pools[upstream]
    const keys = pool.candidates(parsed.tier, sessionKey)
    if (keys.length === 0) {
      const selection = pool.select(parsed.tier, sessionKey)
      if (selection.kind === "limited") {
        lastLimited = selection.retryAfterSeconds
        limited.push(upstream)
      }
      continue
    }
    // The effort comes from the cell, not from the strength's position: models advertise
    // different sets (`low/high/max`, `low/medium/high`, `high`, or none at all).
    const body = rewriteTierBody(text, upstreamModel, mapped.effort, clientProtocol, upstreamProtocol)
    const shape: ResponseShape = { client: clientProtocol, upstream: upstreamProtocol as ChatProtocol }
    if (request.signal?.aborted) throw context.clientAbort()
    attempted++
    const response = await context.race({
      request,
      route,
      upstream,
      modelID: parsed.tier,
      body: body.length ? body : original,
      keys,
      // Always passed: the reply is rebuilt through the IR even when both sides happen to speak
      // the same shape. Handing `undefined` here skipped the response-side normalizer entirely.
      shape,
    })
    // 429/503 means this whole pool is out, so the mapped CommandCode cell is the only chance
    // left. Keep the upstream retry hint: if the fallback has no key either, the caller still needs
    // a retry-after to back off with, and losing it turns a 429 into a 503 it will retry at once.
    if (response.ok || (response.status !== 429 && response.status !== 503)) return response
    lastLimited = retryAfterSeconds(response.headers) ?? lastLimited
    limited.push(upstream)
  }
  if (attempted === 0 && declaredOut > 0) {
    // Requirement A4.2: nothing on this cell could even be attempted, because every mapped model
    // declared no usable API. That is a 4xx, not a 503: retrying cannot help.
    return jsonResponse({ error: { type: "UnsupportedModel", message: lastUnsupported } }, 400)
  }
  // Name only the pools that actually reported themselves limited: a cell with one mapped
  // upstream must not tell the user the other one is out too.
  if (lastLimited !== undefined) return context.limitedFor(limited, lastLimited)
  return jsonResponse(
    {
      error: {
        type: "NoUsableKey",
        message: `No usable key for ${tierLabel(parsed.tier, context.deps.store.tierLabels)} ${STRENGTH_LABELS[parsed.strength]}`,
      },
    },
    503,
  )
}

/**
 * Whether a client action is one this gateway serves. A whitelist is used rather than a blocklist
 * because `/v1` and `/anthropic/v1` are wildcard prefixes: an unlisted action would otherwise be
 * forwarded as a chat request. A `count_tokens` call silently becoming a real inference is the
 * worst case, since the user is billed for it.
 *
 * Gemini's `:generateContent` is listed because a tier may map a Gemini-only model; the client
 * still calls whichever base it likes, and the tier re-expresses the request for it.
 */
export function unsupportedAction(path: string): string | undefined {
  const supported =
    path.endsWith("/chat/completions") ||
    path.endsWith("/messages") ||
    path.endsWith("/responses") ||
    /\/models\/[^/:]+:generateContent$/.test(path)
  if (supported) return undefined
  if (path.includes(":streamGenerateContent")) return "Gemini streaming"
  if (path.includes(":countTokens")) return "the Gemini token counter"
  if (path.includes(":embedContent") || path.includes(":batchEmbedContents")) return "Gemini embeddings"
  if (path.endsWith("/count_tokens")) return "the Anthropic token counter"
  if (path.endsWith("/embeddings")) return "the embeddings API"
  if (path.endsWith("/completions")) return "the legacy completions API"
  return "this endpoint"
}

/**
 * The protocol a OpenCode model must be called with, from its declared API names. Ordered so a model
 * that declares several always resolves to the same one: a request must not pick a different
 * endpoint depending on which one happened to be listed first.
 */
export function opencodeProtocolFor(apis: readonly string[]): ChatProtocol | undefined {
  if (apis.includes("messages")) return "anthropic"
  if (apis.includes("chat-completions")) return "openai"
  if (apis.includes("generate-content")) return "google"
  return undefined
}

/** Whether a OpenCode model declares any API this gateway can speak. */
export function opencodeCallable(apis: readonly string[]): boolean {
  return opencodeProtocolFor(apis) !== undefined
}

/** The upstream endpoint for one shape, resolved without consulting the client's own URL. */
function upstreamRoute(upstream: "opencode" | "commandcode", protocol: ChatProtocol, model: string): Route | undefined {
  if (upstream === "commandcode") {
    const path = commandcodeEndpointFor(protocol)
    return path ? { upstream: "commandcode", protocol, path, search: "" } : undefined
  }
  const base = OPENCODE_BASES[protocol]
  return { upstream: "opencode", protocol, path: base + (protocol === "google" ? `/models/${model}:generateContent` : ""), search: "" }
}

const OPENCODE_BASES: Record<ChatProtocol, string> = {
  openai: "/inference/go/openai/v1/chat/completions",
  anthropic: "/inference/go/anthropic/v1/messages",
  google: "/inference/go/google/v1beta",
}

/**
 * Writes the mapped model, its effort and the body in the shape the upstream model accepts.
 * The client may have used any of the three bases, so the request is always normalized first and
 * then rendered for the target — including when both shapes happen to be the same. Skipping the
 * round trip on the same shape is what let arbitrary client fields reach the upstream.
 */
function rewriteTierBody(
  text: string,
  model: string,
  effort: string | null,
  clientProtocol: ChatProtocol,
  upstreamProtocol: ChatProtocol,
): Uint8Array {
  try {
    const value = JSON.parse(text)
    if (!isRecord(value)) return new Uint8Array()
    const request = parseChatRequest(clientProtocol, value, effort)
    if (!request) return new Uint8Array()
    const rendered = renderChatRequest(upstreamProtocol, { ...request, model, effort })
    return new TextEncoder().encode(JSON.stringify(rendered))
  } catch {
    return new Uint8Array()
  }
}

/** Writes the strength in the shape the target protocol accepts, or clears it when it takes none. */
function applyEffort(value: Record<string, unknown>, effort: string | null, protocol: ChatProtocol): void {
  if (!effort || effort === "none") {
    delete value.thinking
    delete value.output_config
    return
  }
  if (protocol === "anthropic") {
    // `enabled` with a token budget is the legacy Claude shape: Claude 5 rejects it outright
    // ("thinking.type.enabled is not supported for this model" on both OpenCode and CommandCode).
    value.thinking = { type: "adaptive" }
    value.output_config = { effort: anthropicEffort(effort) }
    return
  }
  if (protocol === "google") {
    const config = isRecord(value.generationConfig) ? (value.generationConfig as Record<string, unknown>) : {}
    const thinking = isRecord(config.thinkingConfig) ? { ...(config.thinkingConfig as Record<string, unknown>) } : {}
    thinking.thinkingBudget = THINKING_BUDGET[effort] ?? THINKING_BUDGET.medium
    thinking.includeThoughts = true
    config.thinkingConfig = thinking
    value.generationConfig = config
    return
  }
  value.reasoning_effort = effort
}

/** Gemini carries the model in the URL, so `/models/<id>:action` must name the mapped model. */
export function replaceGoogleModel(path: string, model: string): string {
  return path.replace(/\/models\/[^/:]+/, `/models/${model}`)
}
