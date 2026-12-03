import type { Config } from "./config"
import { requiredAllKeysMsFor } from "./config"
import type { Pool } from "./pool"
import type { Meter, Usage } from "./pool"
import type { Store } from "./store"
import { MAX_KEYS_PER_UPSTREAM, KeyError, StoreError, type StoreSnapshot } from "./store"
import { LockError } from "./store-lock"
import type { UsagePoller } from "./usage"
import type { GatewayInfo, ProviderStatus } from "./status"
import type { CatalogView } from "./catalog"
import { pageHtml } from "./dashboard/page"
import { styleCss } from "./dashboard/style"
import { scriptJs } from "./dashboard/script"
import { UPSTREAM_IDS, isUpstreamID, type UpstreamID } from "./upstream-id"
import {
  STRENGTH_IDS,
  STRENGTH_LABELS,
  TIER_IDS,
  STRENGTH_EFFORT,
  isStrengthID,
  isTierID,
  labelProblem,
  tierLabel,
  type TierModel,
  type TierSlot,
} from "./tiers"
import { maskKey } from "./redact"
import {
  HttpError,
  errorResponse,
  jsonResponse,
  requireJson,
  securityHeaders,
} from "./security"

export const VERSION = "0.1.0"

export interface AdminContext {
  store: Store
  pools: Record<UpstreamID, Pool>
  pollers: Record<UpstreamID, UsagePoller>
  catalog: {
    refresh(): Promise<void>
    status(): CatalogView
  }
  config: Config
  port(): number
  gatewayInfo(): GatewayInfo
  providerStatus(port: number): ProviderStatus
  initializing(): boolean
  canRetryStore(): boolean
  afterStoreRecovered(): void
  onKeysChanged(): void
}

export interface StorePublic {
  ok: boolean
  available: boolean
  retryable: boolean
  error: string | null
  persisted: boolean
  writable: boolean
  recovery: StoreSnapshot["recovery"]
  lockDB: {
    ok: boolean
    error: string | null
    errorCode: string | null
    manualDeleteRequired: boolean
  }
}

export function storePublic(snapshot: StoreSnapshot): StorePublic {
  const lock = snapshot.lockDB
  const error = lock.ok || lock.errorCode === null
    ? null
    : lock.errorCode === "corrupt"
      ? "Lock database is corrupt. Stop every gateway/OpenCode process and delete the lock DB and its side files."
      : lock.errorCode === "legacy"
        ? "Lock database is missing or has stale side files. Stop every gateway/OpenCode process and delete the lock DB side files."
        : lock.errorCode === "busy"
          ? "Lock database is busy. Retry."
          : lock.errorCode === "permission"
            ? "Lock database permission denied."
            : lock.errorCode === "disk"
              ? "Disk is full."
              : "Lock database I/O error."
  return {
    ok: snapshot.ok,
    available: snapshot.available,
    retryable: snapshot.retryable,
    error,
    persisted: snapshot.persisted,
    writable: snapshot.writable,
    recovery: snapshot.recovery,
    lockDB: {
      ok: lock.ok,
      error: lock.ok ? null : error,
      errorCode: lock.errorCode === "legacy" ? "legacy_side_files" : lock.errorCode,
      manualDeleteRequired: lock.manualDeleteRequired,
    },
  }
}

