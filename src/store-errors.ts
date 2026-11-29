export type StoreErrorCode = "read" | "write" | "marker" | "too-large" | "aborted"

export class StoreError extends Error {
  readonly code: StoreErrorCode

  constructor(code: StoreErrorCode, message: string) {
    super(message)
    this.name = "StoreError"
    this.code = code
  }
}

export type KeyErrorCode = "duplicate" | "limit" | "not-found" | "invalid" | "order"

export class KeyError extends Error {
  readonly code: KeyErrorCode

  constructor(code: KeyErrorCode, message: string) {
    super(message)
    this.name = "KeyError"
    this.code = code
  }
}
