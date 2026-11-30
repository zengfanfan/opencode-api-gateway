/**
 * Which tiers and which upstream models a user may pick.
 *
 * The rule is the same everywhere the answer is shown (the HTTP model list, the OpenCode model
 * selector, the configuration page's dropdowns), so it lives here once. Two places answering it
 * separately is exactly how they drift apart.
 */
import type { CcModel } from "./catalog"
import type { GoModel } from "./go-catalog"
import { STRENGTH_IDS, type TierID, type TierTable } from "./tiers"

export interface Declarations {
  go: readonly GoModel[]
  cc: readonly CcModel[]
  /** False while a catalog has never been fetched: nothing is filtered yet. */
  ready: boolean
}

/** The protocol a Command Code model declares, or undefined when it declares none we can speak. */
export function ccUsable(entry: CcModel): boolean {
  return entry.endpoints.includes("/messages") || entry.endpoints.includes("/chat/completions")
}

/** The API a Go model declares, or undefined when it declares none we can speak. */
export function goUsable(entry: GoModel): boolean {
  return entry.apis.includes("messages") || entry.apis.includes("chat-completions") || entry.apis.includes("generate-content")
}

/** Whether one upstream model can actually be called through this gateway. */
export function modelUsable(upstream: "go" | "cc", id: string, declarations: Declarations): boolean {
  const list = upstream === "go" ? declarations.go : declarations.cc
  const entry = list.find((model) => model.id === id)
  if (!entry) return false
  return upstream === "go" ? goUsable(entry as GoModel) : ccUsable(entry as CcModel)
}

/**
 * Whether a tier may be shown. A tier with nothing configured is hidden, and so is one whose
 * every mapped model lost its declared API type — but only once the declarations are known:
 * hiding everything during a cold start is worse than briefly showing a tier that cannot answer.
 */
export function tierUsable(tier: TierID, tiers: TierTable, declarations: Declarations): boolean {
  let configured = false
  let usable = false
  for (const strength of STRENGTH_IDS) {
    const cell = tiers[tier][strength]
    if (cell.go.id) {
      configured = true
      if (modelUsable("go", cell.go.id, declarations)) usable = true
    }
    if (cell.cc.id) {
      configured = true
      if (modelUsable("cc", cell.cc.id, declarations)) usable = true
    }
  }
  if (!configured) return false
  if (!declarations.ready) return true
  return usable
}

/** Every tier the user may pick, for a caller that renders its own list. */
export function usableTiers(tiers: TierTable, declarations: Declarations, order: readonly TierID[]): TierID[] {
  return order.filter((tier) => tierUsable(tier, tiers, declarations))
}
