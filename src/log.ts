/**
 * Minimal diagnostic logging for the paths that otherwise fail silently.
 *
 * Every catch in this plugin used to swallow its reason, so a broken stream, a rejected key or a
 * failed store open left nothing behind to look at. These helpers print one scrubbed line, and are
 * the only place that writes to the console.
 */
import { redactError, redactText } from "./redact"

let enabled = true

/** Tests and the page can silence logging; failures elsewhere stay visible. */
export function setLogging(value: boolean): void {
  enabled = value
}

export function logFailure(scope: string, error: unknown, secrets: readonly string[] = []): void {
  if (!enabled) return
  console.error(`[opencode-api-gateway] ${scope}: ${redactError(error, secrets)}`)
}

export function logNote(scope: string, message: string, secrets: readonly string[] = []): void {
  if (!enabled) return
  console.error(`[opencode-api-gateway] ${scope}: ${redactText(message, secrets)}`)
}
