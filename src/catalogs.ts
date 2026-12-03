import type { CommandcodeCatalog } from "./catalog"
import type { OpencodeCatalog } from "./opencode-catalog"

/**
 * The two model lists, owned together so nothing can start or stop only half of them.
 *
 * The fields are named after the slots they occupy in the plugin's global state, so a caller can
 * hand over that state directly: stopping has to clear the slot, not a temporary copy of it.
 */
export interface Catalogs {
  /** CommandCode publishes its list anonymously. */
  catalog?: CommandcodeCatalog
  /** OpenCode needs a key, so this one may start before it can ask. */
  opencodeCatalog?: OpencodeCatalog
}

export function stopCatalogs(catalogs: Catalogs): void {
  catalogs.catalog?.stop()
  catalogs.catalog = undefined
  catalogs.opencodeCatalog?.stop()
  catalogs.opencodeCatalog = undefined
}

/** Refreshes both lists; one that has not started yet is simply skipped. */
export function refreshCatalogs(catalogs: Catalogs): Promise<void> {
  return Promise.all([
    catalogs.catalog?.refresh() ?? Promise.resolve(),
    catalogs.opencodeCatalog?.refresh() ?? Promise.resolve(),
  ]).then(() => undefined)
}

/**
 * The OpenCode list is fetched with a key, so asking again once the store becomes active is what
 * turns its models on. A catalog that needs no key ignores this.
 */
export function refreshKeyedCatalog(catalogs: Catalogs): void {
  void catalogs.opencodeCatalog?.refresh()
}
