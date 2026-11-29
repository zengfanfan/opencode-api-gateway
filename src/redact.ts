export function maskKey(key: string): string {
  if (key.length > 12) return `${key.slice(0, 4)}\u2022\u2022\u2022\u2022${key.slice(-4)}`
  return "\u2022\u2022\u2022\u2022"
}

const FALLBACK_PATTERNS = [
  /oc_sk_[A-Za-z0-9_-]+/g,
  /Bearer\s+[A-Za-z0-9._-]+/g,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
]

export function redactText(input: string, secrets: readonly string[]): string {
  let output = input
  for (const secret of secrets) {
    if (!secret) continue
    output = output.split(secret).join("[redacted]")
  }
  for (const pattern of FALLBACK_PATTERNS) output = output.replace(pattern, "[redacted]")
  return output
}

export function redactError(error: unknown, secrets: readonly string[]): string {
  const message = error instanceof Error ? error.message : String(error)
  return redactText(message, secrets)
}

export function redactBytes(input: Uint8Array, secrets: readonly string[]): Uint8Array {
  const text = new TextDecoder().decode(input)
  try {
    return new TextEncoder().encode(JSON.stringify(redactValue(JSON.parse(text), secrets)))
  } catch {
    return new TextEncoder().encode(redactText(text, secrets))
  }
}

function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactText(value, secrets)
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets))
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValue(item, secrets)]))
  }
  return value
}
