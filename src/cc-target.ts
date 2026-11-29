/**
 * Resolves a named Command Code model to the endpoint and body shape its catalog entry requires.
 * Command Code refuses a model on any endpoint but the ones it published for that model, so the
 * client's chosen base cannot decide the shape on its own.
 */
import type { ResponseShape } from "./translate-response"
import type { CcModel } from "./catalog"
import { ccEndpointFor, ccProtocolFor, type Route } from "./routing"
import { parseChatRequest, renderChatRequest, type ChatProtocol } from "./translate-chat"
import { isRecord } from "./protocols"

export type CcResolution =
  | { ok: true; route: Route; body: Uint8Array; shape?: ResponseShape }
  | { ok: false; type: string; message: string }

export function resolveCcTarget(
  route: Route,
  upstream: CcModel,
  text: string,
  original: Uint8Array,
): CcResolution {
  const required = ccProtocolFor(upstream.endpoints)
  if (!required) return { ok: false, type: "UnsupportedModel", message: `${upstream.id} cannot be called by this gateway` }
  const path = ccEndpointFor(required)!
  const clientProtocol = route.protocol as ChatProtocol
  if (required === clientProtocol) {
    return { ok: true, route: { ...route, protocol: required, path }, body: rewriteModel(text, upstream.id, original) }
  }
  // The client spoke a different shape than the model accepts, so the request is re-expressed.
  const request = parseChatRequest(clientProtocol, bodyRecord(text), effortOf(text))
  if (!request) {
    return { ok: false, type: "UnsupportedModel", message: `${upstream.id} cannot be read on this endpoint` }
  }
  const effort = request.effort
  const rendered = renderChatRequest(required, { ...request, model: upstream.id, effort })
  return {
    ok: true,
    route: { ...route, protocol: required, path },
    body: new TextEncoder().encode(JSON.stringify(rendered)),
    shape: { client: clientProtocol, upstream: required },
  }
}

function rewriteModel(text: string, upstreamID: string, original: Uint8Array): Uint8Array {
  try {
    const value = JSON.parse(text)
    if (!isRecord(value)) return original
    value.model = upstreamID
    return new TextEncoder().encode(JSON.stringify(value))
  } catch {
    return original
  }
}

function bodyRecord(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function effortOf(text: string): string | null {
  const value = bodyRecord(text)
  const effort = isRecord(value) ? value.reasoning_effort : undefined
  return typeof effort === "string" && effort ? effort : null
}