export async function handleAdmin(
  request: Request,
  url: URL,
  context: AdminContext,
): Promise<Response | undefined> {
  try {
    if (request.method === "GET" && url.pathname === "/") {
      return new Response(pageHtml, { headers: securityHeaders("text/html; charset=utf-8", true) })
    }
    if (request.method === "GET" && url.pathname === "/app.js") {
      return new Response(scriptJs, { headers: securityHeaders("text/javascript; charset=utf-8", true) })
    }
    if (request.method === "GET" && url.pathname === "/app.css") {
      return new Response(styleCss, { headers: securityHeaders("text/css; charset=utf-8", true) })
    }
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse(health(context))
    }
    if (request.method === "GET" && url.pathname === "/usage") {
      return usage(context)
    }
    if (request.method === "GET" && url.pathname === "/admin/config") {
      return jsonResponse(configResponse(context))
    }
    if (url.pathname === "/admin/tiers" && request.method === "POST") {
      return await setTier(request, context)
    }
    if (url.pathname === "/admin/tier-labels" && request.method === "POST") {
      return await setTierLabel(request, context)
    }
    if (url.pathname === "/admin/keys" && request.method === "POST") {
      return await addKey(request, context)
    }
    const keyPath = url.pathname.match(/^\/admin\/keys\/([^/]+)$/)
    if (keyPath && request.method === "DELETE") {
      return await removeKey(request, decodeURIComponent(keyPath[1]!), context)
    }
    if (keyPath && request.method === "PATCH") {
      return await updateKey(request, decodeURIComponent(keyPath[1]!), context)
    }
    if (url.pathname === "/admin/keys/order" && request.method === "POST") {
      return await reorder(request, context)
    }
    if (url.pathname === "/admin/refresh" && request.method === "POST") {
      return await refresh(request, context)
    }
    if (url.pathname === "/admin/store/retry" && request.method === "POST") {
      return await retryStore(request, context)
    }
    if (url.pathname === "/health" && request.method !== "GET") {
      throw new HttpError(405, "MethodNotAllowed", "Method not allowed")
    }
    if (url.pathname.startsWith("/admin/") || url.pathname === "/usage" || url.pathname === "/") {
      return undefined
    }
    return undefined
  } catch (error) {
    return mapError(error)
  }
}

function mapError(error: unknown): Response {
  if (error instanceof HttpError) return errorResponse(error)
  if (error instanceof KeyError) {
    const status = error.code === "duplicate" ? 409 : error.code === "not-found" ? 404 : 400
    return jsonResponse({ error: { type: "KeyError", code: error.code, message: error.message } }, status)
  }
  if (error instanceof LockError) {
    return jsonResponse(
      {
        error: {
          type: "StoreUnavailable",
          code: error.code,
          message: error.message,
          manualDeleteRequired: error.manualDeleteRequired,
        },
      },
      503,
    )
  }
  if (error instanceof StoreError) {
    return jsonResponse({ error: { type: "StoreError", code: error.code, message: error.message } }, error.code === "write" || error.code === "too-large" ? 500 : 503)
  }
  if (error instanceof URIError) return jsonResponse({ error: { type: "InvalidPath", message: "Path encoding is invalid" } }, 400)
  return jsonResponse({ error: { type: "InternalError", message: "Internal error" } }, 500)
}

function health(context: AdminContext): unknown {
  const snapshot = context.store.snapshot()
  // Status only. The model list, the catalog and the per-key detail used to ride along and made
  // this 11 KB; the page reads `/admin/config` when it needs them.
  const available = UPSTREAM_IDS.reduce((total, upstream) => {
    context.pools[upstream].sync(context.store.keysFor(upstream))
    return total + context.pools[upstream].aggregate().available
  }, 0)
  const status = context.providerStatus(context.port())
  return {
    ok: snapshot.available,
    service: "opencode-api-gateway",
    version: VERSION,
    port: context.port(),
    keys: snapshot.keys.length,
    available,
    updatedAt: context.pools.opencode.latestUsageAt(),
    initializing: context.initializing(),
    clientKeyHash: snapshot.clientKeyHash,
    clientKeySource: snapshot.clientKeySource,
    dataFileHash: snapshot.dataFileHash,
    store: storePublic(snapshot),
    provider: {
      sourceFound: status.sourceFound,
      registered: status.registered,
      error: status.error,
      skippedModels: status.skippedModels,
    },
  }
}

