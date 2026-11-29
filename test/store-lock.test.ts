import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Store } from "../src/store"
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

  async advance(ms: number): Promise<void> {
    this.time += ms
    for (const [id, handler] of [...this.handlers]) {
      if (this.time < handler.due) continue
      if (handler.repeat) handler.due = this.time + handler.ms
      else this.handlers.delete(id)
      handler.callback()
    }
    await Bun.sleep(5)
  }
}

const directories: string[] = []
const stores: Store[] = []

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "gateway-lock-"))
  directories.push(directory)
  return directory
}

function track(store: Store): Store {
  stores.push(store)
  return store
}

function dataFile(): string {
  return join(tempDirectory(), "api-gateway.json")
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe("store lock", () => {
  test("two stores on the same file do not lose keys", () => {
    const path = dataFile()
    const first = track(new Store({ dataFile: path }))
    const second = track(new Store({ dataFile: path }))
    expect(first.open()).toBe(true)
    expect(second.open()).toBe(true)
    first.addKey({ label: "first", key: "oc_sk_first" })
    second.addKey({ label: "second", key: "oc_sk_second" })
    first.addKey({ label: "third", key: "oc_sk_third" })
    expect(second.snapshot().keys.map((item) => item.label)).toEqual(["first", "second", "third"])
  })

  test("another process holding the lock makes open retryable", async () => {
    const directory = tempDirectory()
    const path = join(directory, "api-gateway.json")
    const child = join(directory, "child-lock.ts")
    writeFileSync(
      child,
      [
        'import { Database } from "bun:sqlite"',
        "const db = new Database(process.argv[2] + '.lock.db', { create: true })",
        'db.exec("PRAGMA journal_mode=DELETE")',
        'db.exec("CREATE TABLE IF NOT EXISTS mutex(id INTEGER PRIMARY KEY)")',
        'db.exec("BEGIN IMMEDIATE")',
        'console.log("held")',
        "await Bun.sleep(700)",
        'db.exec("COMMIT")',
        "db.close()",
      ].join("\n"),
    )
    const proc = Bun.spawn([process.execPath, child, path], { stdout: "pipe", stderr: "pipe" })
    const reader = proc.stdout.getReader()
    const first = await reader.read()
    reader.releaseLock()
    expect(new TextDecoder().decode(first.value)).toContain("held")
    const store = track(new Store({ dataFile: path, lockTimeoutMs: 100, syncTimeoutMs: 100 }))
    const opened = store.open()
    expect(await proc.exited).toBe(0)
    expect(opened).toBe(false)
    expect(store.statusView.lockDB.errorCode).toBe("busy")
    expect(store.statusView.retryable).toBe(true)
    expect(await store.reopen(1_000)).toBe(true)
    expect(store.available).toBe(true)
  }, 15_000)

  test("missing lock with only a journal fails closed", () => {
    const path = dataFile()
    writeFileSync(`${path}.lock.db-journal`, "stale")
    const store = track(new Store({ dataFile: path }))
    expect(store.open()).toBe(false)
    expect(store.statusView.lockDB.errorCode).toBe("legacy")
    expect(store.statusView.lockDB.manualDeleteRequired).toBe(true)
    expect(existsSync(`${path}.lock.db-journal`)).toBe(true)
  })

  test("auto reopen recovers after a transient failure", async () => {
    const clock = new FakeClock()
    let deny = true
    const store = track(
      new Store({
        dataFile: dataFile(),
        clock,
        syncIntervalMs: 5_000,
        syncTimeoutMs: 100,
        hooks: {
          beforeMarkerWrite: () => {
            if (deny) throw new Error("transient marker failure")
          },
        },
      }),
    )
    expect(store.open()).toBe(false)
    let recovered = 0
    store.startSync(
      () => undefined,
      () => recovered++,
    )
    deny = false
    await clock.advance(5_000)
    expect(store.available).toBe(true)
    expect(recovered).toBe(1)
  })

  test("abortReopen discards an in-flight reopen", async () => {
    const path = dataFile()
    const store = track(new Store({ dataFile: path, lockTimeoutMs: 50, syncTimeoutMs: 50 }))
    expect(store.open()).toBe(true)
    const pending = store.reopen(500)
    store.abortReopen()
    expect(await pending).toBe(false)
  })
})
