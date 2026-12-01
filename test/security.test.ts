import { describe, expect, test } from "bun:test"
import {
  HttpError,
  assertLocalRequest,
  rawRequestPath,
  requireJson,
  safePath,
  securityHeaders,
} from "../src/security"
import { isProxyPath, protocolFor, routeFor } from "../src/routing"

const port = 19891

function request(path: string, init: RequestInit = {}): Request {
  return new Request(`http://127.0.0.1:${port}${path}`, init)
}

describe("local request validation", () => {
  test("accepts loopback host and same-origin requests", () => {
    expect(() =>
      assertLocalRequest(
        request("/health", { headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin" } }),
        port,
      ),
    ).not.toThrow()
    expect(() =>
      assertLocalRequest(request("/", { headers: { host: `localhost:${port}`, "sec-fetch-site": "none" } }), port),
    ).not.toThrow()
  })

  test("rejects a foreign host or origin", () => {
    expect(() => assertLocalRequest(request("/health", { headers: { host: "evil.example" } }), port)).toThrow(HttpError)
    expect(() =>
      assertLocalRequest(
        request("/health", { headers: { host: `127.0.0.1:${port}`, origin: "http://evil.example" } }),
        port,
      ),
    ).toThrow(HttpError)
  })

  test("allows only a top-level document navigation across sites", () => {
    expect(() =>
      assertLocalRequest(
        request("/", {
          headers: {
            host: `127.0.0.1:${port}`,
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        }),
        port,
      ),
    ).not.toThrow()
    expect(() =>
      assertLocalRequest(
        request("/admin/config", {
          headers: {
            host: `127.0.0.1:${port}`,
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        }),
        port,
      ),
    ).toThrow(HttpError)
    expect(() =>
      assertLocalRequest(
        request("/", {
          method: "POST",
          headers: {
            host: `127.0.0.1:${port}`,
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        }),
        port,
      ),
    ).toThrow(HttpError)
  })
})

describe("request body validation", () => {
  test("requires JSON and a non-empty body under the limit", async () => {
    await expect(requireJson(request("/admin/keys", { method: "POST", body: "x=1" }))).rejects.toThrow(HttpError)
    await expect(
      requireJson(request("/admin/keys", { method: "POST", headers: { "content-type": "application/json" }, body: "" })),
    ).rejects.toThrow(HttpError)
    await expect(
      requireJson(
        request("/admin/keys", {
          method: "POST",
          headers: { "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify({ ok: true }),
        }),
      ),
    ).resolves.toEqual({ ok: true })
  })

  test("enforces the size cap", async () => {
    const body = JSON.stringify({ value: "x".repeat(200) })
    await expect(
      requireJson(
        request("/admin/keys", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
        50,
      ),
    ).rejects.toThrow(HttpError)
  })
})

describe("paths", () => {
  test("rejects traversal and encoded separators", () => {
    for (const path of ["/../secret", "/%2e%2e/secret", "/a%2fb", "/a\\b", "/a\u0000b"]) {
      expect(() => safePath(path)).toThrow(HttpError)
    }
    expect(() => safePath("/%zz")).toThrow(HttpError)
    expect(safePath("/inference/go/openai/v1/chat/completions")).toBe("/inference/go/openai/v1/chat/completions")
  })

  test("extracts the raw path before URL normalization", () => {
    expect(rawRequestPath(`http://127.0.0.1:${port}/%2e%2e/x?y=1`)).toBe("/%2e%2e/x")
    expect(rawRequestPath(`http://127.0.0.1:${port}/health`)).toBe("/health")
  })

  test("maps short protocol paths onto the gateway prefix", () => {
    expect(routeFor("/v1/chat/completions", "?a=1")).toEqual({
      upstream: "opencode",
      protocol: "openai",
      path: "/inference/go/openai/v1/chat/completions",
      search: "?a=1",
    })
    expect(routeFor("/anthropic/v1/messages", "")).toEqual({
      upstream: "opencode",
      protocol: "anthropic",
      path: "/inference/go/anthropic/v1/messages",
      search: "",
    })
    // Gemini is no longer a public entry: the prefix is only reachable as an internal path.
    expect(routeFor("/google/v1beta/models", "")).toBeUndefined()
    expect(routeFor("/inference/go/v1/models", "")).toEqual({
      upstream: "opencode",
      protocol: "openai",
      path: "/inference/go/openai/v1/models",
      search: "",
    })
  })

  test("maps CommandCode paths without a wildcard", () => {
    expect(routeFor("/inference/commandcode/openai/v1/chat/completions", "?x=1")).toEqual({
      upstream: "commandcode",
      protocol: "openai",
      path: "/provider/v1/chat/completions",
      search: "?x=1",
    })
    expect(routeFor("/inference/commandcode/anthropic/v1/messages", "")).toEqual({
      upstream: "commandcode",
      protocol: "anthropic",
      path: "/provider/v1/messages",
      search: "",
    })
    expect(routeFor("/inference/commandcode/openai/v1/models", "")).toEqual({
      upstream: "commandcode",
      protocol: "openai",
      path: "/provider/v1/models",
      search: "",
    })
    expect(routeFor("/inference/commandcode/anthropic/v1/models", "")).toEqual({
      upstream: "commandcode",
      protocol: "anthropic",
      path: "/provider/v1/models",
      search: "",
    })
    for (const path of [
      "/inference/commandcode/openai/v1/anything",
      "/inference/commandcode/openai/v1/chat/completions/extra",
      "/inference/commandcode/anthropic/v1/chat/completions",
      "/inference/commandcode/openai/v1",
      "/inference/commandcode/google/v1beta/models",
    ]) {
      expect(routeFor(path, "")).toBeUndefined()
    }
  })

  test("detects only allowlisted proxy paths", () => {
    expect(isProxyPath("/v1/models")).toBe(true)
    expect(isProxyPath("/inference/go/google/v1beta/models")).toBe(true)
    expect(isProxyPath("/inference/commandcode/openai/v1/chat/completions")).toBe(true)
    expect(isProxyPath("/inference/commandcode/openai/v1/nope")).toBe(false)
    expect(isProxyPath("/inference/go/unknown/v1/models")).toBe(false)
    expect(isProxyPath("/admin/config")).toBe(false)
    expect(protocolFor("/admin/config")).toBe("unknown")
    expect(protocolFor("/inference/commandcode/anthropic/v1/messages")).toBe("anthropic")
  })
})

describe("headers", () => {
  test("sets the local page CSP and no-store", () => {
    const headers = securityHeaders("text/html; charset=utf-8", true)
    expect(headers.get("content-security-policy")).toContain("default-src 'self'")
    expect(headers.get("cache-control")).toBe("no-store")
    expect(headers.get("x-content-type-options")).toBe("nosniff")
  })
})
