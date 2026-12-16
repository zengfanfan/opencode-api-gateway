// The browser receives one static same-origin script. User values only enter DOM properties.
export const js = String.raw`(() => {
  "use strict"
  const byId = id => document.getElementById(id)
  const platform = { opencode: "OpenCode", commandcode: "CommandCode" }
  const periods = { rolling: "5h", weekly: "7d", monthly: "30d" }
  const plans = new Map(Object.entries({
    go: "Go plan", "go-plus": "Go Plus plan", free: "Free plan",
    balance: "Pay-as-you-go", byok: "BYOK key", none: "No Go subscription"
  }))
  const signatures = new WeakMap()
  let keys = []
  let currentConfig
  let usageRevision = 0
  let configRevision = 0

  function text(element, value) {
    if (element.textContent !== value) element.textContent = value
  }

  function node(tag, value = "", className = "") {
    const element = document.createElement(tag)
    element.className = className
    text(element, value)
    return element
  }

  function input(label, value = "", type = "text") {
    const field = node("input")
    field.type = type
    field.value = value
    field.placeholder = label
    field.setAttribute("aria-label", label)
    if (type === "password") field.autocomplete = "new-password"
    return field
  }

  function notify(message, failed = false) {
    byId("message").className = failed ? "error" : ""
    text(byId("message"), message)
  }

  function report(error) {
    notify(error.message, true)
  }

  function action(caption, title, run) {
    const button = node("button", caption)
    button.type = "button"
    button.title = title
    button.setAttribute("aria-label", title)
    button.onclick = async () => {
      button.disabled = true
      try { await run(button) } catch (error) { report(error) }
      finally { button.disabled = false }
    }
    return button
  }

  async function api(path, body, method = "POST") {
    const options = body === undefined ? {} : {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(body)
    }
    const response = await fetch(path, options)
    const result = await response.json()
    if (!response.ok) throw new Error(result.error?.message || "Request failed (" + response.status + ")")
    return result
  }

  // Keep each editor alive independently while other rows and snapshots change.
  function reconcile(container, entries, render) {
    const previous = new Map(Array.from(container.children, child => [child.dataset.id, child]))
    entries.forEach((item, index) => {
      const old = previous.get(item.id)
      previous.delete(item.id)
      const signature = JSON.stringify(item)
      const reuse = old && (old.dataset.dirty || signatures.get(old) === signature)
      const child = reuse ? old : render(item)
      if (!reuse) {
        child.dataset.id = item.id
        signatures.set(child, signature)
        if (old) old.replaceWith(child)
      }
      if (container.children[index] !== child) container.insertBefore(child, container.children[index] || null)
    })
    previous.forEach(child => child.remove())
  }

  function tick() {
    for (const label of document.querySelectorAll("[data-at]")) {
      const minutes = Math.max(1, Math.ceil((Number(label.dataset.at) - Date.now()) / 60000))
      const time = minutes >= 1440 ? Math.floor(minutes / 1440) + "d"
        : minutes >= 60 ? Math.floor(minutes / 60) + "h " + minutes % 60 + "m" : minutes + "m"
      text(label, "resets in " + time)
    }
  }

  function meters(parent, usage, fallback) {
    for (const [name, period] of Object.entries(periods)) {
      const meter = usage?.[name]
      if (!meter) continue
      const row = node("div", "", "meter")
      const bar = node("progress")
      bar.max = 100
      bar.value = meter.percent
      bar.setAttribute("aria-label", name)
      if (bar.value >= 90) bar.className = "near"
      const reset = node("span", "", "reset")
      if (meter.resetsAt > 0) reset.dataset.at = String(meter.resetsAt)
      else if (fallback) text(reset, "resets in " + period)
      row.append(node("span", period), bar, node("strong", Number(meter.percent.toFixed(1)) + "%"), reset)
      parent.append(row)
    }
  }

  function card(item) {
    const section = node("section")
    const heading = node("div", "", "row")
    heading.append(node("strong", item.label, "grow"), node("small", item.masked),
      node("span", platform[item.upstream], "pill"), node("small", item.status))
    section.append(heading)
    const note = item.usageNote || plans.get(item.billingSource) || item.billingSource
    if (note) section.append(node("p", note))
    if (!item.usage) section.append(node("p", "No usage data yet."))
    meters(section, item.usage, item.upstream === "commandcode")
    if (item.error) section.append(node("p", item.error))
    return section
  }

  function renderUsage(snapshot) {
    keys = snapshot.keys
    const count = keys.filter(item => !["invalid", "unavailable", "limited"].includes(item.status)).length
    text(byId("quota"), count + " of " + keys.length + " keys usable. Each period averages keys with data. Keys on the same account share quota.")
    text(byId("updated"), snapshot.updatedAt ? "Updated " + new Date(snapshot.updatedAt).toLocaleTimeString() : "")
    reconcile(byId("summary"), [{ id: "total", usage: snapshot.combined }], item => {
      const group = node("div")
      meters(group, item.usage, false)
      return group
    })
    reconcile(byId("cards"), keys.map(({ updatedAt, ...key }) => key), card)
    renderKeys()
    tick()
  }

  function renderKeys() {
    reconcile(byId("keys"), keys.map(({ id, label, masked, upstream, workspaceID, status }, index) =>
      ({ id, label, masked, upstream, workspaceID, status, index, last: index === keys.length - 1 })), keyRow)
  }

  async function move(id, position) {
    const ids = keys.map(item => item.id)
    const from = ids.indexOf(id)
    if (from < 0 || from === position || position < 0 || position >= ids.length) return
    ids.splice(from, 1)
    ids.splice(position, 0, id)
    await api("/admin/keys/order", { ids })
    await loadUsage()
  }

  function keyRow(item) {
    const path = "/admin/keys/" + encodeURIComponent(item.id)
    const row = node("div", "", "key")
    row.draggable = true
    row.ondragstart = event => event.dataTransfer.setData("text/plain", item.id)
    row.ondragover = event => event.preventDefault()
    row.ondrop = event => {
      event.preventDefault()
      move(event.dataTransfer.getData("text/plain"), item.index).catch(report)
    }
    const up = action("↑", "Move up", () => move(item.id, item.index - 1))
    const down = action("↓", "Move down", () => move(item.id, item.index + 1))
    up.disabled = !item.index
    down.disabled = item.last
    row.append(up, down, node("strong", item.label, "grow"), node("small", item.masked),
      node("span", platform[item.upstream], "pill"), node("small", item.status),
      action("✎", "Edit " + item.label, edit), action("×", "Delete " + item.label, async () => {
        if (!confirm("Delete " + item.label + "?")) return
        await api(path, {}, "DELETE")
        await loadUsage()
      }))

    function close() {
      delete row.dataset.dirty
      signatures.delete(row)
      renderKeys()
    }
    function edit() {
      row.dataset.dirty = "1"
      row.draggable = false
      const label = input("Label", item.label)
      const secret = input("Keep current key", "", "password")
      const workspace = input("Workspace ID", item.workspaceID || "")
      row.replaceChildren(label, secret)
      if (item.upstream === "opencode") row.append(workspace)
      row.append(action("Save", "Save", async () => {
        const patch = { label: label.value.trim() }
        if (secret.value.trim()) patch.key = secret.value.trim()
        if (workspace.isConnected) patch.workspaceID = workspace.value.trim() || null
        await api(path, patch, "PATCH")
        close()
        await loadUsage()
      }), action("Cancel", "Cancel", close))
      label.focus()
    }
    return row
  }

  function reveal(button, field) {
    field.type = field.type === "password" ? "text" : "password"
    const shown = field.type === "text"
    button.setAttribute("aria-pressed", String(shown))
    button.title = (shown ? "Hide " : "Show ") + field.getAttribute("aria-label")
    button.setAttribute("aria-label", button.title)
  }

  function connection(item) {
    const row = node("div", "", "connection")
    const field = input(item.id, item.value, item.secret ? "password" : "text")
    field.readOnly = true
    row.append(node("label", item.id), field)
    if (item.secret) row.append(action("◉", "Show client key", button => reveal(button, field)))
    row.append(action("Copy", "Copy " + item.id, async () => {
      await navigator.clipboard.writeText(field.value)
      notify(item.id + " copied.")
    }))
    return row
  }

  function selection(label, values, value, empty) {
    const select = node("select")
    select.setAttribute("aria-label", label)
    if (empty) select.add(new Option(empty, ""))
    for (const option of values) select.add(new Option(option.name, option.id))
    if (value && !values.some(option => option.id === value)) select.add(new Option(value + " (not listed)", value))
    if (value) select.value = value
    return select
  }

  function target(container, name, models, choice) {
    const label = node("label")
    const list = models.filter(model => model.formats.length)
    const model = selection(name + " model", list, choice.id, "(off)")
    label.append(node("span", name), model)
    let effort
    function update() {
      const values = list.find(item => item.id === model.value)?.efforts || []
      const saved = choice.id === model.value ? choice.effort : null
      const next = selection(name + " effort", values.map(id => ({ name: id, id })), saved,
        !values.length || (choice.id === model.value && !saved) ? "none" : "")
      next.disabled = !model.value
      if (effort) effort.replaceWith(next)
      else label.append(next)
      effort = next
    }
    model.onchange = update
    update()
    container.append(label)
    return () => model.value ? { id: model.value, effort: effort.value || null } : null
  }

  function mapping(item) {
    const group = node("div", "", "mapping")
    const title = node("div", "", "row")
    const name = input(item.id + " name")
    name.maxLength = 40
    title.append(node("strong", item.id), name, action("Rename", "Rename " + item.id, async () => {
      await api("/admin/tier-labels", { tier: item.id, label: name.value.trim() })
      delete title.dataset.dirty
      await loadConfig()
    }))
    name.oninput = () => { title.dataset.dirty = "1" }
    group.append(title, node("div"))
    return group
  }

  function cell(item) {
    const row = node("div", "", "cell")
    row.onchange = () => { row.dataset.dirty = "1" }
    row.append(node("strong", item.id))
    const opencode = target(row, "OpenCode", item.catalog.opencode, item.slot.opencode)
    const commandcode = target(row, "CommandCode", item.catalog.commandcode, item.slot.commandcode)
    row.append(action("Save", "Save " + item.tier + " " + item.id, async () => {
      await api("/admin/tiers", { tier: item.tier, strength: item.id, opencode: opencode(), commandcode: commandcode() })
      delete row.dataset.dirty
      await loadConfig()
      notify("Mapping saved.")
    }))
    return row
  }

  function tab() {
    const config = location.hash === "#config"
    byId("home").hidden = config || byId("offline").hidden === false
    byId("config").hidden = !config || byId("offline").hidden === false
    for (const link of document.querySelectorAll("nav a")) {
      if (link.hash === (config ? "#config" : "#home")) link.setAttribute("aria-current", "page")
      else link.removeAttribute("aria-current")
    }
  }

  function renderConfig(config) {
    currentConfig = config
    text(byId("version"), "v" + config.version)
    byId("offline").hidden = config.store?.available !== false
    tab()
    if (!byId("offline").hidden) return
    text(byId("file"), config.dataFile || "")
    reconcile(byId("links"), [
      { id: "OpenAI", value: config.baseURLs.openai },
      { id: "Anthropic", value: config.baseURLs.anthropic },
      { id: "Client key", value: config.clientKey, secret: true }
    ], connection)
    const routes = byId("routes")
    reconcile(routes, ["haiku", "sonnet", "opus"].map(id => ({ id })), mapping)
    for (const group of routes.children) {
      const tier = group.dataset.id
      const title = group.firstElementChild
      if (!title.dataset.dirty) title.querySelector("input").value = config.tierLabels[tier]
      reconcile(group.lastElementChild, ["low", "medium", "high"].map(id => ({
        id, tier, slot: config.tiers[tier][id], catalog: config.catalog
      })), cell)
    }
  }

  async function loadConfig() {
    const revision = ++configRevision
    const result = await api("/admin/config")
    if (revision === configRevision) renderConfig(result)
  }

  async function loadUsage() {
    const revision = ++usageRevision
    const result = await api("/usage")
    if (revision === usageRevision) renderUsage(result)
  }

  async function refresh() {
    await loadConfig()
    if (currentConfig?.store?.available !== false) await loadUsage()
  }

  const form = byId("add")
  const fields = form.elements
  fields.upstream.onchange = () => { fields.workspaceID.hidden = fields.upstream.value !== "opencode" }
  byId("reveal").onclick = event => reveal(event.currentTarget, fields.key)
  form.onsubmit = async event => {
    event.preventDefault()
    const submit = form.querySelector(".primary")
    submit.disabled = true
    try {
      const body = { label: fields.label.value.trim(), key: fields.key.value.trim(), upstream: fields.upstream.value }
      if (!fields.workspaceID.hidden && fields.workspaceID.value.trim()) body.workspaceID = fields.workspaceID.value.trim()
      await api("/admin/keys", body)
      fields.label.value = fields.key.value = fields.workspaceID.value = ""
      if (fields.key.type === "text") reveal(byId("reveal"), fields.key)
      await refresh()
      notify("Key added.")
    } catch (error) { report(error) }
    finally { submit.disabled = false }
  }
  byId("retry").onclick = () => api("/admin/store/retry", {}).then(refresh).catch(report)
  window.addEventListener("hashchange", tab)
  tab()
  refresh().catch(report)
  const events = new EventSource("/events")
  let opened = false
  events.onopen = () => {
    if (opened) refresh().catch(report)
    opened = true
  }
  events.addEventListener("usage", event => {
    const snapshot = JSON.parse(event.data)
    usageRevision++
    renderUsage(snapshot)
  })
  events.addEventListener("config", () => loadConfig().catch(report))
  setInterval(tick, 30000)
})()`
