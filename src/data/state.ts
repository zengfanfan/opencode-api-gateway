import { object, platforms, strengths, tiers } from "../domain"
import type { Choice, Json, Key, Platform, State, Tier } from "../domain"

export class DataError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
  }
}

const labels = { haiku: "Haiku", sonnet: "Sonnet", opus: "Opus" }
const oldNames = { haiku: "breeze", sonnet: "gale", opus: "storm" }
const effort = { low: "low", medium: "high", high: "max" }
const defaults = { opencode: "deepseek-v4.1-flash", commandcode: "deepseek/deepseek-v4.1-flash" }

function record(value: unknown): Json {
  if (!object(value)) throw new DataError("Expected an object")
  return value
}

function text(value: unknown, limit: number) {
  if (typeof value !== "string" || value.trim().length > limit || /[\x00-\x1f\x7f]/.test(value)) {
    throw new DataError("Invalid text field")
  }
  return value.trim()
}

function platform(value: unknown): Platform {
  if (value === "opencode" || value === "commandcode") return value
  throw new DataError("Unknown platform")
}

function choice(value: unknown, fallback: string | null): Choice {
  if (value === null) return { id: null, effort: null }
  const input = typeof value === "string" ? { id: value } : record(value)
  const id = input.id === null ? null : text(input.id, 512) || null
  if (!id || input.effort === null) return { id, effort: null }
  return { id, effort: input.effort === undefined ? fallback : text(input.effort, 80) || null }
}

function table(saved?: Json) {
  const result = {} as State["tiers"]
  for (const tier of tiers) {
    const row = saved && record(saved[tier] ?? saved[oldNames[tier]])
    result[tier] = {} as State["tiers"][Tier]
    for (const strength of strengths) {
      const cell: Json = row ? record(row[strength]) : defaults
      const read = (name: Platform, legacy: string) => {
        const value = name in cell ? cell[name] : cell[legacy]
        return choice(value ?? null, typeof value === "string" ? effort[strength] : null)
      }
      result[tier][strength] = { opencode: read("opencode", "go"), commandcode: read("commandcode", "cc") }
    }
  }
  return result
}

export function fresh(): State {
  return {
    version: 4,
    clientKey: "sk-gateway-" + crypto.randomUUID().replaceAll("-", ""),
    keys: [],
    tiers: table(),
    tierLabels: { ...labels },
  }
}

// Migration builds a new in-memory snapshot. Only an explicit edit persists the new format.
export function decode(input: unknown): State {
  const data = record(input)
  const version = data.version
  if (version !== 1 && version !== 2 && version !== 3 && version !== 4) throw new DataError("Unknown version")
  const clientKey = text(data.clientKey, 64)
  if (!clientKey.startsWith("sk-gateway-") || clientKey.length < 32 || !Array.isArray(data.keys)) {
    throw new DataError("Invalid gateway data")
  }
  const seen = new Set<string>()
  const keys = data.keys.map((value): Key => {
    const entry = record(value)
    const id = text(entry.id, 128)
    const key = text(entry.key, 512)
    if (!id.startsWith("key_") || !key || seen.has(id) || typeof entry.createdAt !== "number" || !Number.isFinite(entry.createdAt)) {
      throw new DataError("Invalid key record")
    }
    seen.add(id)
    const source = version === 1 ? "opencode" : entry.upstream
    const upstream = platform(source === "go" ? "opencode" : source === "cc" ? "commandcode" : source)
    const item: Key = { id, key, upstream, label: text(entry.label, 80), createdAt: entry.createdAt }
    if (upstream === "opencode" && entry.workspaceID) item.workspaceID = text(entry.workspaceID, 128)
    return item
  })
  const tierLabels = { ...labels }
  if (object(data.tierLabels)) {
    for (const tier of tiers) {
      const value = data.tierLabels[tier] ?? data.tierLabels[oldNames[tier]]
      if (typeof value === "string" && value.trim() && value.trim().length <= 40) tierLabels[tier] = value.trim()
    }
    if (new Set(Object.values(tierLabels)).size !== tiers.length) Object.assign(tierLabels, labels)
  }
  return { version: 4, clientKey, keys, tiers: table(version >= 3 ? record(data.tiers) : undefined), tierLabels }
}

