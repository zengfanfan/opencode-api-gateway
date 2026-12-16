import { maskKey } from "./data"
import type { Key, Reading, State, Meter, Platform } from "./domain"

type Health = {
  key: Key
  invalidUntil?: number
  failedAt?: number
  until?: number
  forbidden: Map<string, number>
}

function blocked(meter: Meter | null, now: number) {
  return meter && (meter.limited || meter.percent >= 100) && (!meter.resetsAt || meter.resetsAt > now)
}

export class Availability {
  private records = new Map<string, Health>()
  private sessions = new Map<string, { id: string; expires: number }>()

  constructor(private read: (key: Key) => Reading | undefined, private headroom: number) {}

  sync(state: State) {
    const active = new Map<string, Health>()
    for (const key of state.keys) {
      const prev = this.records.get(key.id)
      active.set(key.id, prev && prev.key.key === key.key && prev.key.workspaceID === key.workspaceID
        ? prev : { key, forbidden: new Map() })
    }
    this.records = active
  }

  private record(key: Key) {
    const current = this.records.get(key.id)
    return current?.key.key === key.key && current.key.workspaceID === key.workspaceID ? current : undefined
  }

  mark(key: Key, model: string, status: number, seconds = 60) {
    const record = this.record(key)
    if (!record) return
    if (status === 401 || status === 402) {
      record.invalidUntil = Date.now() + 300000
      record.failedAt = Date.now()
    }
    if (status === 403) record.forbidden.set(model, Date.now() + seconds * 1000)
    if (status === 429) record.until = Date.now() + seconds * 1000
  }

  bind(key: Key, session: string) {
    if (!session || !this.record(key)) return
    this.sessions.delete(session)
    this.sessions.set(session, { id: key.id, expires: Date.now() + 3600000 })
    if (this.sessions.size > 2048) this.sessions.delete(this.sessions.keys().next().value!)
  }

  status(key: Key) {
    const rec = this.record(key)
    const reading = this.read(key)
    const now = Date.now()
    if (!rec) return "invalid"
    const authoritative = key.upstream === "opencode" && reading && !reading.error
    if (authoritative && reading.updatedAt > (rec.failedAt ?? Infinity)) rec.invalidUntil = undefined
    if ((rec.invalidUntil ?? 0) > now || (key.upstream === "opencode" && reading?.invalid)) return "invalid"
    if (rec.until && rec.until > now) return "limited"
    if (key.upstream === "opencode" && Object.values(reading?.usage ?? {}).some(m => blocked(m, now))) return "limited"
    if (!reading?.usage) return "unknown"
    return "ok"
  }

  candidates(keys: Key[], platform: Platform, model: string, session: string) {
    const now = Date.now()
    const bound = this.sessions.get(session)
    const usable = keys.filter(key => {
      if (key.upstream !== platform || (this.record(key)?.forbidden.get(model) ?? 0) > now) return false
      return ["ok", "unknown"].includes(this.status(key))
    })
    const rank = (key: Key) => {
      if (bound && bound.expires > now && bound.id === key.id) return 0
      if (key.upstream === "commandcode") return 1
      const meters = Object.values(this.read(key)?.usage ?? {})
      return meters.some(m => m && m.percent >= 100 - this.headroom) ? 2 : 1
    }
    return usable.sort((a, b) => rank(a) - rank(b))
  }

  retry(keys: Key[]) {
    const now = Date.now()
    const times = keys.filter(key => this.status(key) === "limited").map(key => {
      const deadlines = Object.values(this.read(key)?.usage ?? {})
        .filter(m => key.upstream === "opencode" && blocked(m, now))
        .map(m => m?.resetsAt || now + 60000)
      return Math.max(this.record(key)?.until ?? 0, ...deadlines)
    })
    return times.length ? Math.max(1, Math.ceil((Math.min(...times) - now) / 1000)) : 0
  }

  snapshot(keys: Key[]) {
    const rows = keys.map((key, order) => {
      const data = this.read(key)
      return {
        id: key.id, upstream: key.upstream, workspaceID: key.workspaceID, label: key.label, order,
        masked: maskKey(key.key),
        status: this.status(key), usage: data?.usage ?? null, updatedAt: data?.updatedAt ?? 0,
        usageNote: data?.usageNote, billingSource: data?.billingSource, error: data?.error,
      }
    })
    const combined = Object.fromEntries((["rolling", "weekly", "monthly"] as const).map(name => {
      const meters = rows.flatMap(row => row.status !== "invalid" && row.usage?.[name] ? [row.usage[name]] : [])
      if (!meters.length) return [name, null]
      const sum = meters.reduce((n, m) => n + (m.limited ? 100 : Math.min(100, Math.max(0, m.percent))), 0)
      const percent = Math.round(sum * 10 / meters.length) / 10
      const dates = meters.map(m => m.resetsAt).filter(at => at > Date.now())
      return [name, { percent, remaining: Math.round((100 - percent) * 10) / 10, resetsAt: dates.length ? Math.min(...dates) : 0 }]
    }))
    return { keys: rows, combined, updatedAt: Math.max(0, ...rows.map(row => row.updatedAt)) }
  }
}
