/**
 * The OpenCode model catalog: which models exist and, the part that matters, which API each one
 * declares. A tier cell must send its request to the endpoint the model declares, and for OpenCode
 * there is no other source for that than the models endpoint itself (`api`).
 *
 * The list needs a key, unlike CommandCode's, so this catalog may start before one is available.
 */
import type { Clock } from "./clock"
import type { Fetcher, PolledCatalogOptions } from "./catalog-core"
import { PolledCatalog } from "./catalog-core"
import { isRecord } from "./protocols"
import { upstreamOrigin } from "./test-upstream"
import { readLimited } from "./upstream"

/** The API names an OpenCode model may declare. Anything else is treated as "not callable". */
export const OPENCODE_APIS = ["chat-completions", "messages", "generate-content", "interactions"] as const

export type OpencodeAPI = (typeof OPENCODE_APIS)[number]

export interface OpencodeModel {
  id: string
  name: string
  /** Declared API names, empty when the model declares none this gateway can use. */
  apis: string[]
  /** US dollars per million input tokens; undefined when the entry has no price. */
  inputPrice?: number
  /** US dollars per million output tokens; undefined when the entry has no price. */
  outputPrice?: number
  /** Upstream says the model trains on request data; workspace privacy refuses these by default. */
  training?: boolean
  context?: number
  type?: string
}

export type OpencodeFetcher = Fetcher

const CATALOG_TTL_MS = 10 * 60_000
const CATALOG_TIMEOUT_MS = 30_000
const CATALOG_MAX_BYTES = 8 * 1024 * 1024

export interface OpencodeCatalogOptions extends PolledCatalogOptions {
  fetcher?: OpencodeFetcher
  clock?: Clock
  /**
   * The key to list with, re-read every refresh so a rotation needs no restart. While it returns
   * nothing the catalog keeps its last answer and reports no error.
   */
  key: () => string | undefined
}

export class OpencodeCatalog extends PolledCatalog<OpencodeModel> {
  constructor(options: OpencodeCatalogOptions) {
    const fetcher = options.fetcher ?? fetch
    super(
      {
        ttlMs: CATALOG_TTL_MS,
        timeoutMs: CATALOG_TIMEOUT_MS,
        load: async (signal) => {
          const key = options.key()
          if (!key) return undefined
          return fetchGoCatalog(fetcher, key, signal)
        },
      },
      options,
    )
  }
}

export async function fetchGoCatalog(fetcher: OpencodeFetcher, key: string, signal?: AbortSignal): Promise<OpencodeModel[]> {
  const url = `${upstreamOrigin("opencode")}/inference/go/openai/v1/models`
  const response = await fetcher(url, {
    method: "GET",
    headers: { accept: "application/json", authorization: `Bearer ${key}` },
    redirect: "manual",
    signal,
  })
  if (response.status >= 300 && response.status < 400) throw new Error("catalog redirect is not allowed")
  if (!response.ok) throw new Error(`catalog request failed with status ${response.status}`)
  const bytes = await readLimited(response, CATALOG_MAX_BYTES)
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new Error("catalog response is not valid JSON")
  }
  if (!isRecord(value)) throw new Error("catalog response is not an object")
  const data = (value as { data?: unknown }).data
  if (!Array.isArray(data)) throw new Error("catalog response has no data array")
  const models: OpencodeModel[] = []
  const ids = new Set<string>()
  for (const item of data) {
    if (!isRecord(item)) continue
    if (typeof item.id !== "string" || !item.id || ids.has(item.id)) continue
    ids.add(item.id)
    const cost = isRecord(item.cost) ? item.cost : undefined
    const text = cost && isRecord(cost.text) ? cost.text : undefined
    const input = text && isRecord(text.input) ? Number(text.input.price) : Number.NaN
    const output = text && isRecord(text.output) ? Number(text.output.price) : Number.NaN
    const go = isRecord(item.go) ? item.go : undefined
    const limit = isRecord(item.limit) ? item.limit : undefined
    const context = limit ? Number(limit.context) : Number.NaN
    models.push({
      id: item.id,
      name: typeof item.name === "string" && item.name ? item.name : item.id,
      apis: readAPIs(item.api),
      ...(Number.isFinite(input) ? { inputPrice: input } : {}),
      ...(Number.isFinite(output) ? { outputPrice: output } : {}),
      ...(go?.training === true ? { training: true } : {}),
      ...(Number.isFinite(context) ? { context } : {}),
      ...(typeof item.type === "string" ? { type: item.type } : {}),
    })
  }
  return models
}

/**
 * `api` is an object keyed by API name, not an array. Only the keys matter; their values carry
 * the base URL, which the request builder already knows.
 */
function readAPIs(value: unknown): string[] {
  if (!isRecord(value)) return []
  return Object.keys(value)
}
