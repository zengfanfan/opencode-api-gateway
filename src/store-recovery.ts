import {
  StoreFileError,
  backupPath,
  emptyData,
  markerExists,
  moveFile,
  readDataFile,
  removeMarker,
  writeDataFile,
  writeMarker,
  type DataFile,
} from "./store-file"
import { StoreError } from "./store-errors"

export type RecoveryType = "created-first" | "created-default" | "backup-corrupt" | "backup-oversize"

export interface StoreRecovery {
  type: RecoveryType
  backupPath: string | null
  keysLost: boolean
}

export interface ReadOrCreateResult {
  data: DataFile
  recovery: StoreRecovery | null
}

export interface RecoveryHooks {
  /** Test seam: runs before a marker write; throwing simulates a marker write failure. */
  beforeMarkerWrite?: (path: string) => void
}

/** Runs inside the SQLite write transaction; must stay synchronous. */
export function readOrCreateData(
  dataFile: string,
  hooks: RecoveryHooks,
  signal?: AbortSignal,
): ReadOrCreateResult {
  const initialized = `${dataFile}.initialized`
  const initializing = `${dataFile}.initializing`
  const read = readDataFile(dataFile)
  if (read.kind === "ok") {
    assertNotAborted(signal)
    if (!markerExists(initialized)) writeInitialized(initialized, hooks)
    clearInitializing(initializing)
    return { data: read.data, recovery: null }
  }
  if (read.kind === "missing") {
    const lost = markerExists(initialized)
    ensureInitializing(initializing, hooks)
    assertNotAborted(signal)
    const data = emptyData()
    writeDataFile(dataFile, data)
    writeInitialized(initialized, hooks)
    clearInitializing(initializing)
    return {
      data,
      recovery: { type: lost ? "created-default" : "created-first", backupPath: null, keysLost: lost },
    }
  }
  const incomplete = !read.oversize && markerExists(initializing) && !markerExists(initialized)
  if (incomplete) {
    moveFile(dataFile, backupPath(dataFile, "incomplete"))
    assertNotAborted(signal)
    const data = emptyData()
    writeDataFile(dataFile, data)
    writeInitialized(initialized, hooks)
    clearInitializing(initializing)
    return { data, recovery: { type: "created-first", backupPath: null, keysLost: false } }
  }
  const kind = read.oversize ? "oversize" : "corrupt"
  const backup = backupPath(dataFile, kind)
  moveFile(dataFile, backup)
  assertNotAborted(signal)
  const data = emptyData()
  writeDataFile(dataFile, data)
  writeInitialized(initialized, hooks)
  clearInitializing(initializing)
  return {
    data,
    recovery: {
      type: kind === "oversize" ? "backup-oversize" : "backup-corrupt",
      backupPath: backup,
      keysLost: true,
    },
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof StoreFileError ? error.message : error instanceof Error ? error.message : String(error)
}

function ensureInitializing(path: string, hooks: RecoveryHooks): void {
  if (markerExists(path)) return
  writeMarkerChecked(path, hooks)
}

function writeInitialized(path: string, hooks: RecoveryHooks): void {
  writeMarkerChecked(path, hooks)
}

function writeMarkerChecked(path: string, hooks: RecoveryHooks): void {
  hooks.beforeMarkerWrite?.(path)
  try {
    writeMarker(path, "1")
  } catch (error) {
    throw new StoreError("marker", error instanceof Error ? error.message : String(error))
  }
}

function clearInitializing(path: string): void {
  try {
    removeMarker(path)
  } catch {
    // a stale .initializing is cleaned on the next successful read
  }
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new StoreError("aborted", "store reopen aborted")
}