function usage(context: AdminContext): Response {
  const snapshot = context.store.snapshot()
  if (!snapshot.available) {
    return jsonResponse(
      {
        error: { type: "store_unavailable", message: "Gateway store is not available" },
        store: storePublic(snapshot),
      },
      503,
    )
  }
  const opencode = context.pools.opencode
  const commandcode = context.pools.commandcode
  opencode.sync(context.store.keysFor("opencode"))
  commandcode.sync(context.store.keysFor("commandcode"))
  // One list in the user's own order: the data file already stores keys in that order, and the
  // platform is an internal detail the page never shows.
  const views = new Map<string, ReturnType<typeof opencode.views>[number] & { upstream: UpstreamID }>()
  for (const view of opencode.views()) views.set(view.id, { ...view, upstream: "opencode" })
  for (const view of commandcode.views()) views.set(view.id, { ...view, upstream: "commandcode" })
  const keys = snapshot.keys.flatMap((item) => {
    const view = views.get(item.id)
    return view ? [view] : []
  })
  return jsonResponse({
    updatedAt: Math.max(opencode.latestUsageAt(), commandcode.latestUsageAt()),
    keys,
    combined: combine(keys),
  })
}

/**
 * Every key counts the same, whichever platform it belongs to. Each window is averaged on its own
 * from the per-key meters, so a key with no data for that window is left out instead of counted as
 * zero. Averaging per-key values avoids rounding each platform first and then averaging the two
 * rounded numbers, which would shift the result by up to 0.1.
 */
