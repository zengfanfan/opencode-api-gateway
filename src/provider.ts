import type { Model } from "../../../schema/src/model"
import type { Provider } from "../../../schema/src/provider"
import type { ProviderEditor } from "@opencode/plugin/promise/provider"
import type { CommandcodeModel } from "./catalog"
import type { OpencodeModel } from "./opencode-catalog"
import { tierUsable, modelUsable } from "./visibility"
import type { Store } from "./store"
import { emptyProviderStatus, type ProviderStatus } from "./status"
import {
  DEFAULT_TIER_LABELS,
  STRENGTH_EFFORT,
  STRENGTH_IDS,
  STRENGTH_LABELS,
  TIER_IDS,
  compareEffort,
  tierLabel,
  tierModelFor,
  upstreamOrder,
  type StrengthID,
  type TierID,
  type TierTable,
} from "./tiers"

export const GATEWAY_ID = "opencode-api-gateway"
export const GATEWAY_NAME = "OpenCode API Gateway"

/**
 * OpenCode 注册这两个 provider 时用的 id。转换器从这两个 provider 读取模型，所以值必须和
 * OpenCode 的注册表一致：对不上就一个模型都读不到。
 */
export const OPENCODE_PROVIDER_ID = "opencode-go"
export const COMMANDCODE_PROVIDER_ID = "commandcode"

const ALLOWED_PREFIXES = [
  ["/inference/go/openai/v1", "/v1"],
  ["/inference/go/anthropic/v1", "/anthropic/v1"],
  ["/inference/go/google/v1beta", "/google/v1beta"],
] as const

export interface ProviderDeps {
  activePort(): number | undefined
  activeStoreKey(): string | undefined
  store(key: string | undefined): Store | undefined
  status(port: number | undefined): ProviderStatus
  setStatus(port: number | undefined, status: ProviderStatus): void
  catalog(): readonly CommandcodeModel[]
  /** The OpenCode model declarations. Absent means no filter is applied yet. */
  opencodeCatalog?(): readonly OpencodeModel[]
  /** What each tier is called; absent means the defaults. */
  tierLabels?(): Record<TierID, string>
  catalogStatus(): import("./catalog").CatalogView
}

type Mutable<T> = T extends string | number | boolean | bigint | symbol | null | undefined
  ? T
  : T extends readonly (infer U)[]
    ? Mutable<U>[]
    : T extends object
      ? { -readonly [K in keyof T]: Mutable<T[K]> }
      : T

