import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, realpathSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

export type LockErrorCode = "busy" | "permission" | "io" | "disk" | "corrupt" | "legacy"

export class LockError extends Error {
  readonly code: LockErrorCode
  readonly manualDeleteRequired: boolean

  constructor(code: LockErrorCode, message: string, manualDeleteRequired = false) {
    super(message)
    this.name = "LockError"
    this.code = code
    this.manualDeleteRequired = manualDeleteRequired
  }
}

export interface LockPaths {
  dataFile: string
  lockFile: string
  journal: string
  wal: string
  shm: string
}

export function lockPaths(dataFile: string): LockPaths {
  const absolute = resolve(dataFile)
  const directory = dirname(absolute)
  mkdirSync(directory, { recursive: true })
  const normalized = existsSync(absolute)
    ? realpathSync.native(absolute)
    : join(realpathSync.native(directory), basename(absolute))
  const lockFile = `${normalized}.lock.db`
  return {
    dataFile: normalized,
    lockFile,
    journal: `${lockFile}-journal`,
    wal: `${lockFile}-wal`,
    shm: `${lockFile}-shm`,
  }
}

export function isSqliteError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const code = (error as { code?: unknown }).code
  if (typeof code === "string" && code.startsWith("SQLITE_")) return true
  const message = error instanceof Error ? error.message : String(error)
  const lower = message.toLowerCase()
  return (
    lower.includes("sqlite") ||
    lower.includes("database is locked") ||
    lower.includes("database disk image") ||
    lower.includes("file is not a database") ||
    lower.includes("malformed")
  )
}

export function classifyLockError(error: unknown): LockError {
  const message = error instanceof Error ? error.message : String(error)
  const lower = message.toLowerCase()
  if (lower.includes("database is locked") || lower.includes("sqlite_busy")) {
    return new LockError("busy", "lock database is busy")
  }
  if (lower.includes("not a database") || lower.includes("malformed") || lower.includes("sqlite_notadb")) {
    return new LockError("corrupt", "lock database is corrupt", true)
  }
  if (lower.includes("disk is full") || lower.includes("sqlite_full") || lower.includes("enospc")) {
    return new LockError("disk", "disk is full")
  }
  if (lower.includes("unable to open database") || lower.includes("sqlite_cantopen")) {
    if (lower.includes("access") || lower.includes("permission") || lower.includes("eacces") || lower.includes("eperm")) {
      return new LockError("permission", "lock database permission denied")
    }
    return new LockError("io", "cannot open lock database")
  }
  if (lower.includes("permission") || lower.includes("eacces") || lower.includes("eperm")) {
    return new LockError("permission", "permission denied")
  }
  return new LockError("io", message)
}

export class LockDb {
  readonly paths: LockPaths
  private db: Database | null = null
  private error: LockError | null = null

  constructor(dataFile: string) {
    this.paths = lockPaths(dataFile)
  }

  get opened(): boolean {
    return this.db !== null
  }

  get lastError(): LockError | null {
    return this.error
  }

  open(timeoutMs = 2_000): void {
    if (this.db) return
    if (existsSync(this.paths.wal) || existsSync(this.paths.shm)) {
      this.error = new LockError("legacy", "lock database has -wal/-shm side files", true)
      throw this.error
    }
    if (!existsSync(this.paths.lockFile) && existsSync(this.paths.journal)) {
      this.error = new LockError("legacy", "lock database is missing but -journal exists", true)
      throw this.error
    }
    let db: Database
    try {
      db = new Database(this.paths.lockFile, { create: true })
    } catch (error) {
      this.error = classifyLockError(error)
      throw this.error
    }
    try {
      db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(timeoutMs))}`)
      db.exec("PRAGMA journal_mode=DELETE")
      db.exec("CREATE TABLE IF NOT EXISTS mutex(id INTEGER PRIMARY KEY)")
    } catch (error) {
      try {
        db.close()
      } catch {
        // ignore close failure while reporting the original error
      }
      this.error = classifyLockError(error)
      throw this.error
    }
    this.db = db
    this.error = null
  }

  transaction<T>(timeoutMs: number, body: () => T): T {
    if (!this.db) throw this.error ?? new LockError("io", "lock database is not open")
    try {
      this.db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(timeoutMs))}`)
      this.db.exec("BEGIN IMMEDIATE")
    } catch (error) {
      const mapped = classifyLockError(error)
      if (mapped.code === "corrupt") this.fail(mapped)
      throw mapped
    }
    try {
      const result = body()
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      try {
        this.db.exec("ROLLBACK")
      } catch {
        // the connection may already have rolled back; keep the original error
      }
      if (error instanceof LockError) throw error
      if (!isSqliteError(error)) throw error
      const mapped = classifyLockError(error)
      if (mapped.code === "corrupt") this.fail(mapped)
      throw mapped
    }
  }

  rollback(): void {
    if (!this.db) return
    try {
      this.db.exec("ROLLBACK")
    } catch {
      // nothing to roll back
    }
  }

  close(): void {
    if (!this.db) return
    try {
      this.db.close()
    } finally {
      this.db = null
    }
  }

  private fail(error: LockError): void {
    this.error = error
    try {
      this.db?.close()
    } catch {
      // ignore
    }
    this.db = null
  }
}
