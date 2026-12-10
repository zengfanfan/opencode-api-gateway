import { describe, expect, test } from "bun:test"
import { pageHtml } from "../src/dashboard/page"
import { styleCss } from "../src/dashboard/style"
import { scriptJs } from "../src/dashboard/script"

describe("dashboard assets", () => {  test("the page loads local assets and has no inline handlers", () => {
    expect(pageHtml).toContain('<script src="/app.js"></script>')
    expect(pageHtml).toContain('<link rel="stylesheet" href="/app.css">')
    expect(pageHtml).not.toMatch(/on(click|submit|change)=/i)
    expect(pageHtml).not.toMatch(/https?:\/\//i)
  })

  test("every id used by the script exists in the page", () => {
    const ids = new Set([...pageHtml.matchAll(/id="([^"]+)"/g)].map((match) => match[1]!))
    const used = [...scriptJs.matchAll(/\$\("([^"]+)"\)/g)].map((match) => match[1]!)
    const missing = [...new Set(used)].filter((id) => !ids.has(id))
    expect(missing).toEqual([])
  })

  test("the script builds DOM with textContent and does not inject HTML", () => {
    expect(scriptJs).toContain("textContent")
    expect(scriptJs).not.toContain("innerHTML")
    expect(scriptJs).not.toContain("insertAdjacentHTML")
    expect(scriptJs).not.toContain("eval(")
  })

  test("a hidden pane stays hidden even though the pane id sets display", () => {
    // `#paneHome { display: grid }` outranks `.hidden`, so `.hidden` alone never hid a pane and
    // both tabs rendered at once. The rule must name the id to win.
    expect(styleCss).toMatch(/#pane(Home|Config)\.hidden\s*\{[^}]*display:\s*none/)
  })

  test("the stylesheet has no external resources", () => {
    expect(styleCss).not.toMatch(/url\(/i)
    expect(styleCss).not.toMatch(/@import/i)
    expect(styleCss).not.toMatch(/https?:\/\//i)
  })

  test("the tier selects list the real catalogs instead of only (off)", async () => {
    // The script used to keep its model list in a variable nothing ever assigned, so every select
    // showed just "(off)". Run the real script against a stub DOM and read the built options.
    const page = new StubDocument()
    await withStubDom(page, configFixture())
    // Per cell: OpenCode model, OpenCode effort, CommandCode model, CommandCode effort.
    const [opencodeSelect, opencodeEffort, commandcodeSelect, commandcodeEffort] = page.options
    expect(opencodeSelect).toEqual(["", "deepseek-v4.1-flash", "claude-haiku-5-5"])
    expect(commandcodeSelect).toEqual(["", "deepseek/deepseek-v4.1-flash"])
    // The effort select shows exactly what the mapped model accepts, and the stored value.
    expect(opencodeEffort).toEqual(["low", "high", "max"])
    expect(commandcodeEffort).toEqual(["low", "medium", "high"])
    expect(page.values).toEqual(["deepseek-v4.1-flash", "max", "deepseek/deepseek-v4.1-flash", "medium"])
  })

  test("a model with no efforts gets a single 'none' choice, not an invalid one", async () => {
    const page = new StubDocument()
    const fixture = configFixture()
    fixture.tiers.opus.low.opencode = { id: "claude-haiku-5-5", effort: null } as never
    await withStubDom(page, fixture)
    const [, opencodeEffort] = page.options
    // A model with no efforts still needs a visible, valid choice; it must never claim an effort.
    expect(opencodeEffort).toEqual([""])
    expect(page.selectTexts).toContain("none")
    expect(page.values[1]).toBe("")
  })

  test("a saved model the catalog no longer offers stays selected", async () => {    // Requirement A5.2. Dropping it selected "(off)", and the next save in that row wrote null,
    // silently erasing what the user had chosen.
    const page = new StubDocument()
    const fixture = configFixture()
    fixture.tiers.opus.low.opencode = { id: "removed-model", effort: "high" } as never
    await withStubDom(page, fixture)
    const [opencodeSelect] = page.options
    expect(opencodeSelect).toContain("removed-model")
    // And it is still the selected value, not the empty option.
    expect(page.values[0]).toBe("removed-model")
    expect(page.selectTexts).toContain("removed-model (not listed)")
  })

  test("a saved effort the model no longer lists stays selected", async () => {
    // Same rule one level down: the model is still offered, but its effort list changed.
    const page = new StubDocument()
    const fixture = configFixture()
    fixture.tiers.opus.low.opencode = { id: "deepseek-v4.1-flash", effort: "xhigh" } as never
    await withStubDom(page, fixture)
    const [, opencodeEffort] = page.options
    expect(opencodeEffort).toContain("xhigh")
    expect(page.values[1]).toBe("xhigh")
    expect(page.selectTexts).toContain("xhigh (not listed)")
  })

  test("a saved effort survives when its model has no effort list at all", async () => {
    // The model was filtered out of the dropdown, so the effort select gets no choices. The stored
    // effort still has to be kept: this is the combination that silently reset a row before.
    const page = new StubDocument()
    const fixture = configFixture()
    fixture.tiers.opus.low.opencode = { id: "removed-model", effort: "high" } as never
    await withStubDom(page, fixture)
    const [, opencodeEffort] = page.options
    expect(opencodeEffort).toContain("high")
    expect(page.values[1]).toBe("high")
  })

  test("the up arrow moves a key past one from the other endpoint", async () => {
    // The Config list shows both pools in one list, so with one key per pool the only possible
    // move is across them. Reordering inside a single pool made every arrow and drag a no-op.
    const page = new StubDocument()
    const keys = [
      { id: "g1", label: "OpenCode #1", masked: "oc_•••", upstream: "opencode", status: "ok", order: 0 },
      { id: "c1", label: "CommandCode #1", masked: "cmd_•••", upstream: "commandcode", status: "ok", order: 1 },
    ]
    await withStubDom(page, configFixture(), keys, async () => {
      const arrows = page.buttons().filter((button) => button.textContent === "↑")
      expect(arrows).toHaveLength(2)
      arrows[1]!.click()
      await Bun.sleep(50)
    })
    const posted = page.calls.filter((call) => call.url.endsWith("/admin/keys/order")).at(-1)
    expect(posted).toBeDefined()
    // No `upstream` field: the whole list is being reordered, not one pool inside it.
    expect(JSON.parse(posted!.body!)).toEqual({ ids: ["c1", "g1"] })
  })

  test("dragging a key onto one from the other endpoint reorders them", async () => {
    const page = new StubDocument()
    const keys = [
      { id: "g1", label: "OpenCode #1", masked: "oc_•••", upstream: "opencode", status: "ok", order: 0 },
      { id: "c1", label: "CommandCode #1", masked: "cmd_•••", upstream: "commandcode", status: "ok", order: 1 },
    ]
    await withStubDom(page, configFixture(), keys, async () => {
      const rows = page.node("keyList").children
      expect(rows).toHaveLength(2)
      // Drag the OpenCode row onto the CommandCode row: the two pools are one list on this page.
      const dataTransfer = { effectAllowed: "", dropEffect: "", setData: () => undefined }
      rows[0]!.dispatch("dragstart", { dataTransfer })
      rows[1]!.dispatch("drop", { preventDefault: () => undefined, dataTransfer })
      await Bun.sleep(50)
    })
    const posted = page.calls.filter((call) => call.url.endsWith("/admin/keys/order")).at(-1)
    expect(posted).toBeDefined()
    expect(JSON.parse(posted!.body!)).toEqual({ ids: ["c1", "g1"] })
  })

  test("the page is split into a Home tab and a Config tab", async () => {
    const page = new StubDocument()
    await withStubDom(page, configFixture())
    // Home is the initial tab and only one pane shows.
    expect(page.tabState()).toEqual({ home: true, config: false })
    // Home is read-only: it renders the quota and the key list without Edit/Delete controls.
    expect(pageHtml).toContain('id="quotaMeta"')
    expect(pageHtml).toContain('id="keysView"')
    // Config keeps the editable list, the model table and storage; the key list is a real list.
    expect(pageHtml).toContain('id="keyList"')
    expect(pageHtml).toContain("<ul id=\"keyList\"")
    expect(pageHtml).toContain('id="tiers"')
    expect(pageHtml).toContain('id="storeInfo"')
  })

  test("section order matches each tab", () => {
    const order = (html: string, ids: string[]) => ids.map((id) => html.indexOf(`id="${id}"`))
    const home = order(pageHtml, ["quotaMeta", "keysView", "baseURL"])
    expect(home).toEqual([...home].sort((a, b) => a - b))
    const config = order(pageHtml, ["keyList", "tiers", "storeInfo"])
    expect(config).toEqual([...config].sort((a, b) => a - b))
  })

  test("the add-key form is one row with a single button", () => {
    const form = pageHtml.slice(pageHtml.indexOf('id="addForm"'), pageHtml.indexOf("</form>"))
    // Only the submit button: the eye toggle lives inside the key field, and Refresh is gone.
    const buttons = [...form.matchAll(/<button[^>]*>/g)].map((m) => m[0])
    expect(buttons).toHaveLength(2)
    expect(buttons.filter((tag) => tag.includes('type="submit"'))).toHaveLength(1)
    expect(buttons.filter((tag) => tag.includes('id="showKey"'))).toHaveLength(1)
    // No multi-row field grid; the row uses a flex layout.
    expect(form).not.toContain('class="grid"')
    expect(form).toContain('class="addrow"')
    // The eye button sits in the same with-action wrapper as the key input.
    expect(form).toMatch(/<span class="with-action">[\s\S]*id="key"[\s\S]*id="showKey"[\s\S]*<\/span>/)
  })

  test("the eye toggle is icon-only and reports its state", () => {
    expect(pageHtml).toMatch(/id="showKey"[^>]*aria-pressed="false"/)
    expect(pageHtml).toMatch(/id="showKey"[^>]*aria-label="Show key"/)
    // Two icons: one shown, one hidden, swapped on click.
    expect(pageHtml).toContain('class="eye-on"')
    expect(pageHtml).toContain('class="eye-off hidden"')
    expect(scriptJs).toContain("aria-pressed")
    expect(scriptJs).toContain("eye-off")
  })

  test("selects share the input styling and keep one native arrow", () => {
    // A bare native select next to a styled input is what looked wrong before.
    expect(styleCss).toMatch(/(^|[^a-z])select\s*\{[^}]*border:\s*1px solid var\(--line\)/)
    expect(styleCss).toMatch(/(^|[^a-z])select\s*\{[^}]*border-radius:\s*8px/)
    // Two gradient halves can separate at fractional scaling and leave a vertical seam.
    expect(styleCss).not.toContain("linear-gradient")
    // Focus must match inputs, or the two controls feel like different widgets.
    expect(styleCss).toMatch(/select:focus,\s*input:focus/)
  })

  test("editing a key keeps every field and button on the one row", () => {
    expect(styleCss).toMatch(/\.keyrow\.editing \.keyrow-main\s*\{[^}]*display:\s*flex/)
    // The workspace field no longer wraps onto a second line.
    expect(styleCss).not.toContain(".keyedit-workspace { grid-column")
  })

  test("an unchanged poll leaves every key row in place", async () => {
    const page = new StubDocument()
    const keys = [
      { id: "k1", label: "OpenCode #1", masked: "oc_•••", upstream: "opencode", status: "ok", order: 0, usage: null },
    ]
    await withStubDom(page, configFixture(), keys, async () => {
      const list = page.node("keyList")
      const before = [...list.children]
      expect(before).toHaveLength(1)
      const rebuildsBefore = page.rebuilds
      // Two more polls with the same payload: the nodes survive and nothing is rebuilt at all.
      await page.pushUsage()
      await page.pushUsage()
      expect([...list.children]).toEqual(before)
      expect(list.children[0]).toBe(before[0])
      expect(page.rebuilds).toBe(rebuildsBefore)
    })
  })

  test("a changed key rebuilds only its own row", async () => {
    const page = new StubDocument()
    const keys = [
      { id: "k1", label: "One", masked: "a•••", upstream: "opencode", status: "ok", order: 0, usage: null },
      { id: "k2", label: "Two", masked: "b•••", upstream: "commandcode", status: "ok", order: 1, usage: null },
    ]
    await withStubDom(page, configFixture(), keys, async () => {
      const list = page.node("keyList")
      const first = list.children[0]
      const second = list.children[1]
      // Mutated in place: the stub's fetch closes over this very array.
      keys.splice(1, 1, { ...keys[1]!, status: "invalid" })
      await page.pushUsage()
      // The untouched row keeps its node; only the changed one is rebuilt.
      expect(list.children[0]).toBe(first)
      expect(list.children[1]).not.toBe(second)
    })
  })

  test("cancel puts the row back instead of leaving the editor open", async () => {
    const page = new StubDocument()
    const keys = [
      { id: "k1", label: "One", masked: "a•••", upstream: "opencode", status: "ok", order: 0, usage: null },
    ]
    await withStubDom(page, configFixture(), keys, async () => {
      const edit = page.buttons().find((button) => button.title === "Edit One")
      edit?.click()
      expect(page.node("keyList").children[0]!.classList.contains("editing")).toBe(true)
      const cancel = page.buttons().find((button) => button.textContent === "Cancel")
      cancel?.click()
      await Bun.sleep(100)
      const rows = page.node("keyList").children
      expect(rows).toHaveLength(1)
      expect(rows[0]!.classList.contains("editing")).toBe(false)
    })
  })

  test("usage arrives on the stream, and no timer fetches it", async () => {
    const page = new StubDocument()
    const keys = [
      { id: "k1", label: "One", masked: "a•••", upstream: "opencode", status: "ok", order: 0, usage: null },
    ]
    await withStubDom(page, configFixture(), keys, async () => {
      expect(page.events).not.toBeNull()
      const fetches = () => page.calls.filter((call) => call.url.endsWith("/usage")).length
      const before = fetches()
      // The only timer left drives the countdown; it must not ask the server for data.
      page.tick?.()
      await Bun.sleep(60)
      expect(fetches()).toBe(before)
      // A pushed payload renders without a request of its own.
      await page.pushUsage()
      expect(fetches()).toBe(before)
    })
  })

  test("CommandCode shows full windows only when a reset time is unavailable", async () => {
    const page = new StubDocument()
    const meter = { percent: 12, limited: false }
    const keys = [
      { id: "c1", label: "CommandCode", masked: "cmd_•••", upstream: "commandcode", status: "ok", usage: {
        rolling: { ...meter, resetsAt: 0 }, weekly: meter, monthly: { ...meter, resetsAt: 0 },
      } },
      { id: "c2", label: "CommandCode with a deadline", masked: "cmd_•••", upstream: "commandcode", status: "ok", usage: {
        rolling: { ...meter, resetsAt: Date.now() + 90_000 }, weekly: null, monthly: null,
      } },
      { id: "o1", label: "OpenCode", masked: "oc_•••", upstream: "opencode", status: "ok", usage: {
        rolling: { ...meter, resetsAt: 0 }, weekly: null, monthly: null,
      } },
    ]
    const resetTexts = (node: StubNode): string[] =>
      node.className === "muted key-reset" ? [node.textContent] : node.children.flatMap(resetTexts)
    await withStubDom(page, configFixture(), keys, async () => {
      page.tick?.()
      expect(page.node("keysView").children.map(resetTexts)).toEqual([
        ["resets in 5h", "resets in 7d", "resets in 30d"],
        ["resets in 2m"],
        [""],
      ])
    })
  })

  test("the edit row keeps its height, and delete is not styled as danger", () => {
    // Two text lines set the resting height; the editor must not shrink below it.
    expect(styleCss).toMatch(/\.keyrow-main\s*\{[^}]*min-height:\s*\d+px/)
    expect(styleCss).not.toContain("button.danger")
    expect(scriptJs).not.toContain('classList.add("danger")')
  })

  test("the reset countdown is plain text on the right, not bold", () => {
    expect(styleCss).toMatch(/\.bars strong\s*\{[^}]*font-weight:\s*400/)
    expect(pageHtml).toContain('id="rollingReset"')
    expect(pageHtml).toContain('id="weeklyReset"')
    expect(pageHtml).toContain('id="monthlyReset"')
    expect(styleCss).toMatch(/\.key-bars\s*\{[^}]*grid-template-columns:/)
    expect(styleCss).toContain(".key-reset")
  })

  test("the OpenCode plan rides the Home note line and stays out of Config", async () => {
    const page = new StubDocument()
    const keys = [
      { id: "k1", label: "Key one", masked: "oc_•••", upstream: "opencode", status: "ok", order: 0, usage: null, usageNote: null, billingSource: "go" },
      { id: "k2", label: "Key two", masked: "oc_•••", upstream: "opencode", status: "ok", order: 1, usage: null, usageNote: null, billingSource: "go-plus" },
    ]
    await withStubDom(page, configFixture(), keys, async () => {
      // Home carries one note line per key, the same line CommandCode's plan uses.
      const notes = (): string[] =>
        page.node("keysView").children.flatMap((card) => card.children.filter((child) => child.className === "muted").map((child) => child.textContent))
      expect(notes()).toEqual(["Go plan", "Go Plus plan"])
      // Config is a plain list: no plan text there at all.
      const text = (node: StubNode): string => [node.textContent, ...node.children.map(text)].join(" ")
      expect(text(page.node("keyList"))).not.toContain("Go plan")
      expect(text(page.node("keyList"))).not.toContain("Go Plus plan")
    })
  })

  test("the Home key list has no edit controls and the Config one does", async () => {
    const page = new StubDocument()
    const key = {
      id: "key_a",
      label: "OpenCode #1",
      masked: "oc_s\u2022\u2022\u2022\u20223456",
      upstream: "opencode",
      status: "ok",
      usage: { rolling: { percent: 12, resetsAt: 0, limited: false }, weekly: null, monthly: null },
      usageNote: null,
      error: null,
    }
    await withStubDom(page, configFixture(), [key], async () => {
      // Home shows each key with its quota but no Up/Down/Delete.
      expect(page.keysViewActions).toEqual([])
      // Config can reorder, edit, and delete; the actions are icon-only with a spoken label.
      expect(page.keysEditActions).toEqual(["Move up", "Move down", "Edit OpenCode #1", "Delete OpenCode #1"])
      // Home renders quota bars; the Config list is plain rows with none.
      expect(page.barCount("keysView")).toBeGreaterThan(0)
      expect(page.barCount("keyList")).toBe(0)
    })
  })
})

/** Runs the real dashboard script against a stub DOM and a fixed config, then restores globals. */
async function withStubDom(
  page: StubDocument,
  fixture: ReturnType<typeof configFixture>,
  keys: unknown[] = [],
  during?: () => Promise<void>,
): Promise<void> {
  const scope = globalThis as unknown as Record<string, unknown>
  const saved = {
    document: scope.document,
    fetch: scope.fetch,
    setInterval: scope.setInterval,
    location: scope.location,
    history: scope.history,
    EventSource: scope.EventSource,
  }
  scope.document = page
  scope.location = { pathname: "/", search: "", hash: "" }
  scope.history = { replaceState: () => undefined }
  scope.setInterval = (callback: () => void) => {
    page.tick = callback
    return 0
  }
  const usageBody = () => ({ updatedAt: 0, keys, combined: { rolling: null, weekly: null, monthly: null } })
  page.usageBody = usageBody
  scope.fetch = async (url: string, init?: { body?: unknown }) => {
    page.calls.push({ url, body: typeof init?.body === "string" ? init.body : undefined })
    const body = url.endsWith("/usage") ? usageBody() : fixture
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
  }
  scope.EventSource = stubEventSource(page)
  try {
    new Function(scriptJs)()
    await Bun.sleep(100)
    // Interaction happens while the stub document is still installed: the script's handlers are
    // async and touch `document` again after their fetch resolves.
    await during?.()
  } finally {
    scope.document = saved.document
    scope.fetch = saved.fetch
    scope.setInterval = saved.setInterval
    scope.location = saved.location
    scope.history = saved.history
    scope.EventSource = saved.EventSource
  }
}

/** Stands in for the browser's EventSource so a test can push one server payload. */
function stubEventSource(page: StubDocument) {
  return class {
    onopen: (() => void) | null = null
    onmessage: ((event: { data: string }) => void) | null = null
    constructor(public url: string) {
      page.events = this
    }
    close(): void {}
  }
}

function configFixture() {  return {
    version: "0.1.0",
    baseURLs: { openai: "http://127.0.0.1:1/v1", anthropic: "http://127.0.0.1:1/anthropic/v1", gemini: "http://127.0.0.1:1/google/v1beta" },
    clientKey: "sk-gateway-test",
    store: { available: true, persisted: true, writable: true, retryable: false, recovery: null, lockDB: { ok: true } },
    gateway: null,
    catalog: {
      opencode: [
        { id: "deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash 1017", efforts: ["low", "high", "max"] },
        { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", efforts: [] },
      ],
      commandcode: [
        { id: "deepseek/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash (latest)", efforts: ["low", "medium", "high"] },
      ],
    },
    tierMeta: {
      tiers: [{ id: "opus", name: "opus", label: "Opus" }],
      strengths: [{ id: "low", label: "Low", effort: "low" }],
    },
    tiers: {
      opus: {
        low: {
          opencode: { id: "deepseek-v4.1-flash", effort: "max" },
          commandcode: { id: "deepseek/deepseek-v4.1-flash", effort: "medium" },
        },
      },
    },
  }
}

/** Minimal DOM: enough for the dashboard script, and it records the options each select got. */
class StubDocument {
  readonly selects: StubNode[] = []
  /** Every fetch the script made, so a test can assert on what it asked the admin API for. */
  readonly calls: Array<{ url: string; body?: string }> = []
  /** How many containers were emptied and rebuilt; a poll that changes nothing must add none. */
  rebuilds = 0
  readonly #nodes = new Map<string, StubNode>()

  node(id: string): StubNode {
    const existing = this.#nodes.get(id)
    if (existing) return existing
    const created = new StubNode(this, id, "div")
    this.#nodes.set(id, created)
    return created
  }

  /** Every select's option values, in creation order (OpenCode model, OpenCode effort, CommandCode model, CommandCode effort). */
  get options(): string[][] {
    return this.selects.map((select) => select.optionValues)
  }

  /** Every option label any select shows, so a test can assert visible text. */
  get selectTexts(): string[] {
    return this.selects.flatMap((select) => select.optionTexts)
  }

  /** The selected value of every select, in creation order. */
  get values(): string[] {
    return this.selects.map((select) => select.value)
  }

  /** Action buttons rendered inside the read-only Home key list. */
  get keysViewActions(): string[] {
    return this.actionButtons("keysView")
  }

  /** Every button label in the Config key list's rows; icon buttons carry the label in `title`. */
  get keysEditActions(): string[] {
    const walk = (node: StubNode): string[] => [
      ...node.children.flatMap(walk),
      ...(node.tag === "button" ? [node.title || node.textContent] : []),
    ]
    return walk(this.node("keyList")).filter((label) => label !== "")
  }

  /** Which pane the script currently shows, read from the hidden class it toggles. */
  tabState(): { home: boolean; config: boolean } {
    return {
      home: !this.node("paneHome").hidden,
      config: !this.node("paneConfig").hidden,
    }
  }

  /** How many quota bars sit under one container id. */
  barCount(containerId: string): number {
    const walk = (node: StubNode): number =>
      node.children.reduce((total, child) => total + walk(child), 0) + (node.className.split(/\s+/).includes("bar") ? 1 : 0)
    return walk(this.node(containerId))
  }

  /** Every button label under one container id. */
  actionButtons(containerId: string): string[] {
    const walk = (node: StubNode): string[] => [
      ...node.children.flatMap(walk),
      ...(node.tag === "button" ? [node.textContent] : []),
    ]
    return walk(this.node(containerId))
  }

  getElementById(id: string): StubNode {
    return this.node(id)
  }

  /** Every button in the tree, in document order, so a test can press one. */
  buttons(): StubNode[] {
    const walk = (node: StubNode): StubNode[] => [...node.children.flatMap(walk), ...(node.tag === "button" ? [node] : [])]
    return [...this.#nodes.values()].flatMap(walk)
  }

  /** The poll callback the script registered, so a test can run one idle tick. */
  tick: (() => void) | undefined = undefined

  /** The script's live event stream; a test pushes one payload through it. */
  events: { onmessage?: ((event: { data: string }) => void) | null } | null = null

  /** The same body `/usage` would return, so a pushed event matches a real one. */
  usageBody: (() => unknown) | null = null

  /** Delivers one usage payload the way the server's stream does, then lets the page render it. */
  async pushUsage(): Promise<void> {
    const data = JSON.stringify(this.usageBody ? this.usageBody() : {})
    this.events?.onmessage?.({ data })
    await Bun.sleep(50)
  }

  createElement(tag: string): StubNode {
    const created = new StubNode(this, "", tag)
    if (tag === "select") this.selects.push(created)
    return created
  }

  createElementNS(_namespace: string, tag: string): StubNode {
    return new StubNode(this, "", tag)
  }

  addEventListener(): void {}
}

class StubNode {
  readonly children: StubNode[] = []
  readonly style: Record<string, string> = {}
  readonly dataset: Record<string, string> = {}
  readonly tag: string
  readonly #document: StubDocument
  readonly #id: string
  readonly #classes = new Set<string>()
  #text = ""
  #value = ""
  className = ""
  type = ""
  disabled = false
  title = ""
  /** The script assigns this directly, so the stub has to keep it to be clickable. */
  onclick: (() => void) | null = null
  #query: StubNode | undefined
  /** The container this node was appended to; `remove()` needs it to detach correctly. */
  #parent: StubNode | undefined
  /** Listeners the script attached, keyed by event type. */
  readonly listeners = new Map<string, (event: unknown) => void>()

  constructor(document: StubDocument, id: string, tag: string) {
    this.#document = document
    this.#id = id
    this.tag = tag
  }

  /** Mirrors the DOM class list closely enough for the script's show/hide toggle. */
  get classList() {
    return {
      toggle: (name: string, force?: boolean) => {
        const on = force === undefined ? !this.#classes.has(name) : force
        if (on) this.#classes.add(name)
        else this.#classes.delete(name)
      },
      add: (name: string) => this.#classes.add(name),
      remove: (name: string) => this.#classes.delete(name),
      contains: (name: string) => this.#classes.has(name),
    }
  }

  /** `hidden` is a class in this page, so expose it as the boolean the test asserts on. */
  get hidden(): boolean {
    return this.#classes.has("hidden")
  }

  /** What the user would see in this select: one value per option. */
  get optionValues(): string[] {
    return this.children.map((child) => child.value)
  }

  /** What the user would read in this select: one label per option. */
  get optionTexts(): string[] {
    return this.children.map((child) => child.textContent)
  }

  /** Mirrors `select.value = x`; also flips the matching option so labels stay truthful. */
  set value(next: string) {
    this.#value = next
  }

  get value(): string {
    return this.#value
  }

  /** Replacing textContent on a select clears its options, as it does in a real DOM. */
  set textContent(next: string) {
    this.#text = next
    if (next === "") {
      // A container that clears its children is rebuilding from scratch; tests count that.
      if (this.children.length > 0) this.#document.rebuilds++
      this.children.length = 0
    }
  }

  get textContent(): string {
    return this.#text
  }

  append(...nodes: StubNode[]): void {
    this.children.push(...nodes)
    for (const node of nodes) node.#parent = this
  }

  appendChild(node: StubNode): void {
    this.append(node)
  }

  /** Mirrors `container.insertBefore(node, ref)`: inserts at ref's position, or at the end. */
  insertBefore(node: StubNode, reference: StubNode): void {
    const at = this.children.indexOf(reference)
    this.children.splice(at < 0 ? this.children.length : at, 0, node)
    node.#parent = this
  }

  /** Mirrors `node.remove()`: detaches this node from its parent. */
  remove(): void {
    const parent = this.#parent
    if (!parent) return
    const at = parent.children.indexOf(this)
    if (at >= 0) parent.children.splice(at, 1)
    this.#parent = undefined
  }

  querySelector(): StubNode {
    this.#query ??= new StubNode(this.#document, "", "tbody")
    return this.#query
  }

  addEventListener(type?: string, handler?: (event: unknown) => void): void {
    if (type && handler) this.listeners.set(type, handler)
  }
  /** Fires a listener the script attached, so a test can drive drag-and-drop. */
  dispatch(type: string, event: unknown): void {
    this.listeners.get(type)?.(event)
  }
  focus(): void {}
  select(): void {}
  /** Presses the button the way a user would: runs whatever the script attached. */
  click(): void {
    this.onclick?.()
  }
  setAttribute(): void {}
  getAttribute(): null {
    return null
  }
  get childElementCount(): number {
    return this.children.length
  }
}
