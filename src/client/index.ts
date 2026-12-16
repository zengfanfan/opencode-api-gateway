import type { Context } from "@opencode/plugin/promise/plugin"
import type { ProviderEditor } from "@opencode/plugin/promise/provider"
import { object, platforms, strengths, tiers, type Catalog, type Platform, type State, type Tier } from "../domain"

export { html, css } from "./page"
export { js } from "./dashboard"

const providerID = "opencode-api-gateway"
const driver = "@opencode/ai/providers/openai-compatible"
const signals = { low: "low", medium: "high", high: "max" }
const order = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "thinking"]
type Access = () => { state: State; port: number; catalog: Catalog } | undefined
export type Efforts = Record<Platform, Record<string, string[]>>

function rank(value: string) {
  return order.includes(value) ? order.indexOf(value) : order.length
}

function effort(id: string, settings: unknown): string {
  if (!object(settings)) return id
  const value = settings.reasoningEffort ?? settings.effort
  if (typeof value === "string" && value) return value
  const thinking = settings.thinking ?? settings.enable_thinking
  if (typeof thinking === "boolean") return thinking ? "thinking" : "none"
  if (object(thinking)) {
    if (thinking.type === "disabled") return "none"
    if (thinking.type === "enabled" || thinking.type === "adaptive") return "thinking"
  }
  return id
}

function options(editor: ProviderEditor, id: string) {
  const values: Record<string, string[]> = Object.create(null)
  for (const [name, model] of editor.get(id)?.models ?? []) {
    const choices = model.variants?.map(variant => effort(variant.id, variant.settings)) ?? []
    values[name] = [...new Set(choices)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  }
  return values
}

export function mergeCatalog(catalog: Catalog, efforts?: Efforts): Catalog {
  function models(platform: Platform) {
    return catalog[platform].filter(model => model.formats.length).map(model => {
      const choices = efforts?.[platform]
      if (!choices || !Object.hasOwn(choices, model.id)) return model
      return { ...model, efforts: choices[model.id] }
    })
  }
  return { opencode: models("opencode"), commandcode: models("commandcode") }
}

function variants(state: State, catalog: Catalog, tier: Tier) {
  const cold = platforms.every(platform => !catalog[platform].length)
  return strengths.filter(strength => platforms.some(platform => {
    const id = state.tiers[tier][strength][platform].id
    return id && (cold || catalog[platform].some(model => model.id === id && model.formats.length))
  }))
}

export function visible(state: State, catalog: Catalog): Tier[] {
  return tiers.filter(tier => variants(state, catalog, tier).length)
}

function present(editor: ProviderEditor, access: Access) {
  const current = access()
  editor.remove(providerID)
  if (!current) return
  const { state, catalog, port } = current
  const baseURL = "http://127.0.0.1:" + port + "/v1"
  const models = visible(state, catalog).map(tier => ({
    id: tier, modelID: tier, providerID, name: state.tierLabels[tier], type: "chat",
    enabled: true, status: "active", package: driver,
    settings: { baseURL, provider: providerID, encoding: "none" },
    time: { released: Date.UTC(2026, 0, 1) },
    cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    limit: { context: 1_000_000, output: 65_536 },
    // Only the signal crosses the local boundary. The router chooses the actual effort.
    variants: variants(state, catalog, tier).map(id => ({
      id, name: id[0].toUpperCase() + id.slice(1), settings: { reasoningEffort: signals[id] },
    })),
  }))
  if (!models.length) return
  // OpenCode brands model and provider identifiers at the SDK boundary.
  editor.add({
    info: {
      id: providerID, name: "OpenCode API Gateway", activation: "enabled", package: driver,
      settings: { baseURL, apiKey: providerID, encoding: "none", headerTimeout: 690000, chunkTimeout: 900000 },
    },
    models,
  } as unknown as Parameters<ProviderEditor["add"]>[0])
}

function authorize(request: Request, access: Access) {
  const current = access()
  if (!current) return
  const url = new URL(request.url)
  if (url.origin !== "http://127.0.0.1:" + current.port) return
  if (!/^\/(?:v1\/(?:chat\/completions|responses|models)|anthropic\/v1\/(?:messages|models))$/.test(url.pathname)) return
  const headers = request.headers
  for (const name of ["authorization", "x-api-key", "x-goog-api-key"]) headers.delete(name)
  if (url.pathname.startsWith("/anthropic/")) headers.set("x-api-key", current.state.clientKey)
  else headers.set("authorization", "Bearer " + current.state.clientKey)
}

export async function register(ctx: Context, access: Access, onEfforts?: (efforts: Efforts) => void) {
  const hook = await ctx.session.hook("http.request", event => authorize(event.request, access), { providerID })
  try {
    const transform = await ctx.provider.transform(editor => {
      onEfforts?.({ opencode: options(editor, "opencode-go"), commandcode: options(editor, "commandcode") })
      present(editor, access)
    })
    return async () => {
      await Promise.all([hook.dispose(), transform.dispose()])
    }
  } catch (error) {
    await hook.dispose()
    throw error
  }
}
