export const platforms = ["opencode", "commandcode"] as const
export const tiers = ["haiku", "sonnet", "opus"] as const
export const strengths = ["low", "medium", "high"] as const
export type Platform = typeof platforms[number]
export type Tier = typeof tiers[number]
export type Strength = typeof strengths[number]
export type Format = "chat" | "messages" | "responses" | "google"
export type Key = { id: string; key: string; upstream: Platform; label: string; workspaceID?: string; createdAt: number }
export type Choice = { id: string | null; effort: string | null }
export type Cell = Record<Platform, Choice>
export type State = {
  version: 4
  clientKey: string
  keys: Key[]
  tiers: Record<Tier, Record<Strength, Cell>>
  tierLabels: Record<Tier, string>
}
export type Model = { id: string; name: string; formats: Format[]; efforts: string[]; contextLength?: number }
export type Catalog = Record<Platform, Model[]>
export type Meter = { percent: number; limited: boolean; resetsAt: number }
export type Usage = Record<"rolling" | "weekly" | "monthly", Meter | null>
export type Reading = {
  usage: Usage | null
  updatedAt: number
  billingSource?: string
  usageNote?: string
  error?: string
  invalid?: boolean
}
export type Transport = (url: string, init: RequestInit) => Promise<Response>
export type Json = Record<string, unknown>
export function object(value: unknown): value is Json {
  return !!value && typeof value === "object" && !Array.isArray(value)
}