function combine(keys: ReadonlyArray<{ status: string; upstream: UpstreamID; usage: Usage | null }>) {
  const counted = keys.filter((key) => key.usage && key.status !== "invalid" && key.status !== "unavailable")
  const now = Date.now()
  const window = (pick: (usage: Usage) => Meter | null): { percent: number; remaining: number; resetsAt: number } | null => {
    const meters = counted
      .map((key) => pick(key.usage!))
      .filter((meter): meter is Meter => meter !== null)
    if (meters.length === 0) return null
    const total = meters.reduce((sum, meter) => sum + (meter.limited ? 100 : clamp(meter.percent, 0, 100)), 0)
    const percent = round1(total / meters.length)
    // Keys reset independently; the combined bar resets when the first one frees quota.
    const future = meters.map((meter) => meter.resetsAt).filter((at) => at > now)
    return { percent, remaining: round1(100 - percent), resetsAt: future.length > 0 ? Math.min(...future) : 0 }
  }
  return {
    keys: counted.length,
    total: keys.length,
    available: keys.filter((key) => key.status !== "limited" && key.status !== "invalid" && key.status !== "unavailable").length,
    unknown: keys.filter((key) => !key.usage).length,
    rolling: window((usage) => usage.rolling),
    weekly: window((usage) => usage.weekly),
    monthly: window((usage) => usage.monthly),
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function configResponse(context: AdminContext): unknown {
  const snapshot = context.store.snapshot()
  const status = context.providerStatus(context.port())
  const base = `http://127.0.0.1:${context.port()}`
  return {
    version: VERSION,
    port: context.port(),
    dataFile: snapshot.dataFile,
    dataFileHash: snapshot.dataFileHash,
    clientKey: snapshot.clientKey,
    clientKeySource: snapshot.clientKeySource,
    baseURLs: {
      openai: `${base}/v1`,
      anthropic: `${base}/anthropic/v1`,
      gemini: `${base}/google/v1beta`,
    },
    providerID: "opencode-api-gateway",
    store: storePublic(snapshot),
    // The page only exists while the plugin option `enabled` is true, so this is always true here;
    // the real kill switch stops the plugin before this server is ever created.
    enabled: context.config.enabled,
    tiers: context.store.tiers,
    tierMeta: {
      tiers: TIER_IDS.map((tier) => ({
        // `id` is the model id a client sends; `label` is display only.
        id: tier,
        label: tierLabel(tier, context.store.tierLabels),
      })),
      strengths: STRENGTH_IDS.map((strength) => ({
        id: strength,
        label: STRENGTH_LABELS[strength],
        effort: STRENGTH_EFFORT[strength],
      })),
    },
    catalog: status.models,
    provider: status,
    gateway: {
      ...context.gatewayInfo(),
      configured: {
        maxInflight: typeof context.config.configured.maxInflight === "number" ? context.config.configured.maxInflight : context.config.maxInflight,
      },
      effective: {
        maxInflight: context.config.maxInflight,
        perCandidateMs: context.config.perCandidateMs,
        maxKeysForConfig: context.config.maxKeysForConfig,
        maxKeysPerUpstream: MAX_KEYS_PER_UPSTREAM,
        requiredAllKeysMs: Object.fromEntries(
          UPSTREAM_IDS.map((upstream) => [
            upstream,
            requiredAllKeysMsFor(context.config, context.store.keysFor(upstream).length),
          ]),
        ),
      },
    },
  }
}

async function addKey(request: Request, context: AdminContext): Promise<Response> {
  const body = await requireJson(request)
  if (typeof body !== "object" || body === null) throw new HttpError(400, "InvalidRequest", "Body must be an object")
  const input = body as Record<string, unknown>
  if (typeof input.key !== "string") throw new HttpError(400, "InvalidRequest", "key is required")
  if (input.label !== undefined && typeof input.label !== "string") throw new HttpError(400, "InvalidRequest", "label must be a string")
  if (input.workspaceID !== undefined && typeof input.workspaceID !== "string") {
    throw new HttpError(400, "InvalidRequest", "workspaceID must be a string")
  }
  if (input.upstream !== undefined && !isUpstreamID(input.upstream)) {
    throw new HttpError(400, "InvalidRequest", "upstream must be a supported platform")
  }
  const upstream: UpstreamID = input.upstream ?? "opencode"
  const record = context.store.addKey(
    {
      upstream,
      label: (input.label as string) ?? "",
      key: input.key,
      workspaceID: input.workspaceID as string | undefined,
    },
    context.config.maxKeysForConfig,
  )
  context.pools[upstream].sync(context.store.keysFor(upstream))
  context.pollers[upstream].scheduleRefresh(record.id)
  // A new key may be the first one either catalog can use, so ask both lists again.
  void context.catalog.refresh().catch(() => undefined)
  context.onKeysChanged()
  const order = context.store.snapshot().keys.find((item) => item.id === record.id)?.order ?? 0
  return jsonResponse(
    {
      key: {
        id: record.id,
        label: record.label,
        masked: maskKey(record.key),
        upstream,
        order,
      },
    },
    201,
  )
}

async function removeKey(request: Request, id: string, context: AdminContext): Promise<Response> {
  await requireJson(request)
  const upstream = context.store.keys.find((item) => item.id === id)?.upstream
  context.store.removeKey(id)
  if (upstream) context.pools[upstream].sync(context.store.keysFor(upstream))
  context.onKeysChanged()
  return jsonResponse({ ok: true })
}

/**
 * Edits one key's label, secret, or workspace.
 *
 * `upstream` is rejected rather than ignored: a caller that tries to move a key must learn that a
 * key belongs to the account that issued it, so moving one is add-and-delete.
 */
async function updateKey(request: Request, id: string, context: AdminContext): Promise<Response> {
  const body = await requireJson(request)
  if (typeof body !== "object" || body === null) throw new HttpError(400, "InvalidRequest", "Body must be an object")
  const input = body as Record<string, unknown>
  if (input.upstream !== undefined) {
    throw new HttpError(400, "InvalidRequest", "upstream cannot be changed; add a new key and delete this one")
  }
  if (input.label !== undefined && typeof input.label !== "string") {
    throw new HttpError(400, "InvalidRequest", "label must be a string")
  }
  if (input.key !== undefined && typeof input.key !== "string") {
    throw new HttpError(400, "InvalidRequest", "key must be a string")
  }
  if (input.workspaceID !== undefined && input.workspaceID !== null && typeof input.workspaceID !== "string") {
    throw new HttpError(400, "InvalidRequest", "workspaceID must be a string or null")
  }
  const upstream = context.store.keys.find((item) => item.id === id)?.upstream
  const record = context.store.updateKey(id, {
    ...(typeof input.label === "string" ? { label: input.label } : {}),
    ...(typeof input.key === "string" ? { key: input.key } : {}),
    ...(input.workspaceID !== undefined ? { workspaceID: input.workspaceID as string | null } : {}),
  })
  const rotated = typeof input.key === "string" && input.key.trim().length > 0
  if (upstream) {
    context.pools[upstream].sync(context.store.keysFor(upstream))
    // A new secret needs new quota data, and on CommandCode a new model catalog.
    if (rotated) {
      context.pollers[upstream].scheduleRefresh(record.id)
      // A rotated key is what both lists authenticate with, so neither keeps an old answer.
      void context.catalog.refresh().catch(() => undefined)
    }
  }
  context.onKeysChanged()
  return jsonResponse({
    key: {
      id: record.id,
      label: record.label,
      masked: maskKey(record.key),
      upstream: record.upstream,
      workspaceID: record.workspaceID ?? null,
    },
  })
}

async function reorder(request: Request, context: AdminContext): Promise<Response> {
  const body = await requireJson(request)
  if (typeof body !== "object" || body === null) throw new HttpError(400, "InvalidRequest", "Body must be an object")
  const input = body as Record<string, unknown>
  if (input.upstream !== undefined && input.upstream !== null && !isUpstreamID(input.upstream)) {
    throw new HttpError(400, "InvalidRequest", "upstream must be a supported platform")
  }
  // No `upstream` means the whole list, which is the order the page shows. Naming one restricts
  // the change to that pool, which is what an older page sent.
  const upstream: UpstreamID | null =
    input.upstream === undefined || input.upstream === null ? null : (input.upstream as UpstreamID)
  const ids = input.ids
  if (!Array.isArray(ids) || ids.some((item) => typeof item !== "string")) {
    throw new HttpError(400, "InvalidRequest", "ids must be an array of strings")
  }
  context.store.reorderKeys(upstream, ids as string[])
  if (upstream === null) {
    for (const id of UPSTREAM_IDS) context.pools[id].sync(context.store.keysFor(id))
  } else {
    context.pools[upstream].sync(context.store.keysFor(upstream))
  }
  context.onKeysChanged()
  return jsonResponse({ ok: true })
}

async function setTier(request: Request, context: AdminContext): Promise<Response> {
  const body = await requireJson(request)
  if (typeof body !== "object" || body === null) throw new HttpError(400, "InvalidRequest", "Body must be an object")
  const input = body as Record<string, unknown>
  if (!isTierID(input.tier)) throw new HttpError(400, "InvalidRequest", `tier must be ${TIER_IDS.join(", ")}`)
  if (!isStrengthID(input.strength)) throw new HttpError(400, "InvalidRequest", "strength must be low, medium or high")
  const current = context.store.tiers[input.tier][input.strength]
  const slot = readSlot(input, current)
  context.store.setTier(input.tier, input.strength, slot)
  context.onKeysChanged()
  return jsonResponse({ ok: true, tiers: context.store.tiers })
}

/**
 * Renames one tier's label. Required and rejected rather than defaulted: a silent fallback would
 * leave the page showing a name the user did not choose.
 *
 * The tier id is what a client sends, so it is never writable here.
 */
async function setTierLabel(request: Request, context: AdminContext): Promise<Response> {
  const body = await requireJson(request)
  if (typeof body !== "object" || body === null) throw new HttpError(400, "InvalidRequest", "Body must be an object")
  const input = body as Record<string, unknown>
  if (!isTierID(input.tier)) throw new HttpError(400, "InvalidRequest", `tier must be ${TIER_IDS.join(", ")}`)
  if (typeof input.label !== "string") throw new HttpError(400, "InvalidRequest", "label is required")
  const label = input.label.trim()
  const labels = context.store.tierLabels
  const others = TIER_IDS.filter((tier) => tier !== input.tier).map((tier) => labels[tier])
  const problem = labelProblem(label, others)
  if (problem) throw new HttpError(400, "InvalidRequest", `label ${problem}`)
  context.store.setTierLabel(input.tier, label)
  // The model selector shows the label, so a rename needs the same reload a tier change does.
  context.onKeysChanged()
  return jsonResponse({ ok: true, tierLabels: context.store.tierLabels })
}

/**
 * A field that is absent keeps its current value; an explicit null clears it. Treating "absent" as
 * null would let a partial save silently wipe the other upstream's mapping. Each half is a
 * `{ id, effort }` pair; a bare string is still accepted for a script that only sets the model.
 */
function readSlot(input: Record<string, unknown>, current: TierSlot): TierSlot {
  return { opencode: readTierModel("opencode", input, current.opencode), commandcode: readTierModel("commandcode", input, current.commandcode) }
}

function readTierModel(name: "opencode" | "commandcode", input: Record<string, unknown>, current: TierModel): TierModel {
  if (!(name in input)) return current
  const value = input[name]
  if (value === null || value === undefined) return { id: null, effort: null }
  if (typeof value === "string") {
    const id = value.trim() || null
    return { id, effort: id ? (current.effort ?? null) : null }
  }
  if (typeof value !== "object") throw new HttpError(400, "InvalidRequest", `${name} must be an object, a string or null`)
  const record = value as Record<string, unknown>
  if (record.id !== undefined && record.id !== null && typeof record.id !== "string") {
    throw new HttpError(400, "InvalidRequest", `${name}.id must be a string or null`)
  }
  const id = typeof record.id === "string" ? record.id.trim() || null : null
  if (!id) return { id: null, effort: null }
  if (record.effort !== undefined && record.effort !== null && typeof record.effort !== "string") {
    throw new HttpError(400, "InvalidRequest", `${name}.effort must be a string or null`)
  }
  if (record.effort === undefined) return { id, effort: current.effort ?? null }
  if (record.effort === null) return { id, effort: null }
  return { id, effort: (record.effort as string).trim() || null }
}

async function refresh(request: Request, context: AdminContext): Promise<Response> {
  await requireJson(request)
  const result = await Promise.race([
    // Each pool throttles on its own; one pool being throttled must not block the other.
    Promise.allSettled(UPSTREAM_IDS.map((upstream) => context.pollers[upstream].manualRefresh())).then(
      () => "ok" as const,
    ),
    new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 10_000)),
  ])
  if (result === "timeout") throw new HttpError(504, "Timeout", "Usage refresh timed out")
  await context.catalog.refresh().catch(() => undefined)
  return jsonResponse({
    ok: true,
    updatedAt: Math.max(context.pools.opencode.latestUsageAt(), context.pools.commandcode.latestUsageAt()),
    catalog: context.catalog.status(),
  })
}

