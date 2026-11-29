import { afterEach, describe, expect, test } from "bun:test"
import { probeGateway } from "../src/probe"
import { Store } from "../src/store"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const directories: string[] = []

function store(): Store {
  const directory = mkdtempSync(join(tmpdir(), "gateway-port-"))
  directories.push(directory)
  const value = new Store({ dataFile: join(directory, "api-gateway.json") })
  value.open()
  return value
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("port conflict", () => {
  test("a port held by an unrelated service is refused, not shared", async () => {
    // Bun.serve binds a port another process already holds without raising EADDRINUSE on Windows,
    // so a second gateway silently shares it and answers only some connections. The probe is what
    // notices, and it must say no when the other listener is not a gateway on the same store.
    const value = store()
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ service: "something-else" }),
    })
    try {
      const result = await probeGateway(server.port!, value)
      expect(result.reuse).toBe(false)
    } finally {
      await server.stop(true)
      value.dispose()
    }
  })

  test("a second gateway on the same store is reused instead of duplicated", async () => {
    // Two processes on one port must not each answer half the traffic: the newcomer adopts the
    // running one when it is the same gateway with the same data file.
    const value = store()
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        Response.json({
          service: "opencode-api-gateway",
          clientKeyHash: value.clientKeyHash,
          dataFileHash: value.key,
        }),
    })
    try {
      const result = await probeGateway(server.port!, value)
      expect(result.reuse).toBe(true)
    } finally {
      await server.stop(true)
      value.dispose()
    }
  })
})