function reorder(state: State, input: Json) {
  const selected = input.upstream == null ? null : platform(input.upstream)
  const keys = new Map(state.keys.filter(key => !selected || selected === key.upstream).map(key => [key.id, key]))
  const ids = input.ids
  if (!Array.isArray(ids) || ids.length !== keys.size || new Set(ids).size !== keys.size || ids.some(id => !keys.has(id))) {
    throw new DataError("Order must contain each key once")
  }
  let next = 0
  state.keys = state.keys.map(key => keys.has(key.id) ? keys.get(ids[next++])! : key)
}

export function maskKey(key: string) {
  return key.length > 12 ? key.slice(0, 4) + "••••" + key.slice(-4) : "••••"
}

function saveKey(state: State, input: Json, current?: Key) {
  const upstream = current?.upstream ?? platform(input.upstream ?? "opencode")
  if (current && input.upstream !== undefined) throw new DataError("Cannot change platform")
  const count = state.keys.filter(item => item.upstream === upstream).length
  if (!current && count >= 20) throw new DataError("Key limit reached")
  const key = (input.key !== undefined && text(input.key, 512)) || current?.key
  if (!key) throw new DataError("Key required")
  if (state.keys.some(item => item.id !== current?.id && item.key === key)) throw new DataError("Duplicate key", 409)
  const name = upstream === "opencode" ? "OpenCode" : "CommandCode"
  const suppliedLabel = input.label === undefined ? undefined : text(input.label, 80)
  if (current && suppliedLabel === "") throw new DataError("Label required")
  const label = suppliedLabel || current?.label || name + " #" + (count + 1)
  const item: Key = current ?? { id: "key_" + crypto.randomUUID(), upstream, key, label, createdAt: Date.now() }
  item.label = label
  item.key = key
  if (upstream === "opencode" && input.workspaceID !== undefined) {
    const workspace = input.workspaceID === null ? "" : text(input.workspaceID, 128)
    if (workspace) item.workspaceID = workspace
    else delete item.workspaceID
  }
  if (!current) state.keys.push(item)
  // Only return explicitly public fields, even if the persisted record gains new secrets.
  const view = { id: item.id, label, masked: maskKey(key), upstream }
  if (current) return { status: 200, body: { key: { ...view, workspaceID: item.workspaceID ?? null } } }
  return { status: 201, body: { key: { ...view, order: state.keys.length - 1 } } }
}

export function edit(state: State, method: string, path: string, body: Json) {
  if (method === "POST") {
    if (path === "/admin/keys") return saveKey(state, body)
    if (path === "/admin/keys/order") {
      reorder(state, body)
      return { status: 200, body: { ok: true } }
    }
    const tier = tiers.find(value => value === body.tier)
    if (!tier) throw new DataError("Unknown tier")
    if (path === "/admin/tier-labels") {
      const label = text(body.label, 40)
      if (!label || tiers.some(id => id !== tier && state.tierLabels[id] === label)) throw new DataError("Invalid tier label")
      state.tierLabels[tier] = label
      return { status: 200, body: { ok: true, tierLabels: state.tierLabels } }
    }
    if (path === "/admin/tiers") {
      const strength = strengths.find(value => value === body.strength)
      if (!strength) throw new DataError("Unknown strength")
      const cell = state.tiers[tier][strength]
      for (const source of platforms) {
        if (source in body) cell[source] = choice(body[source], cell[source].effort)
      }
      return { status: 200, body: { ok: true, tiers: state.tiers } }
    }
  }
  const match = /^\/admin\/keys\/([^/]+)$/.exec(path)
  const item = match && state.keys.find(entry => entry.id === decodeURIComponent(match[1]!))
  if (!item) throw new DataError("Unknown key", 404)
  if (method === "PATCH") return saveKey(state, body, item)
  if (method !== "DELETE") throw new DataError("Invalid method", 405)
  state.keys.splice(state.keys.indexOf(item), 1)
  return { status: 200, body: { ok: true } }
}
