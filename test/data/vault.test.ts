import { afterEach, beforeEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Vault } from "../../src/data"
import { fresh } from "../../src/data/state"

let folder: string
let path: string
let vault: Vault
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "gateway-vault-"))
  path = join(folder, "store.json")
  vault = new Vault(path)
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

test("independent clients keep edits, key order, workspace and secrets across a restart", () => {
  const first = vault.read()
  const other = new Vault(path)
  vault.change("POST", "/admin/keys", { key: "first", workspaceID: "team" })
  other.change("POST", "/admin/keys", { key: "second", upstream: "commandcode", workspaceID: "ignored" })
  const [one, two] = vault.read().keys
  other.change("POST", "/admin/keys/order", { ids: [two!.id, one!.id] })
  const route = "/admin/keys/" + one!.id
  vault.change("PATCH", route, { label: "renamed", key: "" })
  expect(other.read().keys).toEqual([two!, { ...one!, label: "renamed" }])
  expect(two!.workspaceID).toBeUndefined()
  expect(one!.workspaceID).toBe("team")
  expect(() => vault.change("PATCH", route, { key: "second" })).toThrow("Duplicate")
  expect(() => vault.change("PATCH", route, { upstream: "commandcode" })).toThrow()
  expect(() => vault.change("POST", "/admin/keys/order", { ids: [one!.id, one!.id] })).toThrow()
  vault.change("PATCH", route, { key: "replacement", workspaceID: null })
  expect(other.read().keys[1]!.key).toBe("replacement")
  expect(other.read().keys[1]!.workspaceID).toBeUndefined()
  vault.change("DELETE", route, {})
  expect(new Vault(path).read().keys).toEqual([two!])
  expect(other.read().clientKey).toBe(first.clientKey)
})

test.each([1, 2, 3, 4])("version %i migrates only in memory", version => {
  const current = fresh()
  const cell = { go: "old-model", cc: null }
  const row = { low: cell, medium: cell, high: cell }
  const source = JSON.stringify({
    version, clientKey: current.clientKey,
    keys: [{ id: "key_1", label: "key", key: "test", createdAt: 123, upstream: version === 4 ? "commandcode" : "cc" }],
    tiers: version === 3 ? { breeze: row, gale: row, storm: row } : current.tiers,
    tierLabels: { haiku: "轻量" },
  })
  writeFileSync(path, source)
  const state = vault.read()
  expect(state.version).toBe(4)
  expect(state.keys[0]!.upstream).toBe(version === 1 ? "opencode" : "commandcode")
  expect(state.tierLabels.haiku).toBe("轻量")
  expect(state.tiers.opus.high.opencode.id).toBe(version === 3 ? "old-model" : "deepseek-v4.1-flash")
  expect(readFileSync(path, "utf8")).toBe(source)
})

test("tier mutations isolate one half of one cell and reject duplicate labels", () => {
  const before = vault.read()
  vault.change("POST", "/admin/tiers", { tier: "opus", strength: "medium", opencode: null })
  before.tiers.opus.medium.opencode = { id: null, effort: null }
  expect(vault.read()).toEqual(before)
  vault.change("POST", "/admin/tier-labels", { tier: "opus", label: "名字" })
  for (const label of ["名字", " ", "x".repeat(41)]) {
    expect(() => vault.change("POST", "/admin/tier-labels", { tier: "haiku", label })).toThrow()
  }
  expect(vault.read().tierLabels.opus).toBe("名字")
})

test("a busy writer blocks conflicting changes and corruption never resets the client key", () => {
  const original = vault.read()
  const db = new Database(path + ".lock.db")
  try {
    db.exec("BEGIN IMMEDIATE")
    expect(() => vault.change("POST", "/admin/keys", { key: "late" })).toThrow()
    db.exec("ROLLBACK")
  } finally {
    db.close()
  }
  expect(vault.read()).toEqual(original)
  writeFileSync(path, "{bad")
  expect(() => vault.read()).toThrow()
  expect(() => vault.change("POST", "/admin/keys", { key: "late" })).toThrow()
  expect(readFileSync(path, "utf8")).toBe("{bad")
  writeFileSync(path, JSON.stringify(original))
  expect(vault.read()).toEqual(original)
})

test("malformed data and legacy lock side files fail closed and become retryable after repair", () => {
  const original = vault.read()
  writeFileSync(path, JSON.stringify({ ...original, version: 5 }))
  expect(() => vault.read()).toThrow()
  writeFileSync(path, JSON.stringify(original))
  const side = path + ".lock.db-wal"
  writeFileSync(side, "stale")
  const reopen = new Vault(path)
  expect(() => reopen.read()).toThrow()
  expect(readFileSync(side, "utf8")).toBe("stale")
  rmSync(side)
  expect(reopen.read()).toEqual(original)
  rmSync(path)
  expect(() => reopen.read()).toThrow()
})

test("a platform-scoped reorder keeps the other platform in place and invalid edits are atomic", () => {
  vault.read()
  for (const key of ["one", "two", "three"]) {
    vault.change("POST", "/admin/keys", { key, upstream: key === "two" ? "commandcode" : "opencode" })
  }
  const [one, two, three] = vault.read().keys
  vault.change("POST", "/admin/keys/order", { upstream: "opencode", ids: [three!.id, one!.id] })
  expect(() => vault.change("PATCH", "/admin/keys/" + two!.id, { label: "", key: "bad" })).toThrow()
  expect(vault.read().keys).toEqual([three!, two!, one!])
})

test("admin responses match the persisted changes and expose only masked credentials", () => {
  const initial = vault.read()
  const secret = "test-private-value-end1"
  const added = vault.change("POST", "/admin/keys", { key: secret, label: "Primary" })
  const id = vault.read().keys[0]!.id
  expect(added).toEqual({
    status: 201,
    body: { key: { id, label: "Primary", masked: "test••••end1", upstream: "opencode", order: 0 } },
  })
  const edited = vault.change("PATCH", "/admin/keys/" + id, { key: "short", workspaceID: "team" })
  expect(edited).toEqual({
    status: 200,
    body: { key: { id, label: "Primary", masked: "••••", upstream: "opencode", workspaceID: "team" } },
  })
  const renamed = vault.change("POST", "/admin/tier-labels", { tier: "haiku", label: "Small" })
  expect(renamed).toEqual({ status: 200, body: { ok: true, tierLabels: vault.read().tierLabels } })
  const mapped = vault.change("POST", "/admin/tiers", { tier: "opus", strength: "low", commandcode: null })
  expect(mapped).toEqual({ status: 200, body: { ok: true, tiers: vault.read().tiers } })
  const ok = { status: 200, body: { ok: true } }
  expect(vault.change("POST", "/admin/keys/order", { ids: [id] })).toEqual(ok)
  expect(vault.change("DELETE", "/admin/keys/" + id, {})).toEqual(ok)
  const encoded = JSON.stringify([added, edited, renamed, mapped])
  for (const value of [secret, "short", initial.clientKey]) expect(encoded).not.toContain(value)
})
