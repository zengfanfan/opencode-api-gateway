import type { Pool } from "./pool"

/**
 * Reads `opencode.billing_source` from an OpenCode response. The field is what actually paid for
 * the request: `go` / `go-plus` name the subscription, `balance` / `free` / `byok` do not. It sits
 * beside the token usage, which is `usage` for OpenAI and Anthropic and `usageMetadata` for Gemini;
 * the Responses API wraps the same usage one level down.
 */
export function billingSourceOf(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  for (const key of ["usage", "usageMetadata"]) {
    const source = fromUsage(value[key])
    if (source) return source
  }
  const response = value.response
  if (isRecord(response)) return fromUsage(response.usage)
  return undefined
}

/** Records the source carried by an upstream body; bodies without the field are not parsed. */
export function recordBillingSourceText(pool: Pool, keyID: string, text: string): void {
  if (!text.includes('"billing_source"')) return
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return
  }
  const source = billingSourceOf(value)
  if (source) pool.setBillingSource(keyID, source)
}

export function recordBillingSource(pool: Pool, keyID: string, bytes: Uint8Array): void {
  recordBillingSourceText(pool, keyID, new TextDecoder().decode(bytes))
}

function fromUsage(usage: unknown): string | undefined {
  if (!isRecord(usage)) return undefined
  const opencode = usage.opencode
  if (!isRecord(opencode)) return undefined
  const source = opencode.billing_source
  return typeof source === "string" && source ? source : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
