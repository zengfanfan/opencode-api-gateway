import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

describe("package exports", () => {
  test("the package entry points at the plugin source", async () => {
    const file = join(import.meta.dir, "..", "package.json")
    const pkg = JSON.parse(readFileSync(file, "utf8"))
    expect(pkg.exports["."]).toBe("./src/index.ts")
    expect(pkg.peerDependencies["@opencode/plugin"]).toBeTruthy()
    const module = await import("../src/index")
    expect(module.default.id).toBe("opencode-api-gateway")
    expect(typeof module.default.setup).toBe("function")
  })
})
