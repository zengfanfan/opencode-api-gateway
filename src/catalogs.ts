import type { CommandcodeCatalog } from "./catalog"
import type { OpencodeCatalog } from "./opencode-catalog"

/** The two model lists, owned together so nothing can start or stop only half of them. */
export interface Catalogs {
  /** CommandCode publishes its list anonymously. */
  commandcode?: CommandcodeCatalog
  /** OpenCode needs a key, so this one may start before it can ask. */
  opencode?: OpencodeCatalog
}

export function stopCatalogs(catalogs: Catalogs): void {
  catalogs.commandcode?.stop()
  catalogs.commandcode = undefined
  catalogs.opencode?.stop()
  catalogs.opencode = undefined
}

/** Refreshes both lists; one that has not started yet is simply skipped. */
export function refreshCatalogs(catalogs: Catalogs): Promise<void> {
  return Promise.all([
    catalogs.commandcode?.refresh() ?? Promise.resolve(),
    catalogs.opencode?.refresh() ?? Promise.resolve(),
  ]).then(() => undefined)
}

/**
 * The OpenCode list is fetched with a key, so asking again once the store becomes active is what
 * turns its models on. A catalog that needs no key ignores this.
 */
export function refreshKeyedCatalog(catalogs: Catalogs): void {
  void catalogs.opencode?.refresh()
}
