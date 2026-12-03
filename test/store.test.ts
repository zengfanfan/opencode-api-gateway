import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Store, KeyError, type StoreOptions } from "../src/store"
import { MAX_DATA_BYTES, emptyData, readDataFile, writeDataFile } from "../src/store-file"
import type { Clock, TimerHandle } from "../src/clock"

class FakeClock implements Clock {
  time = 1_000
  private handlers = new Map<number, { callback: () => void; ms: number; due: number; repeat: boolean }>()
  private next = 1

  now(): number {
    return this.time
  }

  setInterval(callback: () => void, ms: number): TimerHandle {
    const id = this.next++
    this.handlers.set(id, { callback, ms, due: this.time + ms, repeat: true })
    return id as unknown as TimerHandle
  }

  clearInterval(handle: TimerHandle): void {
    this.handlers.delete(handle as unknown as number)
  }

  setTimeout(callback: () => void, ms: number): TimerHandle {
    const id = this.next++
    this.handlers.set(id, { callback, ms, due: this.time + ms, repeat: false })
    return id as unknown as TimerHandle
  }

  clearTimeout(handle: TimerHandle): void {
    this.handlers.delete(handle as unknown as number)
  }

  async sleep(): Promise<void> {}

  advance(ms: number): void {
    this.time += ms
    for (const [id, handler] of [...this.handlers]) {
      if (this.time < handler.due) continue
      if (handler.repeat) handler.due = this.time + handler.ms
      else this.handlers.delete(id)
      handler.callback()
    }
  }
}

const directories: string[] = []
const stores: Store[] = []

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "gateway-store-"))
  directories.push(directory)
  return directory
}

function track(store: Store): Store {
  stores.push(store)
  return store
}

