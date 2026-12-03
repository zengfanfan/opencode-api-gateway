import type { Fetcher, PolledCatalogOptions } from "./catalog-core"
import { PolledCatalog } from "./catalog-core"
import { upstreamOrigin } from "./test-upstream"
import { readLimited } from "./upstream"

// The shared view types live with the shared lifecycle; re-exported so every caller keeps one
// import for the catalog it uses.
export { emptyCatalogView, type CatalogView } from "./catalog-core"

export const CATALOG_TIMEOUT_MS = 10_000
export const CATALOG_MAX_BYTES = 1024 * 1024
export const CATALOG_TTL_MS = 60 * 60 * 1000

export interface CommandcodeModel {
  id: string
  name: string
  contextLength: number
  endpoints: string[]
  created: number
}

export type CatalogOptions = PolledCatalogOptions

/** Stable local model id derived only from the upstream id, so the proxy can reverse it. */
export function commandcodeLocalID(upstreamID: string): string | undefined {
  if (!upstreamID || upstreamID.includes("#")) return undefined
  const id = `commandcode-${upstreamID.replace(/[^A-Za-z0-9._-]/g, "-")}`
  return id === "commandcode-" ? undefined : id
}

/**
 * CommandCode publishes its model list anonymously, so this catalog needs no key and can refresh
 * as soon as it starts.
 */
export class CommandcodeCatalog extends PolledCatalog<CommandcodeModel> {
  constructor(options: CatalogOptions = {}) {
    super(
      {
        ttlMs: CATALOG_TTL_MS,
        timeoutMs: CATALOG_TIMEOUT_MS,
        load: (signal) => fetchCatalog(options.fetcher ?? fetch, signal),
      },
      options,
    )
  }
}

export async function fetchCatalog(fetcher: Fetcher = fetch, signal?: AbortSignal): Promise<CommandcodeModel[]> {
  const url = `${upstreamOrigin("commandcode")}/provider/v1/models`
  const response = await fetcher(url, {
    method: "GET",
    headers: { accept: "application/json" },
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
  if (typeof value !== "object" || value === null) throw new Error("catalog response is not an object")
  const data = (value as { data?: unknown }).data
  if (!Array.isArray(data)) throw new Error("catalog response has no data array")
  const models: CommandcodeModel[] = []
  const ids = new Set<string>()
  for (const item of data) {
    if (typeof item !== "object" || item === null) continue
    const record = item as Record<string, unknown>
    if (typeof record.id !== "string" || !record.id || ids.has(record.id)) continue
    const contextLength = Number(record.context_length)
    if (!Number.isFinite(contextLength) || contextLength <= 0) continue
    const created = Number(record.created)
    const endpoints = Array.isArray(record.supported_endpoints)
      ? record.supported_endpoints.filter((endpoint): endpoint is string => typeof endpoint === "string")
      : []
    ids.add(record.id)
    models.push({
      id: record.id,
      name: typeof record.name === "string" && record.name ? record.name : record.id,
      contextLength: Math.floor(contextLength),
      endpoints,
      created: Number.isFinite(created) ? created : 0,
    })
  }
  return models
}