export function mapBaseURL(source: string | undefined, port: number | undefined): string | undefined {
  if (!source || port === undefined) return undefined
  let url: URL
  try {
    url = new URL(source)
  } catch {
    return undefined
  }
  if (url.protocol !== "https:" || url.hostname !== "opencode.ai" || url.username || url.password) return undefined
  if (url.search || url.hash) return undefined
  const pathname = url.pathname.replace(/\/+$/, "")
  const match = ALLOWED_PREFIXES.find(([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`))
  if (!match) return undefined
  return `http://127.0.0.1:${port}${match[1]}${pathname.slice(match[0].length)}`
}

export function createProviderTransform(deps: ProviderDeps) {
  return (editor: ProviderEditor): void => {
    const source = editor.get(OPENCODE_PROVIDER_ID)
    const port = deps.activePort()
    const store = deps.store(deps.activeStoreKey())
    const status: ProviderStatus = emptyProviderStatus()
    status.sourceFound = Boolean(source)
    status.catalog = deps.catalogStatus()
    if (!store || !store.available) {
      status.error = "Gateway store unavailable"
      deps.setStatus(port, status)
      editor.remove(GATEWAY_ID)
      return
    }
    const tiers = store.tiers
    // OpenCode already knows every model and the efforts each accepts, for both providers. Reading
    // them from the editor keeps the page's choices exactly what OpenCode would actually send.
    // A model whose declaration says the gateway cannot call it is filtered out; while a catalog
    // is still cold nothing is filtered, so a slow start cannot empty the page.
    const opencodeDeclarations = deps.opencodeCatalog?.() ?? []
    const commandcodeDeclarations = deps.catalog()
    const declarations = {
      opencode: opencodeDeclarations,
      commandcode: commandcodeDeclarations,
      ready: opencodeDeclarations.length > 0 || commandcodeDeclarations.length > 0,
    }
    status.models = {
      opencode: modelsOf(source?.models, (id) => !declarations.ready || modelUsable("opencode", id, declarations)),
      commandcode: modelsOf(editor.get(COMMANDCODE_PROVIDER_ID)?.models, (id) => !declarations.ready || modelUsable("commandcode", id, declarations)),
    }
    if (port === undefined) {
      status.error = "No active gateway port"
      deps.setStatus(port, status)
      editor.remove(GATEWAY_ID)
      return
    }
    const skipped: string[] = []
    const providerBase = source ? mapBaseURL(stringSetting(source.provider.settings?.baseURL), port) : undefined
    const provider = providerInfo(source, port, providerBase)
    const models: Model.Info[] = []
    for (const tier of TIER_IDS) {
      const variants = tierVariants(tiers, tier)
      // The model selector and the HTTP list answer the same question, so they answer it the
      // same way: a tier is offered only when a mapped model declares an API we can speak.
      const labels = deps.tierLabels?.() ?? DEFAULT_TIER_LABELS
      if (!tierUsable(tier, tiers, declarations)) {
        skipped.push(`${tierLabel(tier, labels)} (not usable)`)
        continue
      }
      models.push({
        // The id is what a client sends back and never changes; the label is only display.
        id: tier as Model.ID,
        modelID: tier as Model.ID,
        providerID: GATEWAY_ID as unknown as Provider.ID,
        type: "chat",
        name: tierLabel(tier, labels),
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: providerBase ?? `http://127.0.0.1:${port}/v1`,
          encoding: "none",
          provider: GATEWAY_ID,
        },
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        variants,
        time: { released: Date.now() },
        cost: [{ input: 0 as Model.Cost["input"], output: 0 as Model.Cost["output"], cache: { read: 0 as Model.Cost["input"], write: 0 as Model.Cost["input"] } }],
        status: "active",
        enabled: true,
        limit: { context: 1_000_000, output: 65_536 },
      })
    }
    status.skippedModels = skipped
    if (models.length === 0) {
      status.error = "No tiers configured"
      deps.setStatus(port, status)
      editor.remove(GATEWAY_ID)
      return
    }
    editor.remove(GATEWAY_ID)
    editor.add({ info: provider, models })
    status.registered = true
    status.error = null
    deps.setStatus(port, status)
  }
}

/**
 * Each variant carries the default effort for its position. That value is only the signal that
 * tells the gateway which strength the user picked; each cell then sends its own stored effort, so
 * a model that has no `max` is never sent one.
 */
function tierVariants(tiers: TierTable, tier: TierID): Model.Variant[] {
  const variants: Model.Variant[] = []
  for (const strength of STRENGTH_IDS) {
    const slot = tiers[tier][strength]
    if (upstreamOrder(slot).length === 0) continue
    variants.push({
      id: strength as Model.VariantID,
      name: STRENGTH_LABELS[strength],
      settings: { reasoningEffort: STRENGTH_EFFORT[strength] },
    } as Model.Variant)
  }
  return variants
}

/** Chat models of one OpenCode provider, with the efforts each accepts. */
function modelsOf(
  models: ReadonlyMap<string, Model.Info> | undefined,
  usable: (id: string) => boolean,
): Array<{ id: string; label: string; efforts: string[] }> {
  if (!models) return []
  return [...models]
    .flatMap(([id, model]) =>
      model.type === undefined || model.type === "chat"
        ? [{ id, label: model.name || id, efforts: effortsOf(model.variants) }]
        : [],
    )
    // A model whose catalog entry declares no API the gateway can speak cannot be called, so it
    // must not be offered. The `usable` predicate decides that once the catalogs are known.
    .filter((model) => usable(model.id))
    // A registry map has no meaningful order, so sort by the label the page actually shows.
    // Comparing on the id as a tie-break keeps duplicates and same-named models stable.
    .sort((left, right) => left.label.localeCompare(right.label, undefined, { sensitivity: "base" }) || left.id.localeCompare(right.id))
}

/**
 * The setup names reasoning strength in more than one way, so reading only `reasoningEffort`
 * reported "no efforts" for every Anthropic-style model (Claude, MiniMax) and for any model that
 * switches thinking with a toggle. All known shapes are read here:
 *   - `reasoningEffort: "low"`                       OpenAI-style effort
 *   - `thinking: {type:"adaptive"}, effort: "low"`   Anthropic-style effort
 *   - `thinking: {type:"disabled"}`                  thinking off
 *   - `thinking: {type:"adaptive"}`                  thinking on, no named effort
 *   - `enable_thinking: true`                        chat-template toggle
 */
export function effortOfVariant(variant: Model.Variant): string | undefined {
  const settings = variant.settings as Record<string, unknown> | undefined
  if (!settings) return undefined
  const direct = settings.reasoningEffort ?? settings.effort
  if (typeof direct === "string" && direct) return direct
  const thinking = settings.thinking
  if (thinking === false) return "none"
  if (thinking === true) return "thinking"
  if (thinking && typeof thinking === "object") {
    const type = (thinking as Record<string, unknown>).type
    if (type === "disabled") return "none"
    if (type === "enabled" || type === "adaptive") return "thinking"
  }
  if (settings.enable_thinking === false) return "none"
  if (settings.enable_thinking === true) return "thinking"
  return undefined
}

/** The effort values a model accepts, weakest to strongest, falling back to the variant id. */
function effortsOf(variants: readonly Model.Variant[] | undefined): string[] {
  if (!variants) return []
  const values: string[] = []
  for (const variant of variants) {
    const effort = effortOfVariant(variant) ?? variant.id
    if (effort && !values.includes(effort)) values.push(effort)
  }
  return values.sort(compareEffort)
}

/** The default effort for a strength position, used only to build the variant signal. */
export function effortFor(strength: StrengthID): string {
  return STRENGTH_EFFORT[strength]
}

export function tierSlot(tiers: TierTable, tier: TierID, strength: StrengthID) {
  return tiers[tier][strength]
}

function providerInfo(
  source: { provider: Provider.Info } | undefined,
  port: number,
  providerBase: string | undefined,
): Provider.Info {
  const info = source
    ? (structuredClone(source.provider) as Mutable<Provider.Info>)
    : ({
        id: GATEWAY_ID as unknown as Provider.ID,
        name: GATEWAY_NAME,
        activation: "enabled",
        package: "@opencode/ai/providers/openai-compatible",
      } satisfies Provider.Info)
  info.id = GATEWAY_ID as unknown as Provider.ID
  info.name = GATEWAY_NAME
  info.activation = "enabled"
  info.canonical = undefined
  info.integrationID = undefined
  info.compatibility = undefined
  info.headers = undefined
  info.body = undefined
  info.settings = {
    apiKey: GATEWAY_ID,
    baseURL: providerBase ?? `http://127.0.0.1:${port}/v1`,
    headerTimeout: 690_000,
    chunkTimeout: 900_000,
    encoding: "none",
  }
  return info
}

function stringSetting(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export { tierModelFor }
