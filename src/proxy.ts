import { createHash, timingSafeEqual } from "node:crypto"
import type { Config } from "./config"
import type { KeyState, Pool } from "./pool"
import type { Store } from "./store"
import type { UsagePoller } from "./usage"
import {
  applyStatus,
  detectSideEffects,
  errorMessage,
  extractStatus,
  isErrorEnvelope,
  isRecord,
  networkCooldown,
  retryAfterSeconds,
  statusAction,
} from "./protocols"
import type { Route, ProxyTarget } from "./routing"
import { commandcodeLocalID, type CommandcodeModel } from "./catalog"
import type { OpencodeModel } from "./opencode-catalog"
import { routeFor } from "./routing"
import { resolveCcTarget } from "./commandcode-target"
import { buildUpstreamRequest, readLimited, responseHeaders } from "./upstream"
import { encodeError, jsonHeaders, readAllLimited, readRequestBody } from "./proxy-io"
import { consumeSse } from "./proxy-stream"
import { recordBillingSource, recordBillingSourceText } from "./billing-source"
import { jsonResponse, HttpError } from "./security"
import { redactBytes, redactText } from "./redact"
import type { ResponseShape } from "./translate-response"
import { translateBody } from "./translate-body"
import { limitedFor, limitedResponse, noKeyResponse, unauthorized } from "./proxy-replies"
import { UPSTREAM_IDS, UPSTREAM_LABELS, type UpstreamID } from "./upstream-id"
import { parseTierModel, routeTier, unsupportedAction } from "./tier-route"
import { modelListResponse, type ModelListShape } from "./model-list"
import { TIER_IDS } from "./tiers"
import { usableTiers } from "./visibility"

export const MAX_PROXY_BODY = 64 * 1024 * 1024
export const MAX_NON_STREAM_BODY = 64 * 1024 * 1024
export const MAX_ERROR_BODY = 64 * 1024

export interface ProxyDeps {
  store: Store
  pools: Record<UpstreamID, Pool>
  config: Config
  pollers: Record<UpstreamID, UsagePoller>
  commandcodeModels: () => readonly CommandcodeModel[]
  /** The OpenCode model declarations. Absent, or empty, means no OpenCode model can be routed. */
  opencodeCatalog?: () => readonly OpencodeModel[]
  fetcher?: ProxyFetcher
}

export type ProxyFetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export type ProxyHandler = (request: Request, target: ProxyTarget) => Promise<Response>

export class ClientAbort extends Error {
  constructor() {
    super("client disconnected")
    this.name = "ClientAbort"
  }
}

type CandidateResult =
  | { kind: "commit"; response: Response; key: KeyState }
  | { kind: "retry"; status?: number; retryAfter?: number; message?: string }
  | { kind: "terminal"; status: number; body: Uint8Array; headers: Headers; message?: string }
  | { kind: "timeout"; reason: "attempt" | "reasoning"; message: string }

