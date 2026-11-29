import { describe, expect, test } from "bun:test"
import { classifyProviderFailure, isRetryable } from "../../../ai/src/provider-error"
import { OpenResponses } from "../../../ai/src/protocols/open-responses"
import { AIError } from "../../../ai/src/schema/index"
import { postCommitError } from "../src/protocols"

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

function checked(reason: AIError["reason"]) {
  const error = new AIError({ reason })
  expect(reason._tag).toBe("InvalidRequest")
  expect(isRetryable(error)).toBe(false)
}

describe("AI SDK classification of post-commit errors", () => {
  test("OpenAI Chat", () => {
    const value = payload(postCommitError("openai", "stream stopped"))
    checked(
      classifyProviderFailure({
        message: value.error.message,
        status: typeof value.error.code === "number" ? value.error.code : undefined,
        rawBody: JSON.stringify(value),
      }),
    )
  })

  test("Anthropic Messages", () => {
    const value = payload(postCommitError("anthropic", "stream stopped"))
    checked(classifyProviderFailure({ message: value.error.message, rawBody: JSON.stringify(value) }))
  })

  test("Google Gemini", () => {
    const value = payload(postCommitError("google", "stream stopped"))
    checked(
      classifyProviderFailure({
        message: value.error.message,
        status: typeof value.error.code === "number" ? value.error.code : undefined,
        rawBody: JSON.stringify(value),
      }),
    )
  })

  test("OpenAI Responses", () => {
    const value = payload(postCommitError("openai", "stream stopped", true))
    const error = OpenResponses.providerFailure(value as never, "stream error", JSON.stringify(value))
    checked(error.reason)
  })
})
