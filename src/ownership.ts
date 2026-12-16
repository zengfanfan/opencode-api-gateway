import { Database } from "bun:sqlite"

// The existing write lock also serializes election. A dead owner can be replaced
// without ever holding a database transaction across a network call.
export class Ownership {
  private readonly token = crypto.randomUUID()
  private owned = false

  constructor(private path: string, private port: number) {}

  claim() {
    const db = new Database(this.path + ".lock.db", { readwrite: true })
    try {
      db.exec("PRAGMA busy_timeout=150")
      return db.transaction(() => {
        db.exec("CREATE TABLE IF NOT EXISTS polling(id INTEGER PRIMARY KEY, pid INTEGER, port INTEGER, token TEXT)")
        const current = db.query<{ pid: number; port: number; token: string }, []>(
          "SELECT pid,port,token FROM polling WHERE id=1"
        ).get()
        if (current?.token === this.token) return this.port
        if (current && alive(current.pid) && current.port !== this.port) return current.port
        // We already own the listening socket. A previous holder of this same
        // port can no longer serve it, even if its process has not exited yet.
        db.run("INSERT OR REPLACE INTO polling VALUES(1,?,?,?)", [process.pid, this.port, this.token])
        this.owned = true
        return this.port
      }).immediate()
    } finally {
      db.close()
    }
  }

  release() {
    if (!this.owned) return
    const db = new Database(this.path + ".lock.db", { readwrite: true })
    try {
      db.exec("PRAGMA busy_timeout=150")
      db.run("DELETE FROM polling WHERE id=1 AND token=?", [this.token])
      this.owned = false
    } finally {
      db.close()
    }
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH")
  }
}
