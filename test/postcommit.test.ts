import { describe, expect, test } from "bun:test"
import { postCommitError } from "../src/protocols"

describe("post-commit error shapes", () => {
  test("OpenAI chat ends with [DONE]", () => {
    const value = postCommitError("openai", "broken")
    expect(value).toContain('"type":"invalid_request_error"')
    expect(value).toContain('"code":400')
    expect(value.trim().endsWith("data: [DONE]")).toBe(true)
  })

  test("Anthropic sends error then message_stop", () => {
    const value = postCommitError("anthropic", "broken")
    expect(value).toContain("event: error")
    expect(value).toContain("invalid_request_error")
    expect(value).toContain("event: message_stop")
  })

  test("Google and unknown protocols use a code 400 envelope", () => {
    for (const protocol of ["google", "unknown"] as const) {
      const value = postCommitError(protocol, "broken")
      expect(value).toContain('"error"')
      expect(value).toContain('"code":400')
    }
  })

  test("Responses closes with an error event carrying status 400", () => {
    const value = postCommitError("openai", "broken", true)
    expect(value.startsWith("event: error\ndata: ")).toBe(true)
    expect(value).toContain('"type":"error"')
    expect(value).toContain('"status":400')
    expect(value).toContain('"code":"invalid_request_error"')
    expect(value).not.toContain("response.completed")
    expect(value).not.toContain("data: [DONE]")
  })
})
