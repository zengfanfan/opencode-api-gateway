import { Database } from "bun:sqlite"
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { Json, State } from "../domain"
import { DataError, decode, edit, fresh } from "./state"

const limit = 1024 * 1024

function failure() {
  return new DataError("Gateway data unavailable. Check the file and lock.", 503)
}

function publish(path: string, data: State) {
  const bytes = JSON.stringify(data, null, 2) + "\n"
  if (Buffer.byteLength(bytes) > limit) throw new DataError("Gateway data too large", 413)
  const scratch = path + "." + crypto.randomUUID() + ".tmp"
  const fd = openSync(scratch, "wx", 0o600)
  try {
    try {
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(scratch, path)
  } finally {
    if (existsSync(scratch)) unlinkSync(scratch)
  }
}

export class Vault {
  constructor(private readonly path: string) {}

  private opened = false

  read(): State {
    // Validate the coordination database on startup, then use atomic file snapshots.
    if (this.opened && existsSync(this.path)) return this.load()
    const state = this.transaction(() => {
      const marker = this.path + ".initialized"
      const initialized = existsSync(marker)
      if (!existsSync(this.path)) {
        if (initialized) throw failure()
        publish(this.path, fresh())
      }
      const data = this.load()
      if (!initialized) writeFileSync(marker, "1\n", { flag: "wx", mode: 0o600 })
      if (!statSync(marker).isFile()) throw failure()
      return data
    })
    this.opened = true
    return state
  }

  change(method: string, path: string, body: Json): { status: number; body: unknown } {
    return this.transaction(() => {
      // Re-read after taking the lock so another process's edits are never lost.
      const data = this.load()
      const result = edit(data, method, path, body)
      publish(this.path, data)
      return result
    })
  }

  private load() {
    try {
      if (statSync(this.path).size > limit) throw failure()
      return decode(JSON.parse(readFileSync(this.path, "utf8")))
    } catch {
      throw failure()
    }
  }

  private transaction<T>(operation: () => T): T {
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      const lock = this.path + ".lock.db"
      if (existsSync(lock + "-wal") || existsSync(lock + "-shm") || (!existsSync(lock) && existsSync(lock + "-journal"))) {
        throw failure()
      }
      const db = new Database(lock, { create: true })
      try {
        db.exec("PRAGMA busy_timeout = 150")
        db.exec("CREATE TABLE IF NOT EXISTS mutex(id INTEGER PRIMARY KEY)")
        return db.transaction(operation).immediate()
      } finally {
        db.close()
      }
    } catch (error) {
      if (error instanceof DataError) throw error
      throw failure()
    }
  }
}