export function createProxy(deps: ProxyDeps): ProxyHandler {
  const fetcher = deps.fetcher ?? fetch
  return async (request, target) => {
    const expected = deps.store.clientKey
    if (!expected) {
      return jsonResponse({ error: { type: "store_unavailable", message: "Gateway store is not available" } }, 503)
    }
    const provided = extractClientKey(request, target.search)
    if (!provided) return unauthorized(deps)
    if (provided === "opencode-api-gateway" || provided === "placeholder") return unauthorized(deps, true)
    if (!secureEqual(provided, expected)) return unauthorized(deps)

    // The client-visible model list is ours, not the upstream's: forwarding it would show the
    // vendor models the IR exists to hide. The internal `/inference/*` model paths still forward.
    const listed = modelListShape(target.path)
    if (listed && request.method === "GET") {
      const declarations = {
        opencode: deps.opencodeCatalog?.() ?? [],
        commandcode: deps.commandcodeModels?.() ?? [],
        ready: (deps.opencodeCatalog?.() ?? []).length > 0 || (deps.commandcodeModels?.() ?? []).length > 0,
      }
      const ids = usableTiers(deps.store.tiers, declarations, TIER_IDS)
      const body = modelListResponse({ shape: listed.shape, id: listed.id, ids }, deps.store.tierLabels)
      if (!body) return jsonResponse({ error: { type: "NotFound", message: "No such model" } }, 404)
      return jsonResponse(body)
    }

    let original: Uint8Array
    try {
      original = await readRequestBody(request, MAX_PROXY_BODY)
    } catch (error) {
      if (error instanceof HttpError) return jsonResponse({ error: { type: error.type, message: error.message } }, error.status)
      throw error
    }
    const text = new TextDecoder().decode(original)
    const requested = modelOf(text, target.path)
    // Whether the endpoint exists comes before which model was named: a removed public prefix is
    // a 404 no matter what the body says, and an unlisted action is refused rather than being
    // forwarded as a chat request. The internal prefixes are deliberately left alone.
    const clientFacing = !target.path.startsWith("/inference/")
    const route = routeFor(target.path, target.search, requested)
    if (clientFacing && !route) {
      return jsonResponse({ error: { type: "NotFound", message: "Not found" } }, 404)
    }
    // The public prefixes are wildcards, so an unlisted action would be forwarded as a chat
    // request. The internal prefixes are deliberately left alone: they are the escape hatch for
    // the actions the gateway does not re-express. Checked for both tier and plain requests.
    if (clientFacing) {
      const action = unsupportedAction(target.path)
      if (action) {
        return jsonResponse(
          { error: { type: "UnsupportedFeature", message: `${action} is not supported by this gateway` } },
          400,
        )
      }
    }
    // A request either names one of our tiers (`breeze`, plus the variant's effort in the body) or a
    // legacy model id.
    const parsed = parseTierModel(requested, bodyRecord(text))
    if (parsed) {
      return await routeTier(parsed, request, target, original, text, {
        deps,
        clientAbort: () => new ClientAbort(),
        sessionKey: sessionOf,
        limitedResponse: (seconds) => limitedResponse(seconds),
        limitedFor: (upstreams, seconds) => limitedFor(upstreams, seconds),
        race: async ({ request: inner, route, upstream, modelID, body, keys, shape }) => {
          // The side-effect scan must read the body that is actually sent, in the protocol it is
          // actually sent as. Scanning the caller's original body with the upstream's protocol
          // reported phantom tool fields, which forced every translated call to run one key at a
          // time with a compressed budget.
          const sent = body.length ? new TextDecoder().decode(body) : text
          const sizing = sizeCandidates(inner, route, sent, keys.length, deps)
          return await raceCandidates({
            request: inner,
            route: { ...route, upstream },
            pool: deps.pools[upstream],
            modelID,
            body,
            keys,
            shape,
            ...sizing,
            deps,
            fetcher,
          })
        },
      })
    }
    if (!route) {
      return jsonResponse(
        { error: { type: "UnsupportedModel", message: "This model cannot be used on this endpoint" } },
        400,
      )
    }
    let body = original
    let upstreamRoute = route
    let shape: ResponseShape | undefined
    if (route.upstream === "commandcode") {
      const upstream = resolveCcModel(requested, deps.commandcodeModels?.() ?? [])
      if (!upstream) {
        return jsonResponse(
          { error: { type: "UnknownModel", message: "Unknown CommandCode model; refresh the gateway page" } },
          400,
        )
      }
      const resolved = resolveCcTarget(route, upstream, text, original)
      if (!resolved.ok) {
        return jsonResponse({ error: { type: resolved.type, message: resolved.message } }, 400)
      }
      body = resolved.body
      shape = resolved.shape
      upstreamRoute = resolved.route
    }
    const pool = deps.pools[upstreamRoute.upstream]
    const sessionKey = sessionOf(request)
    const selection = pool.select(requested, sessionKey)
    const keys = pool.candidates(requested, sessionKey)
    if (keys.length === 0) return noKeyResponse(selection, upstreamRoute.upstream)

    if (request.signal?.aborted) throw new ClientAbort()
    return await raceCandidates({
      request,
      route: upstreamRoute,
      pool,
      modelID: requested,
      body,
      keys,
      shape,
      ...sizeCandidates(request, upstreamRoute, new TextDecoder().decode(body), keys.length, deps),
      deps,
      fetcher,
    })
  }
}

/** Shared request sizing: side-effect tools run one key at a time with a compressed budget. */
function sizeCandidates(
  request: Request,
  route: Route,
  text: string,
  keyCount: number,
  deps: ProxyDeps,
): { concurrency: number; perCandidateMs: number; effectiveDeadline: number } {
  const encoding = request.headers.get("content-encoding")
  const mayHaveSideEffects =
    (encoding !== null && encoding.toLowerCase() !== "identity") ||
    detectSideEffects(route.protocol, route.path, text).sideEffects
  const concurrency = mayHaveSideEffects ? 1 : deps.config.maxInflight
  const perCandidateMs = mayHaveSideEffects
    ? Math.min(deps.config.perCandidateMs, Math.floor((660_000 - 5_000) / keyCount))
    : deps.config.perCandidateMs
  const effectiveDeadline = Math.min(
    660_000,
    Math.max(
      deps.config.globalDeadlineMs,
      perCandidateMs * Math.ceil(keyCount / concurrency) + deps.config.hedgeDelayMs * (concurrency - 1) + 5_000,
    ),
  )
  return { concurrency, perCandidateMs, effectiveDeadline }
}