async function retryStore(request: Request, context: AdminContext): Promise<Response> {
  await requireJson(request)
  const before = context.store.statusView
  if (before.lockDB.manualDeleteRequired) {
    throw new HttpError(409, "ManualDeleteRequired", "Stop every gateway process and delete the lock DB and its side files")
  }
  if (!context.canRetryStore()) {
    throw new HttpError(409, "GatewayStopping", "Gateway instance is stopping or already cleaned up")
  }
  const inFlight = context.store.reopening
  if (inFlight) {
    const first = await Promise.race([
      inFlight,
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 300)),
    ])
    if (first) {
      if (!context.canRetryStore()) throw new HttpError(409, "GatewayStopping", "Gateway instance is stopping")
      context.afterStoreRecovered()
      return jsonResponse({ ok: true, store: storePublic(context.store.snapshot()) })
    }
  }
  const ok = await context.store.reopen(2_000)
  if (!ok) {
    if (context.store.statusView.lockDB.manualDeleteRequired) {
      throw new HttpError(409, "ManualDeleteRequired", "Stop every gateway process and delete the lock DB and its side files")
    }
    throw new HttpError(503, "StoreUnavailable", "Store is still unavailable", { store: storePublic(context.store.snapshot()) })
  }
  if (!context.canRetryStore()) throw new HttpError(409, "GatewayStopping", "Gateway instance is stopping")
  context.afterStoreRecovered()
  return jsonResponse({ ok: true, store: storePublic(context.store.snapshot()) })
}
