import { object } from "../domain"
import type { Format, Json, Key, Meter, Model, Reading, Transport } from "../domain"

export class UpstreamError extends Error {
  constructor(readonly status: number) {
    super("Usage request failed (" + status + ")")
  }
}

function fields(value: unknown): Json {
  return object(value) ? value : {}
}

const go = "https://opencode.ai"
const command = "https://api.commandcode.ai"

export class Sources {
  constructor(private transport: Transport, private signal: AbortSignal) {}

  private async request(url: string, key?: Key, extra: Record<string, string> = {}, body?: Json) {
    this.signal.throwIfAborted()
    const headers: Record<string, string> = { accept: "application/json", ...extra }
    if (key) headers.authorization = "Bearer " + key.key
    if (body) headers["content-type"] = "application/json"
    const response = await this.transport(url, {
      headers, method: body ? "POST" : "GET", redirect: "manual",
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(body ? 20_000 : 10_000)]),
      body: body && JSON.stringify(body),
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw new UpstreamError(response.status)
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let size = 0
    let content = ""
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > 1_048_576) {
        await reader.cancel()
        throw new Error("Response too large")
      }
      content += decoder.decode(part.value, { stream: true })
    }
    const value: unknown = JSON.parse(content + decoder.decode())
    if (!object(value)) throw new Error("Invalid response")
    return value
  }

  async opencode(key: Key): Promise<Reading> {
    const url = go + "/zen/go/v1/usage"
    const data = await this.request(url, key).catch(error => {
      if (key.workspaceID && unauthorized(error)) return this.request(url, key, { "x-opencode-org-id": key.workspaceID })
      throw error
    })
    const usage = fields(data.usage)
    const read = (raw: unknown) => {
      const entry = fields(raw)
      if (entry.percent == null || !Number.isFinite(Number(entry.percent))) return null
      return meter(Number(entry.percent), entry.resetsAt, entry.status === "rate-limited")
    }
    const windows = { rolling: read(usage.rolling), weekly: read(usage.weekly), monthly: read(usage.monthly) }
    if (!Object.values(windows).some(Boolean)) throw new Error("Missing usage")
    return { usage: windows, updatedAt: Date.now() }
  }

  async commandcode(key: Key, accounts: Map<string, Promise<Reading>>) {
    // Organization lookup is optional. A denied profile route need not block personal billing.
    const user = await this.request(command + "/alpha/whoami?limits=1", key).catch(() => fields(null))
    const org = fields(user.org).id
    if (typeof org !== "string" || !org) return this.account(key, "")
    const result = accounts.get(org) ?? this.account(key, org)
    accounts.set(org, result)
    return result
  }

  private async account(key: Key, org: string): Promise<Reading> {
    const get = (path: string, params = new URLSearchParams()) => {
      if (org) params.set("orgId", org)
      return this.request(command + "/alpha/" + path + (params.size ? "?" + params : ""), key)
    }
    const [balance, subscription] = await Promise.all([
      get("billing/credits"),
      get("billing/subscriptions").then(value => fields(value.data)).catch(() => fields(null)),
    ])
    const credits = balance.credits
    if (!object(credits)) throw new Error("Missing credits")
    const remaining = number(credits.monthlyCredits) + number(credits.purchasedCredits) + number(credits.freeCredits)
    const windows = fields(balance.windowLimits ?? credits.windowLimits)
    const read = (value: unknown) => {
      const entry = fields(value)
      const cap = number(entry.cap)
      return cap > 0 ? meter(number(entry.used) * 100 / cap, entry.resetAt) : null
    }
    const start = timestamp(subscription.currentPeriodStart)
    let monthly: Meter | null = null
    if (start) {
      const params = new URLSearchParams({ since: new Date(start).toISOString() })
      const result = await get("usage/summary", params).catch(() => fields(null))
      const spent = fields(result.data ?? result).totalCost
      const total = Number(spent) + remaining
      if (spent != null && Number.isFinite(total) && total > 0) monthly = meter(Number(spent) * 100 / total, subscription.currentPeriodEnd)
    }
    const id = subscription.planId
    const name = typeof id === "string" && /^[a-z0-9_-]{1,80}$/i.test(id) && subscription.status && subscription.status !== "canceled"
      ? id.toLowerCase().replace(/^individual-/, "").replace(/-v\d+$/, "").split(/[-_]+/).map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ")
      : ""
    return {
      updatedAt: Date.now(),
      usage: { rolling: read(windows.fiveHour), weekly: read(windows.weekly), monthly },
      usageNote: (name ? name + " plan · " : "") + "$" + remaining.toFixed(2) + " credits left",
    }
  }

  async models(key?: Key) {
    const data = await this.request(key ? go + "/inference/go/openai/v1/models" : command + "/provider/v1/models", key)
    if (!Array.isArray(data.data)) throw new Error("Missing models")
    const models = new Map<string, Model>()
    const prices = new Map<string, number>()
    for (const raw of data.data) {
      const item = fields(raw)
      const id = item.id
      if (typeof id !== "string" || !id || models.has(id)) continue
      const contextLength = number(key ? fields(item.limit).context : item.context_length)
      if (!key && contextLength <= 0) continue
      const formats: Format[] = []
      const apis = key ? Object.keys(fields(item.api)) : item.supported_endpoints
      if (Array.isArray(apis)) {
        if (apis.includes(key ? "chat-completions" : "/chat/completions")) formats.push("chat")
        if (apis.includes(key ? "messages" : "/messages")) formats.push("messages")
        if (key && apis.includes("responses")) formats.push("responses")
        if (key && apis.includes("generate-content")) formats.push("google")
      }
      const efforts = Array.isArray(item.efforts) ? item.efforts.filter((value): value is string => typeof value === "string") : []
      models.set(id, { id, name: typeof item.name === "string" ? item.name : id, contextLength, formats, efforts })
      // A probe must be a paid chat model that does not require training consent.
      if (!key || contextLength < 8000 || fields(item.go).training === true || (item.type && item.type !== "chat")) continue
      if (item.api && !formats.includes("chat")) continue
      const cost = fields(fields(item.cost).text)
      const input = fields(cost.input).price
      const output = fields(cost.output).price
      if (input == null || output == null || Number(input) < 0 || Number(output) < 0) continue
      const price = Number(input) + Number(output) / 10
      if (Number.isFinite(price) && price > 0) prices.set(id, price)
    }
    const probes = [...prices].sort((a, b) => a[1] - b[1]).slice(0, 3).map(([id]) => id)
    return { models: [...models.values()], probes }
  }

  async probe(key: Key, model: string) {
    const result = await this.request(go + "/inference/go/openai/v1/chat/completions", key,
      { "x-opencode-session": "ses_probe_" + crypto.randomUUID() },
      { model, messages: [{ role: "user", content: "Say ok" }], max_tokens: 1 })
    const value = fields(fields(result.usage).opencode).billing_source
    return typeof value === "string" && value ? value : undefined
  }
}

export function unauthorized(error: unknown) {
  return error instanceof UpstreamError && (error.status === 401 || error.status === 403)
}

function number(value: unknown) {
  return Number.isFinite(Number(value)) ? Number(value) : 0
}

function timestamp(value: unknown) {
  const time = typeof value === "string" ? Date.parse(value) : number(value)
  return time > 0 && time <= 8.64e15 ? time : 0
}

function meter(value: number, reset: unknown, limited = value >= 100): Meter {
  return { percent: Math.min(100, Math.max(0, value)), limited, resetsAt: timestamp(reset) }
}