function newStore(extra: Partial<StoreOptions> = {}): { store: Store; path: string; directory: string } {
  const directory = tempDirectory()
  const path = join(directory, "api-gateway.json")
  return { store: track(new Store({ dataFile: path, ...extra })), path, directory }
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("store open", () => {
  test("first open creates data, initialized marker, and a client key", () => {
    const { store, path } = newStore()
    expect(store.open()).toBe(true)
    expect(store.available).toBe(true)
    expect(store.clientKey).toMatch(/^sk-gateway-[0-9a-f]{32}$/)
    expect(store.statusView.recovery).toEqual({ type: "created-first", backupPath: null, keysLost: false })
    expect(existsSync(path)).toBe(true)
    expect(existsSync(`${path}.initialized`)).toBe(true)
    expect(existsSync(`${path}.initializing`)).toBe(false)
    expect(existsSync(`${path}.lock.db`)).toBe(true)
    expect(readDataFile(path).kind).toBe("ok")
  })

  test("reopen keeps the existing client key and keys", async () => {
    const { store, path } = newStore()
    expect(store.open()).toBe(true)
    const clientKey = store.clientKey
    store.addKey({ label: "OpenCode #1", key: "oc_sk_first" })
    await store.dispose()

    const reopened = track(new Store({ dataFile: path }))
    expect(reopened.open()).toBe(true)
    expect(reopened.clientKey).toBe(clientKey)
    expect(reopened.snapshot().keys.map((item) => item.label)).toEqual(["OpenCode #1"])
    expect(reopened.statusView.recovery).toBeNull()
  })

  test("missing data file with initialized marker reports lost keys", () => {
    const { store, path } = newStore()
    expect(store.open()).toBe(true)
    rmSync(path)
    const next = track(new Store({ dataFile: path }))
    expect(next.open()).toBe(true)
    expect(next.statusView.recovery).toEqual({ type: "created-default", backupPath: null, keysLost: true })
  })

  test("corrupt data is backed up and replaced", () => {
    const { store, path } = newStore()
    expect(store.open()).toBe(true)
    writeFileSync(path, "{not json")
    const next = track(new Store({ dataFile: path }))
    expect(next.open()).toBe(true)
    const recovery = next.statusView.recovery
    expect(recovery?.type).toBe("backup-corrupt")
    expect(recovery?.keysLost).toBe(true)
    expect(recovery?.backupPath).toBeTruthy()
    expect(existsSync(recovery!.backupPath!)).toBe(true)
    expect(readFileSync(recovery!.backupPath!, "utf8")).toBe("{not json")
  })

  test("oversize data is backed up as oversize", () => {
    const { store, path } = newStore()
    expect(store.open()).toBe(true)
    writeFileSync(path, Buffer.alloc(MAX_DATA_BYTES + 1, 0x20))
    const next = track(new Store({ dataFile: path }))
    expect(next.open()).toBe(true)
    expect(next.statusView.recovery?.type).toBe("backup-oversize")
    expect(next.statusView.recovery?.keysLost).toBe(true)
  })

  test("half-written first start is not reported as lost keys", () => {
    const directory = tempDirectory()
    const path = join(directory, "api-gateway.json")
    writeFileSync(`${path}.initializing`, "1")
    writeFileSync(path, '{"version":1,"clientKey":"sk-gateway-')
    const store = track(new Store({ dataFile: path }))
    expect(store.open()).toBe(true)
    expect(store.statusView.recovery).toEqual({ type: "created-first", backupPath: null, keysLost: false })
  })

  test("invalid non-empty data without initialization markers is backed up", () => {
    const directory = tempDirectory()
    const path = join(directory, "api-gateway.json")
    writeFileSync(path, '{"version":1,"clientKey":"sk-gateway-')
    const store = track(new Store({ dataFile: path }))
    expect(store.open()).toBe(true)
    expect(store.statusView.recovery?.type).toBe("backup-corrupt")
    expect(store.statusView.recovery?.keysLost).toBe(true)
  })

  test("marker write failure leaves the store retryable without a client key", () => {
    const directory = tempDirectory()
    const path = join(directory, "api-gateway.json")
    const store = track(
      new Store({
        dataFile: path,
        hooks: {
          beforeMarkerWrite: (marker) => {
            if (marker.endsWith(".initialized")) throw new Error("marker denied")
          },
        },
      }),
    )
    expect(store.open()).toBe(false)
    expect(store.statusView.available).toBe(false)
    expect(store.statusView.retryable).toBe(true)
    expect(store.statusView.persisted).toBe(false)
    expect(store.clientKey).toBeNull()
    expect(store.clientKeyHash).toBeNull()
  })

  test("busy lock is retryable and can reopen after release", async () => {
    const { store, path } = newStore({ lockTimeoutMs: 100, syncTimeoutMs: 100 })
    const blocker = new Database(`${path}.lock.db`, { create: true })
    blocker.exec("PRAGMA journal_mode=DELETE")
    blocker.exec("CREATE TABLE IF NOT EXISTS mutex(id INTEGER PRIMARY KEY)")
    blocker.exec("BEGIN IMMEDIATE")
    expect(store.open()).toBe(false)
    expect(store.statusView.lockDB.errorCode).toBe("busy")
    expect(store.statusView.retryable).toBe(true)
    expect(store.statusView.lockDB.manualDeleteRequired).toBe(false)
    blocker.exec("COMMIT")
    blocker.close()
    expect(await store.reopen(1_000)).toBe(true)
    expect(store.available).toBe(true)
    await store.dispose()
  })

  test("legacy side files fail closed without deleting the lock DB", async () => {
    const { store, path } = newStore()
    expect(store.open()).toBe(true)
    await store.dispose()
    const lock = `${path}.lock.db`
    rmSync(lock)
    writeFileSync(`${lock}-wal`, "stale")
    const next = track(new Store({ dataFile: path }))
    expect(next.open()).toBe(false)
    expect(next.statusView.lockDB.errorCode).toBe("legacy")
    expect(next.statusView.lockDB.manualDeleteRequired).toBe(true)
    expect(next.statusView.retryable).toBe(false)
    expect(existsSync(`${lock}-wal`)).toBe(true)
  })

  test("corrupt lock DB fails closed", async () => {
    const { store, path } = newStore()
    expect(store.open()).toBe(true)
    await store.dispose()
    rmSync(`${path}.lock.db`)
    writeFileSync(`${path}.lock.db`, "this is not sqlite")
    const next = track(new Store({ dataFile: path }))
    expect(next.open()).toBe(false)
    expect(next.statusView.lockDB.errorCode).toBe("corrupt")
    expect(next.statusView.lockDB.manualDeleteRequired).toBe(true)
  })
})

describe("store keys", () => {
  test("add, duplicate, remove, and reorder", () => {
    const { store } = newStore()
    expect(store.open()).toBe(true)
    const first = store.addKey({ label: "OpenCode #1", key: "oc_sk_one" })
    const second = store.addKey({ label: "OpenCode #2", key: "oc_sk_two" })
    expect(store.snapshot().keys.map((item) => item.id)).toEqual([first.id, second.id])
    expect(() => store.addKey({ label: "dup", key: "oc_sk_one" })).toThrow(KeyError)
    store.reorderKeys("opencode", [second.id, first.id])
    expect(store.snapshot().keys.map((item) => item.id)).toEqual([second.id, first.id])
    expect(() => store.reorderKeys("opencode", [second.id])).toThrow(KeyError)
    store.removeKey(first.id)
    expect(store.snapshot().keys.map((item) => item.id)).toEqual([second.id])
    expect(() => store.removeKey(first.id)).toThrow(KeyError)
  })

  test("edits a key's label and secret without moving the others", () => {
    const { store } = newStore()
    expect(store.open()).toBe(true)
    const first = store.addKey({ label: "OpenCode #1", key: "oc_sk_one" })
    const second = store.addKey({ label: "OpenCode #2", key: "oc_sk_two" })

    store.updateKey(first.id, { label: "renamed" })
    expect(store.keys[0]!.label).toBe("renamed")
    expect(store.keys[0]!.key).toBe("oc_sk_one")

    // A new secret replaces the old one; the other key is untouched.
    store.updateKey(first.id, { key: "oc_sk_three" })
    expect(store.keys[0]!.key).toBe("oc_sk_three")
    expect(store.keys[1]!.key).toBe("oc_sk_two")

    // An empty secret means "keep it": the page never shows the stored value.
    store.updateKey(first.id, { key: "   " })
    expect(store.keys[0]!.key).toBe("oc_sk_three")

    // A secret another key already has is a conflict, not a silent duplicate.
    expect(() => store.updateKey(first.id, { key: "oc_sk_two" })).toThrow(KeyError)
    expect(store.keys[0]!.key).toBe("oc_sk_three")
    expect(store.keys[1]!.id).toBe(second.id)

    expect(() => store.updateKey("key_missing", { label: "x" })).toThrow(KeyError)
  })

  test("edits a workspace, but only on the pool that has one", () => {
    const { store } = newStore()
    expect(store.open()).toBe(true)
    const opencode = store.addKey({ label: "OpenCode #1", key: "oc_sk_one" })
    const commandcode = store.addKey({ upstream: "commandcode", label: "CommandCode #1", key: "cmd_sk_one" })

    store.updateKey(opencode.id, { workspaceID: "ws_123" })
    expect(store.keys.find((item) => item.id === opencode.id)?.workspaceID).toBe("ws_123")
    store.updateKey(opencode.id, { workspaceID: null })
    expect(store.keys.find((item) => item.id === opencode.id)?.workspaceID).toBeUndefined()

    // The CommandCode pool has no workspace, so a value for it is ignored rather than stored.
    store.updateKey(commandcode.id, { workspaceID: "ws_456" })
    expect(store.keys.find((item) => item.id === commandcode.id)?.workspaceID).toBeUndefined()
  })

  test("reorders across upstreams, because the page shows one list", () => {
    // The Config list shows both pools together, so moving a key past one from the other pool has
    // to be expressible. Without this the arrows did nothing whenever each pool held one key.
    const { store } = newStore()
    expect(store.open()).toBe(true)
    const opencode = store.addKey({ label: "OpenCode #1", key: "oc_sk_one" })
    const commandcode = store.addKey({ upstream: "commandcode", label: "CommandCode #1", key: "cmd_sk_one" })
    expect(store.snapshot().keys.map((item) => item.id)).toEqual([opencode.id, commandcode.id])
    // No upstream argument: the whole list is permuted.
    store.reorderKeys(null, [commandcode.id, opencode.id])
    expect(store.snapshot().keys.map((item) => item.id)).toEqual([commandcode.id, opencode.id])
    // A partial list is still rejected, so a dropped row cannot silently delete keys.
    expect(() => store.reorderKeys(null, [commandcode.id])).toThrow(KeyError)
  })

  test("a per-upstream reorder leaves the other pool untouched", () => {
    const { store } = newStore()
    expect(store.open()).toBe(true)
    const opencodeA = store.addKey({ label: "OpenCode #1", key: "oc_sk_a" })
    const commandcode = store.addKey({ upstream: "commandcode", label: "CommandCode #1", key: "cmd_sk_one" })
    const opencodeB = store.addKey({ label: "OpenCode #2", key: "oc_sk_b" })
    store.reorderKeys("opencode", [opencodeB.id, opencodeA.id])
    // Only the OpenCode slots changed; the CommandCode key kept its place in the unified list.
    expect(store.snapshot().keys.map((item) => item.id)).toEqual([opencodeB.id, commandcode.id, opencodeA.id])
  })

  test("masks keys and never returns the raw value in snapshots", () => {
    const { store } = newStore()
    expect(store.open()).toBe(true)
    store.addKey({ label: "OpenCode #1", key: "oc_sk_12345678abcd" })
    const snapshot = store.snapshot()
    expect(snapshot.keys[0]!.masked).toBe("oc_s\u2022\u2022\u2022\u2022abcd")
    expect(JSON.stringify(snapshot)).not.toContain("oc_sk_12345678abcd")
  })
})

describe("store sync", () => {
  test("mtime/size change reloads the data file and fires onChanged", () => {
    const clock = new FakeClock()
    const { store, path } = newStore({ clock })
    expect(store.open()).toBe(true)
    store.addKey({ label: "OpenCode #1", key: "oc_sk_one" })
    let changed = 0
    store.startSync(
      () => changed++,
      () => undefined,
    )
    const data = emptyData()
    data.clientKey = store.clientKey!
    data.keys = [{ id: "key_other", label: "Changed", key: "oc_sk_two", upstream: "opencode", createdAt: clock.now() }]
    writeDataFile(path, data)
    clock.advance(5_000)
    expect(changed).toBe(1)
    expect(store.snapshot().keys[0]!.label).toBe("Changed")
    store.stop()
  })

  test("a page snapshot applies an external edit and still fires onChanged", () => {
    const clock = new FakeClock()
    const { store, path } = newStore({ clock })
    expect(store.open()).toBe(true)
    store.addKey({ label: "OpenCode #1", key: "oc_sk_one" })
    let changed = 0
    store.startSync(
      () => changed++,
      () => undefined,
    )
    const data = emptyData()
    data.clientKey = store.clientKey!
    data.keys = [{ id: "key_other", label: "Changed", key: "oc_sk_two", upstream: "opencode", createdAt: clock.now() }]
    writeDataFile(path, data)
    // The page's /usage poll reads a snapshot before the 5s timer. That must not swallow the event.
    expect(store.snapshot().keys[0]!.label).toBe("Changed")
    expect(changed).toBe(1)
    store.stop()
  })
})

describe("store multi-upstream", () => {
  const clientKey = `sk-gateway-${"a".repeat(32)}`

  function writeRaw(path: string, value: unknown): void {
    writeFileSync(path, JSON.stringify(value))
  }

  test("upgrades v1 in memory without rewriting the file", () => {
    const { store, path } = newStore()
    writeRaw(path, {
      version: 1,
      clientKey,
      keys: [{ id: "key_a", label: "OpenCode #1", key: "oc_sk_a", workspaceID: "wrk_1", createdAt: 5 }],
    })
    expect(store.open()).toBe(true)
    expect(store.keysFor("opencode")).toEqual([
      { id: "key_a", label: "OpenCode #1", key: "oc_sk_a", upstream: "opencode", workspaceID: "wrk_1", createdAt: 5 },
    ])
    expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(1)
    store.addKey({ label: "OpenCode #2", key: "oc_sk_b" })
    expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(4)
  })

  test("reads a v3 file whose platforms are still named go and cc", () => {
    // The rename must not lose a user's keys or their cell mappings: this is the exact file the
    // previous build wrote.
    const { store, path } = newStore()
    writeRaw(path, {
      version: 3,
      enabled: true,
      clientKey,
      keys: [
        { id: "key_a", label: "OpenCode #1", key: "oc_sk_a", upstream: "go", createdAt: 5 },
        { id: "key_b", label: "CommandCode #1", key: "cmd_sk_b", upstream: "cc", createdAt: 6 },
      ],
      tiers: {
        haiku: {
          low: { go: { id: "m1", effort: "low" }, cc: { id: "m2", effort: "low" } },
          medium: { go: { id: "m1", effort: "high" }, cc: { id: "m2", effort: "high" } },
          high: { go: { id: "m1", effort: "max" }, cc: { id: "m2", effort: "max" } },
        },
        sonnet: {
          low: { go: { id: "m3", effort: "low" }, cc: null },
          medium: { go: { id: "m3", effort: "high" }, cc: null },
          high: { go: { id: "m3", effort: "max" }, cc: null },
        },
        opus: {
          low: { go: { id: "m4", effort: "low" }, cc: { id: "m5", effort: "low" } },
          medium: { go: { id: "m4", effort: "high" }, cc: { id: "m5", effort: "high" } },
          high: { go: { id: "m4", effort: "max" }, cc: { id: "m5", effort: "max" } },
        },
      },
      tierLabels: { opus: "Deep" },
    })
    expect(store.open()).toBe(true)
    expect(store.keys.map((item) => item.upstream)).toEqual(["opencode", "commandcode"])
    expect(store.tiers.haiku.low).toEqual({
      opencode: { id: "m1", effort: "low" },
      commandcode: { id: "m2", effort: "low" },
    })
    expect(store.tiers.sonnet.high).toEqual({
      opencode: { id: "m3", effort: "max" },
      commandcode: { id: null, effort: null },
    })
    expect(store.tierLabels.opus).toBe("Deep")
    // Reading does not rewrite the file; the next write stores the new shape.
    expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(3)
    store.setTierLabel("opus", "Deep")
    expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(4)
  })

  test("keeps more than 20 v1 keys instead of calling the file corrupt", () => {
    const { store, path } = newStore()
    writeRaw(path, {
      version: 1,
      clientKey,
      keys: Array.from({ length: 21 }, (_, index) => ({
        id: `key_${index}`,
        label: `OpenCode #${index}`,
        key: `oc_sk_${index}`,
        createdAt: index,
      })),
    })
    expect(store.open()).toBe(true)
    expect(store.keysFor("opencode")).toHaveLength(21)
    expect(store.statusView.recovery).toBeNull()
  })

  test("fails closed when a v2 key has no upstream", () => {
    const { store, path } = newStore()
    writeRaw(path, {
      version: 2,
      clientKey,
      keys: [{ id: "key_a", label: "Unknown", key: "secret", createdAt: 1 }],
    })
    expect(store.open()).toBe(true)
    expect(store.statusView.recovery?.type).toBe("backup-corrupt")
    expect(store.keys).toEqual([])
  })

  test("drops workspaceID from commandcode records", () => {
    const { store, path } = newStore()
    writeRaw(path, {
      version: 2,
      clientKey,
      keys: [{ id: "key_a", label: "CommandCode #1", key: "cmd_a", upstream: "commandcode", workspaceID: "wrk", createdAt: 1 }],
    })
    expect(store.open()).toBe(true)
    expect(store.keysFor("commandcode")).toEqual([{ id: "key_a", label: "CommandCode #1", key: "cmd_a", upstream: "commandcode", createdAt: 1 }])
  })

  test("a v2 file migrates to the default tiers and stays on", () => {
    const { store, path } = newStore()
    writeRaw(path, {
      version: 2,
      clientKey,
      keys: [{ id: "key_a", label: "OpenCode #1", key: "oc_sk_a", upstream: "opencode", createdAt: 1 }],
    })
    expect(store.open()).toBe(true)
    expect(store.tiers.opus.low).toEqual({
      opencode: { id: "deepseek-v4.1-flash", effort: "low" },
      commandcode: { id: "deepseek/deepseek-v4.1-flash", effort: "low" },
    })
  })

  test("a v3 file with a malformed tier table fails closed", () => {
    const { store, path } = newStore()
    writeRaw(path, {
      version: 3,
      enabled: true,
      clientKey,
      keys: [{ id: "key_a", label: "OpenCode #1", key: "oc_sk_a", upstream: "opencode", createdAt: 1 }],
      tiers: { opus: { low: { opencode: "x", commandcode: null } } },
    })
    expect(store.open()).toBe(true)
    expect(store.statusView.recovery?.type).toBe("backup-corrupt")
    expect(store.keys).toEqual([])
  })

  test("enforces 20 keys per upstream and keeps the other pool untouched", () => {
    const { store } = newStore()
    expect(store.open()).toBe(true)
    for (let index = 0; index < 20; index++) store.addKey({ upstream: "commandcode", label: "", key: `cmd_${index}` })
    expect(() => store.addKey({ upstream: "commandcode", label: "", key: "cmd_extra" })).toThrow(KeyError)
    expect(store.addKey({ upstream: "opencode", label: "", key: "oc_sk_go" }).label).toBe("OpenCode #1")
    expect(store.keysFor("commandcode")).toHaveLength(20)
    expect(store.keysFor("opencode")).toHaveLength(1)
  })

  test("reorders one upstream in place and leaves the other positions alone", () => {
    const { store } = newStore()
    expect(store.open()).toBe(true)
    const go1 = store.addKey({ label: "go1", key: "oc_sk_1" })
    const cc1 = store.addKey({ upstream: "commandcode", label: "cc1", key: "cmd_1" })
    const go2 = store.addKey({ label: "go2", key: "oc_sk_2" })
    const cc2 = store.addKey({ upstream: "commandcode", label: "cc2", key: "cmd_2" })
    store.reorderKeys("opencode", [go2.id, go1.id])
    expect(store.keys.map((item) => item.label)).toEqual(["go2", "cc1", "go1", "cc2"])
    expect(store.snapshot().keys.map((item) => [item.label, item.order])).toEqual([
      ["go2", 0],
      ["cc1", 0],
      ["go1", 1],
      ["cc2", 1],
    ])
    expect(cc1.id).toBe(store.keysFor("commandcode")[0]!.id)
    expect(cc2.id).toBe(store.keysFor("commandcode")[1]!.id)
  })
})
