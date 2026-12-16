import { homedir } from "node:os"
import { resolve } from "node:path"
import type { Json } from "./domain"

const limits = {
  port: [19891, 1, 65535],
  pollSeconds: [60, 15, 3600],
  maxInflight: [3, 1, 5],
  hedgeDelayMs: [5000, 1000, 30000],
  attemptTimeoutMs: [30000, 5000, 300000],
  reasoningBudgetMs: [90000, 5000, 300000],
  globalDeadlineMs: [240000, 10000, 660000],
  postCommitIdleTimeoutMs: [870000, 0, 870000],
  maxPrecommitBytes: [1048576, 262144, 8388608],
  headroomPercent: [2, 0, 50],
} as const

export type Settings = Record<keyof typeof limits, number> & { dataFile: string; warnings: string[] }

export function settings(input: Json): Settings {
  const warnings: string[] = []
  const file = typeof input.dataFile === "string" && input.dataFile.trim()
    ? input.dataFile : "~/.config/opencode/data/opencode-api-gateway/api-gateway.json"
  const dataFile = resolve(file.replace(/^~(?=[\\/]|$)/, () => homedir()))
  const result = { dataFile, warnings } as Settings
  for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
    const [fallback, min, max] = limits[key]
    const value = input[key]
    if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) {
      result[key] = value
    } else {
      if (value !== undefined) warnings.push(key + " out of range, using " + fallback)
      result[key] = fallback
    }
  }
  result.reasoningBudgetMs = Math.max(result.attemptTimeoutMs, result.reasoningBudgetMs)
  // Reserve time for every wave of candidates in a full pool.
  const required = Math.ceil(20 / result.maxInflight) * result.reasoningBudgetMs
    + (result.maxInflight - 1) * result.hedgeDelayMs + 5000
  if (required > 660000) {
    warnings.push("Attempt windows exceed the deadline, using default timing")
    Object.assign(result, { maxInflight: 3, hedgeDelayMs: 5000, attemptTimeoutMs: 30000,
      reasoningBudgetMs: 90000, globalDeadlineMs: 645000 })
  } else {
    result.globalDeadlineMs = Math.max(required, result.globalDeadlineMs)
  }
  return result
}