interface RaceInput {
  request: Request
  route: Route
  pool: Pool
  modelID: string
  body: Uint8Array
  keys: KeyState[]
  concurrency: number
  perCandidateMs: number
  effectiveDeadline: number
  deps: ProxyDeps
  fetcher: ProxyFetcher
  /** Set when the mapped upstream model speaks a different shape than the client called. */
  shape?: ResponseShape
}async function raceCandidates(input: RaceInput): Promise<Response> {
  const { deps, keys } = input
  let next = 0
  let active = 0
  let settled = false
  let clientAborted = false
  const controllers = new Set<AbortController>()
  const queue: CandidateResult[] = []
  const waiters: Array<(result: CandidateResult) => void> = []
  const failures: CandidateResult[] = []

  const push = (result: CandidateResult) => {
    const waiter = waiters.shift()
    if (waiter) waiter(result)
    else queue.push(result)
  }
  const take = () => {
    const value = queue.shift()
    if (value) return Promise.resolve(value)
    return new Promise<CandidateResult>((resolve) => waiters.push(resolve))
  }
  const launch = () => {
    if (settled || active >= input.concurrency || next >= keys.length) return
    const key = keys[next++]!
    const controller = new AbortController()
    controllers.add(controller)
    active++
    input.pool.markAttempt(key.id)
    void runCandidate(input, key, controller)
      .then((result) => {
        active--
        controllers.delete(controller)
        if (settled) return
        if (result.kind === "retry") launch()
        push(result)
      })
      .catch((error) => {
        active--
        controllers.delete(controller)
        if (settled) return
        if (error instanceof ClientAbort) {
          clientAborted = true
          abortAll()
          push({ kind: "retry", message: "client disconnected" })
          return
        }
        push({ kind: "retry", message: error instanceof Error ? error.message : String(error) })
      })
  }
  const abortAll = () => {
    for (const controller of controllers) controller.abort()
    controllers.clear()
  }
  const stop = () => {
    settled = true
    clearInterval(hedge)
    clearTimeout(deadline)
  }
  const clientSignal = input.request.signal
  const hedge = setInterval(() => {
    if (!settled) launch()
  }, deps.config.hedgeDelayMs)
  const deadline = setTimeout(() => {
    if (settled) return
    stop()
    abortAll()
    push({ kind: "timeout", reason: "attempt", message: "gateway deadline reached" })
  }, input.effectiveDeadline)
  const onClientAbort = () => {
    clientAborted = true
    stop()
    abortAll()
    push({ kind: "retry", message: "client disconnected" })
  }
  clientSignal?.addEventListener("abort", onClientAbort, { once: true })

  launch()
  while (true) {
    const result = await take()
    if (clientAborted) {
      stop()
      abortAll()
      clientSignal?.removeEventListener("abort", onClientAbort)
      return new Response(null, { status: 499 })
    }
    if (result.kind === "commit") {
      stop()
      abortAll()
      clientSignal?.removeEventListener("abort", onClientAbort)
      input.pool.markSuccess(result.key.id, input.modelID)
      input.pool.bind(sessionOf(input.request), result.key.id)
      if (input.route.upstream === "opencode") input.deps.pollers.opencode.scheduleRefresh(result.key.id)
      else input.deps.pollers.commandcode.scheduleRefresh(result.key.id)
      return result.response
    }
    if (result.kind === "terminal") {
      stop()
      abortAll()
      clientSignal?.removeEventListener("abort", onClientAbort)
      return new Response(result.body, { status: result.status, headers: result.headers })
    }
    failures.push(result)
    if (next >= keys.length && active === 0 && queue.length === 0) {
      stop()
      clientSignal?.removeEventListener("abort", onClientAbort)
      return finalFailure(input, failures)
    }
    launch()
  }
}

