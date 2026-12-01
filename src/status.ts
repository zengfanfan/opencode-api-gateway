import { emptyCatalogView, type CatalogView } from "./catalog"

export interface CatalogModel {
  id: string
  label: string
  /** Effort values this model accepts; empty means it takes no reasoning effort. */
  efforts: string[]
}

export interface ProviderStatus {
  sourceFound: boolean
  registered: boolean
  error: string | null
  skippedModels: string[]
  catalog: CatalogView
  /** Model ids the page offers per upstream, refreshed by the provider transform. */
  models: { opencode: CatalogModel[]; commandcode: CatalogModel[] }
}

export function emptyProviderStatus(): ProviderStatus {
  return {
    sourceFound: false,
    registered: false,
    error: null,
    skippedModels: [],
    catalog: emptyCatalogView(),
    models: { opencode: [], commandcode: [] },
  }
}

export interface GatewayInfo {
  port: number
  owner: boolean
  reused: boolean
  watchdog: boolean
}
