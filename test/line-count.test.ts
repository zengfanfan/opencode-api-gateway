import { describe, expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"

describe("source files", () => {
  test("no source file exceeds 600 lines", () => {
    const directory = join(import.meta.dir, "..", "src")
    const offenders: string[] = []
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts")) continue
      const path = join(directory, entry.name)
      const lines = readFileSync(path, "utf8").split("\n").length
      if (lines > 600) offenders.push(`${entry.name}: ${lines}`)
    }
    expect(offenders).toEqual([])
  })
})