async function runCandidate(input: RaceInput, key: KeyState, controller: AbortController): Promise<CandidateResult> {
  const { deps, fetcher } = input
  let aborted: "attempt" | "reasoning" | "none" = "none"
  let attemptTimer: ReturnType<typeof setTimeout> | undefined
  let reasoningTimer: ReturnType<typeof setTimeout> | undefined
  const armAttempt = () => {
    if (attemptTimer) clearTimeout(attemptTimer)
    attemptTimer = setTimeout(() => {
      aborted = "attempt"
      controller.abort()
    }, deps.config.attemptTimeoutMs)
  }
  const armReasoning = () => {
    reasoningTimer = setTimeout(() => {
      aborted = "reasoning"
      controller.abort()
    }, input.perCandidateMs)
  }
  const clearTimers = () => {
    if (attemptTimer) clearTimeout(attemptTimer)
    if (reasoningTimer) clearTimeout(reasoningTimer)
  }
  armAttempt()
  armReasoning()
  try {
    let response = await fetchUpstream(input, key, false, controller.signal, fetcher)
    if (input.route.upstream === "opencode" && (response.status === 401 || response.status === 403) && key.workspaceID) {
      await response.body?.cancel().catch(() => undefined)
      response = await fetchUpstream(input, key, true, controller.signal, fetcher)
    }
    if (response.status >= 300 && response.status < 400) {
      clearTimers()
      return { kind: "terminal", status: 502, body: encodeError("BadGateway", "Upstream redirect is not allowed"), headers: jsonHeaders() }
    }
    if (response.status < 200 || response.status >= 300) {
      const bytes = await readLimited(response, MAX_ERROR_BODY)
      const status = response.status
      applyStatus(input.pool, key.id, input.modelID, status, retryAfterSeconds(response.headers))
      clearTimers()
      if (statusAction(status) === "terminal") {
        return {
          kind: "terminal",
          status,
          body: redactBytes(bytes, secretsOf(input, key)),
          headers: responseHeaders(response, { "content-type": response.headers.get("content-type") ?? "application/json" }),
        }
      }
      return { kind: "retry", status, retryAfter: retryAfterSeconds(response.headers), message: `upstream ${status}` }
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
    if (contentType.includes("text/event-stream")) {
      const result = await consumeSse({
        request: input.request,
        protocol: input.route.protocol,
        path: input.route.path,
        pool: input.pool,
        modelID: input.modelID,
        key,
        config: deps.config,
        response,
        controller,
        armAttempt,
        clearTimers,
        clientAbort: () => new ClientAbort(),
        onCommitKey: () => undefined,
        shape: input.shape,
        secrets: secretsOf(input, key),
        onData: input.route.upstream === "opencode" ? (data: string) => recordBillingSourceText(input.pool, key.id, data) : undefined,
      })
      return result as CandidateResult
    }
    const bytes = await readAllLimited(response, MAX_NON_STREAM_BODY)
    clearTimers()
    const jsonError = scanJsonError(bytes)
    if (jsonError) {
      const status = jsonError.status ?? 400
      applyStatus(input.pool, key.id, input.modelID, status)
      if (statusAction(status) === "retry") return { kind: "retry", status, message: jsonError.message }
      return {
        kind: "terminal",
        status,
        body: redactBytes(bytes, secretsOf(input, key)),
        headers: responseHeaders(response, { "content-type": response.headers.get("content-type") ?? "application/json" }),
      }
    }
    // A translated body keeps the client's own shape: the upstream reply is not what it asked for.
    if (input.route.upstream === "opencode") recordBillingSource(input.pool, key.id, bytes)
    const shaped = input.shape ? translateBody(input.shape, bytes) : undefined
    if (shaped?.failed) {
      clearTimers()
      return { kind: "terminal", status: 502, body: shaped.bytes, headers: jsonHeaders() }
    }
    return {
      kind: "commit",
      key,
      response: new Response(shaped?.bytes ?? bytes, {
        status: 200,
        headers: responseHeaders(response, { "x-should-retry": "false" }),
      }),
    }
  } catch (error) {
    clearTimers()
    if (error instanceof ClientAbort || input.request.signal?.aborted) throw new ClientAbort()
    if (aborted !== "none") {
      return { kind: "timeout", reason: aborted, message: aborted === "attempt" ? "no bytes before attempt timeout" : "no visible content before reasoning budget" }
    }
    // The race aborts every losing candidate as soon as one commits or the deadline passes. That
    // is a cancellation, not a network fault: cooling the key down here would knock healthy keys
    // out of the pool every time a slower sibling lost.
    if (controller.signal.aborted) return { kind: "retry", message: "cancelled" }
    networkCooldown(input.pool, key.id)
    return { kind: "retry", message: error instanceof Error ? error.message : String(error) }
  }
}

async function fetchUpstream(
  input: RaceInput,
  key: KeyState,
  orgHeader: boolean,
  signal: AbortSignal,
  fetcher: ProxyFetcher,
): Promise<Response> {
  const request = buildUpstreamRequest({
    request: input.request,
    route: input.route,
    key: key.key,
    workspaceID: key.workspaceID,
    body: input.body,
    orgHeader,
    signal,
  })
  return fetcher(request)
}

function finalFailure(input: RaceInput, failures: CandidateResult[]): Response {
  const terminal = failures.find((item) => item.kind === "terminal")
  if (terminal && terminal.kind === "terminal") {
    return new Response(terminal.body, { status: terminal.status, headers: terminal.headers })
  }
  const selection = input.pool.select(input.modelID, sessionOf(input.request))
  if (selection.kind === "limited") {
    const retry = failures
      .filter((item): item is Extract<CandidateResult, { kind: "retry" }> => item.kind === "retry")
      .map((item) => item.retryAfter)
      .filter((value): value is number => value !== undefined)
    return limitedResponse(retry.length ? Math.min(...retry) : selection.retryAfterSeconds, input.route.upstream)
  }
  if (selection.kind === "unusable") {
    return jsonResponse(
      { error: { type: "NoUsableKey", message: `No usable ${UPSTREAM_LABELS[input.route.upstream]} key. Open the gateway page to add one.` } },
      503,
    )
  }
  if (failures.every((item) => item.kind === "timeout")) {
    return jsonResponse({ error: { type: "GatewayTimeout", message: "All gateway candidates timed out" } }, 504)
  }
  const last = failures.at(-1)
  // This branch rebuilds the message from a retry result, so it never went through redactBytes.
  // An upstream error can quote the key it rejected, so it has to be scrubbed here too.
  const secrets = [input.deps.store.clientKey ?? "", ...input.pool.list().map((item) => item.key)]
  const detail = last && "message" in last && last.message ? redactText(last.message, secrets) : undefined
  return jsonResponse(
    {
      error: {
        type: "NoUsableKey",
        message: detail ? `All gateway candidates failed: ${detail}` : "All gateway candidates failed",
      },
    },
    503,
  )
}

function secretsOf(input: RaceInput, key: KeyState): string[] {
  return [key.key, input.deps.store.clientKey ?? "", ...input.pool.list().map((item) => item.key)]
}
export function extractClientKey(request: Request, search: string): string | undefined {
  const authorization = request.headers.get("authorization")
  if (authorization?.toLowerCase().startsWith("bearer ")) return authorization.slice(7).trim()
  const apiKey = request.headers.get("x-api-key")
  if (apiKey) return apiKey.trim()
  const google = request.headers.get("x-goog-api-key")
  if (google) return google.trim()
  const params = new URLSearchParams(search)
  return params.get("key") ?? params.get("api_key") ?? undefined
}

export function sessionOf(request: Request): string | undefined {
  const value = request.headers.get("x-opencode-session-id") ?? request.headers.get("x-opencode-session")
  return value?.slice(0, 512) || undefined
}

export function modelOf(body: string, path: string): string {
  try {
    const value = JSON.parse(body)
    if (isRecord(value) && typeof value.model === "string" && value.model) return value.model
  } catch {
    // fall through to the path
  }
  const match = path.match(/\/models\/([^/:]+)/)
  return match?.[1] ?? "unknown"
}

/** The two client-visible model endpoints, or undefined for every other path. */
function modelListShape(path: string): { shape: ModelListShape; id?: string } | undefined {
  if (path === "/v1/models") return { shape: "openai" }
  if (path === "/anthropic/v1/models") return { shape: "anthropic" }
  const single = /^\/(v1|anthropic\/v1)\/models\/([^/]+)$/.exec(path)
  if (!single) return undefined
  return { shape: single[1] === "v1" ? "openai" : "anthropic", id: decodeURIComponent(single[2]!) }
}

/** The parsed request body, or undefined when it is not a JSON object. */
function bodyRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

function resolveCcModel(modelID: string, catalog: readonly CommandcodeModel[]): CommandcodeModel | undefined {
  return catalog.find((model) => commandcodeLocalID(model.id) === modelID) ?? catalog.find((model) => model.id === modelID)
}

function scanJsonError(bytes: Uint8Array): { status?: number; message?: string } | undefined {  if (bytes.byteLength === 0) return undefined
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return undefined
  }
  const items = Array.isArray(value) ? value : [value]
  for (const item of items) {
    if (!isErrorEnvelope(item)) continue
    return { status: extractStatus(item), message: errorMessage(item) }
  }
  return undefined
}

function secureEqual(left: string, right: string): boolean {
  const a = createHash("sha256").update(left).digest()
  const b = createHash("sha256").update(right).digest()
  return timingSafeEqual(a, b)
}
