/**
 * Non-streaming response translation, kept beside the streaming one so `proxy.ts` stays a
 * transport layer and both directions of a cross-shape call live in the same place.
 */
import { encodeError } from "./proxy-io"
import { translateResponseBody, type ResponseShape } from "./translate-response"

/**
 * Rewrites a complete upstream body into the client's shape. A body that cannot be understood is
 * reported as a gateway failure rather than forwarded: handing an OpenAI reply to an Anthropic
 * client makes its SDK fail with an error that has nothing to do with the real cause.
 */
export function translateBody(shape: ResponseShape, bytes: Uint8Array): { bytes: Uint8Array; failed: boolean } {
  if (bytes.byteLength === 0) return { bytes, failed: false }
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return {
      bytes: encodeError("TranslationFailed", `The ${shape.upstream} upstream returned a non-JSON reply`),
      failed: true,
    }
  }
  const translated = translateResponseBody(shape, value)
  if (translated) return { bytes: new TextEncoder().encode(JSON.stringify(translated)), failed: false }
  return {
    bytes: encodeError(
      "TranslationFailed",
      `The ${shape.upstream} upstream returned a reply that cannot be expressed as ${shape.client}`,
    ),
    failed: true,
  }
}
