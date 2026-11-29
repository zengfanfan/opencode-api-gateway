import { describe, expect, test } from "bun:test"
import { postCommitError } from "../src/protocols"

/**
 * This suite checks that the real upstream AI SDK classifies our post-commit error payloads as
 * non-retryable, so it needs the SDK itself, which lives in the development monorepo. The
 * standalone copy under `~/.config/opencode/plugins` does not have it; there the shapes are still
 * checked below, and only the SDK classification is skipped.
 */
const sdk = await Promise.all([
  import("../../../ai/src/provider-error"),
  import("../../../ai/src/protocols/open-responses"),
  import("../../../ai/src/schema/index"),
]).then(
  ([failure, responses, schema]) => ({ failure, responses, schema }),
  () => undefined,
)

function payload(wire: string): Record<string, any> {
  for (const frame of wire.trim().split(/\n\n+/)) {
    const data = frame
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice(6))
      .join("\n")
    if (!data || data === "[DONE]") continue
    return JSON.parse(data)
  }
  throw new Error("no data frame in post-commit error")
}

function checked(reason: unknown) {
  const error = new sdk!.schema.AIError({ reason: reason as never })
  expect(sdk!.failure.isRetryable(error)).toBe(false)
}

describe("AI SDK classification of post-commit errors", () => {
  test("each protocol still emits a parseable error frame", () => {
    // Holds in both copies: the payload shape is ours, not the SDK's.
    for (const protocol of ["openai", "anthropic", "google"] as const) {
      const value = payload(postCommitError(protocol, "stream stopped"))
      expect(typeof value.error.message).toBe("string")
    }
  })

  test("OpenAI Chat", () => {
    if (!sdk) return
    const value = payload(postCommitError("openai", "stream stopped"))
    checked(
      sdk.failure.classifyProviderFailure({
        message: value.error.message,
        status: typeof value.error.code === "number" ? value.error.code : undefined,
        rawBody: JSON.stringify(value),
      }),
    )
  })

  test("Anthropic Messages", () => {
    if (!sdk) return
    const value = payload(postCommitError("anthropic", "stream stopped"))
    checked(sdk.failure.classifyProviderFailure({ message: value.error.message, rawBody: JSON.stringify(value) }))
  })

  test("Google Gemini", () => {
    if (!sdk) return
    const value = payload(postCommitError("google", "stream stopped"))
    checked(
      sdk.failure.classifyProviderFailure({
        message: value.error.message,
        status: typeof value.error.code === "number" ? value.error.code : undefined,
        rawBody: JSON.stringify(value),
      }),
    )
  })

  test("OpenAI Responses", () => {
    if (!sdk) return
    const value = payload(postCommitError("openai", "stream stopped", true))
    const error = sdk.responses.OpenResponses.providerFailure(value as never, "stream error", JSON.stringify(value))
    checked(error.reason)
  })
})
