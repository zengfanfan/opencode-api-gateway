export const scriptJs = `(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  let config = null;
  let usage = null;
  let timer = null;
  let catalog = { opencode: [], commandcode: [] };
  // The 5s poll must not tear down a row the user is editing or a node an inspector is watching.
  let editing = false;
  let lastUsage = "";


  function message(text, kind) {
    const node = $("message");
    node.textContent = text || "";
    node.className = "message" + (kind ? " " + kind : "");
  }

  async function json(url, options) {
    const response = await fetch(url, options);
    let body = null;
    try { body = await response.json(); } catch (_) {}
    if (!response.ok) {
      const error = body && body.error ? body.error : {};
      throw new Error(error.message || ("HTTP " + response.status));
    }
    return body;
  }

  function setBar(id, window) {
    const bar = $(id + "Bar");
    const text = $(id + "Text");
    if (!window) {
      bar.style.width = "0";
      bar.className = "";
      text.textContent = "-";
      return;
    }
    bar.style.width = Math.max(0, Math.min(100, window.percent)) + "%";
    bar.className = window.percent >= 90 ? "limited" : window.percent >= 70 ? "near" : "";
    const reset = window.resetsAt ? " · resets in " + duration(window.resetsAt - Date.now()) : "";
    text.textContent = window.percent.toFixed(1) + "%" + reset;
  }

  function duration(ms) {
    const minutes = Math.max(1, Math.ceil(ms / 60000));
    if (minutes >= 1440) return Math.floor(minutes / 1440) + "d";
    if (minutes >= 60) return Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
    return minutes + "m";
  }

  function renderState(enabled) {
    const text = $("stateText");
    text.textContent = enabled ? "on" : "off";
    text.className = "pill " + (enabled ? "ok" : "warn");
  }

  function renderConfig(value) {
    config = value;
    catalog = value.catalog || { opencode: [], commandcode: [] };
    $("version").textContent = "v" + value.version;
    $("baseURL").value = value.baseURLs.openai;
    $("anthropicURL").textContent = value.baseURLs.anthropic;
    $("geminiURL").textContent = value.baseURLs.gemini;
    $("clientKey").value = value.clientKey || "(store unavailable)";
    $("copyURL").disabled = !value.clientKey;
    $("copyKey").disabled = !value.clientKey;
    renderState(value.enabled !== false);
    renderStore(value.store);
    renderTiers(value);
  }

  function renderStore(store) {
    // Storage shows only the data file path; everything else here is internal detail.
    $("storeInfo").textContent = config ? config.dataFile : "-";
    $("retryStore").classList.toggle("hidden", !store.retryable);
  }

  function modelOptions(upstream, selected) {
    const select = document.createElement("select");
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "(off)";
    select.append(none);
    for (const model of catalog[upstream] || []) {
      const option = document.createElement("option");
      option.value = model.id;
      option.textContent = model.label;
      select.append(option);
    }
    // A saved model that is no longer offered must stay visible. Dropping it here selected "(off)"
    // and the next save in that row wrote null, silently erasing the user's choice.
    if (selected && !(catalog[upstream] || []).some((model) => model.id === selected)) {
      const option = document.createElement("option");
      option.value = selected;
      option.textContent = selected + " (not listed)";
      select.append(option);
    }
    select.value = selected || "";
    return select;
  }

  function modelOf(upstream, id) {
    for (const model of catalog[upstream] || []) if (model.id === id) return model;
    return null;
  }

  /** Replaces a select's options with the effort choices for one model. */
  function fillEfforts(select, efforts, selected) {
    select.textContent = "";
    if (!efforts || efforts.length === 0) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "none";
      select.append(option);
      // The model may have been filtered out of the dropdown, which leaves no effort list. The
      // stored effort still has to survive: the same rule as the model select above.
      if (selected) {
        const kept = document.createElement("option");
        kept.value = selected;
        kept.textContent = selected + " (not listed)";
        select.append(kept);
      }
      select.value = selected || "";
      return;
    }
    for (const effort of efforts) {
      const option = document.createElement("option");
      option.value = effort;
      option.textContent = effort;
      select.append(option);
    }
    // Keep a stored value the model no longer lists visible instead of silently changing it.
    if (selected && !efforts.includes(selected)) {
      const option = document.createElement("option");
      option.value = selected;
      option.textContent = selected + " (not listed)";
      select.append(option);
    }
    select.value = selected || efforts[0];
  }

  function effortSelect(efforts, selected) {
    const select = document.createElement("select");
    fillEfforts(select, efforts, selected);
    return select;
  }

  function renderTiers(value) {
    const body = $("tiers").querySelector("tbody");
    body.textContent = "";
    const fallback = {};
    for (const item of value.tierMeta.strengths) fallback[item.id] = item.effort;
    for (const tier of value.tierMeta.tiers) {
      let first = true;
      for (const strength of value.tierMeta.strengths) {
        const slot = (value.tiers[tier.id] || {})[strength.id] || { opencode: null, commandcode: null };
        const opencodeSlot = slot.opencode || { id: null, effort: null };
        const commandcodeSlot = slot.commandcode || { id: null, effort: null };
        const row = document.createElement("tr");
        const tierCell = document.createElement("td");
        if (first) {
          // The label covers all three strengths, so only the first row of the group carries it.
          // The model id beside it never changes: it is what a client sends.
          const input = document.createElement("input");
          input.value = tier.label;
          input.required = true;
          input.maxLength = 40;
          input.setAttribute("aria-label", tier.id + " label");
          input.className = "tier-label";
          const saveLabel = async () => {
            const label = input.value.trim();
            if (!label) {
              input.value = tier.label;
              return;
            }
            if (label === tier.label) return;
            try {
              await json("/admin/tier-labels", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ tier: tier.id, label }),
              });
              message(tier.id + " renamed to " + label + ".", "ok");
              await loadConfig().catch(() => {});
            } catch (error) {
              message(error.message, "bad");
              input.value = tier.label;
            }
          };
          input.addEventListener("change", saveLabel);
          input.addEventListener("keydown", (event) => {
            if (event.key === "Enter") input.blur();
          });
          tierCell.append(input);
        }
        const strengthCell = document.createElement("td");
        strengthCell.textContent = strength.label;
        const opencodeCell = document.createElement("td");
        const opencodeEffortCell = document.createElement("td");
        const commandcodeCell = document.createElement("td");
        const commandcodeEffortCell = document.createElement("td");

        const opencodeSelect = modelOptions("opencode", opencodeSlot.id);
        const opencodeEfforts = effortSelect(modelOf("opencode", opencodeSlot.id)?.efforts, opencodeSlot.effort);
        const commandcodeSelect = modelOptions("commandcode", commandcodeSlot.id);
        const commandcodeEfforts = effortSelect(modelOf("commandcode", commandcodeSlot.id)?.efforts, commandcodeSlot.effort);
        opencodeCell.append(opencodeSelect);
        opencodeEffortCell.append(opencodeEfforts);
        commandcodeCell.append(commandcodeSelect);
        commandcodeEffortCell.append(commandcodeEfforts);

        const save = async () => {
          try {
            await json("/admin/tiers", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                tier: tier.id,
                strength: strength.id,
                opencode: opencodeSelect.value ? { id: opencodeSelect.value, effort: opencodeEfforts.value || null } : null,
                commandcode: commandcodeSelect.value ? { id: commandcodeSelect.value, effort: commandcodeEfforts.value || null } : null,
              }),
            });
            message(tier.label + " " + strength.label + " saved.", "ok");
            await loadConfig().catch(() => {});
          } catch (error) {
            message(error.message, "bad");
          }
        };

        // Changing a model replaces its effort choices with that model's own; no manual refresh.
        opencodeSelect.addEventListener("change", () => {
          fillEfforts(opencodeEfforts, modelOf("opencode", opencodeSelect.value)?.efforts, null);
          save();
        });
        commandcodeSelect.addEventListener("change", () => {
          fillEfforts(commandcodeEfforts, modelOf("commandcode", commandcodeSelect.value)?.efforts, null);
          save();
        });
        opencodeEfforts.addEventListener("change", save);
        commandcodeEfforts.addEventListener("change", save);

        row.append(tierCell, strengthCell, opencodeCell, opencodeEffortCell, commandcodeCell, commandcodeEffortCell);
        body.append(row);
        first = false;
      }
    }
    $("tiersMeta").textContent =
      "The Tier label is display only and covers all three strengths; the model id stays haiku, sonnet or opus. " +
      "Each cell sends its own model and effort; a model that lists no efforts receives no reasoning_effort. " +
      "The Low/Medium/High position only decides which cell OpenCode picked.";
  }

  /** The status pill colour for one key, shared by both views. */
  function statusClass(status) {
    if (status === "ok") return "ok";
    if (status === "limited" || status === "invalid" || status === "unavailable") return "bad";
    return "warn";
  }

  function platformName(item) {
    return item.upstream === "commandcode" ? "commandcode.ai" : "opencode.ai";
  }

  /** Builds an icon-only control; the page forbids HTML injection, so the SVG is made node by node. */
  function icon(pathData) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", pathData);
    svg.append(path);
    return svg;
  }

  function iconButton(pathData, title, onclick) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary icon";
    button.title = title;
    button.setAttribute("aria-label", title);
    button.append(icon(pathData));
    button.onclick = onclick;
    return button;
  }

  /** Home: a read-only card with the key's own quota bars. */
  function renderKeyQuota(item, index) {
    const card = document.createElement("div");
    card.className = "key";
    const head = document.createElement("div");
    head.className = "key-head";
    const order = document.createElement("span");
    order.className = "pill";
    order.textContent = String(index + 1);
    const title = document.createElement("strong");
    title.className = "key-title";
    title.textContent = item.label + " (" + item.masked + ")";
    const platform = document.createElement("span");
    platform.className = "pill";
    platform.textContent = platformName(item);
    const status = document.createElement("span");
    status.className = "pill " + statusClass(item.status);
    status.textContent = item.status;
    head.append(order, title, platform, status);
    card.append(head);

    const note = document.createElement("p");
    note.className = "muted";
    note.textContent = item.usageNote || (item.usage ? "" : "No usage data yet.");
    if (note.textContent) card.append(note);

    if (item.usage) {
      const bars = document.createElement("div");
      bars.className = "key-bars";
      for (const name of ["rolling", "weekly", "monthly"]) {
        const meter = item.usage[name];
        if (!meter) continue;
        const row = document.createElement("div");
        const label = document.createElement("span");
        const value = Math.min(100, Math.max(0, meter.percent));
        const reset = meter.resetsAt ? " · resets in " + duration(meter.resetsAt - Date.now()) : "";
        label.textContent = name + ": " + value.toFixed(0) + "%" + reset;
        const bar = document.createElement("div");
        bar.className = "bar";
        const fill = document.createElement("i");
        fill.style.width = value + "%";
        fill.className = value >= 90 ? "limited" : value >= 70 ? "near" : "";
        bar.append(fill);
        row.append(label, bar);
        bars.append(row);
      }
      if (bars.childElementCount > 0) card.append(bars);
    }

    if (item.error) {
      const error = document.createElement("p");
      error.className = "muted";
      error.textContent = item.error;
      card.append(error);
    }
    return card;
  }

  /** Config: one plain list row with reorder and delete, no quota. */
  function renderKeyRow(item, index) {
    const row = document.createElement("li");
    row.className = "keyrow" + (item.status === "ok" ? "" : " is-" + statusClass(item.status));
    row.draggable = true;
    row.dataset.id = item.id;
    row.dataset.upstream = item.upstream;

    const handle = document.createElement("span");
    handle.className = "grip";
    handle.title = "Drag to reorder";
    handle.setAttribute("aria-hidden", "true");
    handle.textContent = "⠿";

    const order = document.createElement("span");
    order.className = "order";
    order.textContent = String(index + 1);

    const main = document.createElement("div");
    main.className = "keyrow-main";
    const title = document.createElement("span");
    title.className = "keyrow-title";
    title.textContent = item.label;
    const masked = document.createElement("span");
    masked.className = "muted keyrow-masked";
    masked.textContent = item.masked;
    main.append(title, masked);

    const endpoint = document.createElement("span");
    endpoint.className = "pill";
    endpoint.textContent = platformName(item);

    const status = document.createElement("span");
    status.className = "pill " + statusClass(item.status);
    status.textContent = item.status;

    const actions = document.createElement("span");
    actions.className = "keyrow-actions";
    const up = document.createElement("button");
    up.type = "button";
    up.className = "secondary";
    up.textContent = "↑";
    up.title = "Move up";
    up.setAttribute("aria-label", "Move " + item.label + " up");
    up.onclick = () => move(item.id, -1);
    const down = document.createElement("button");
    down.type = "button";
    down.className = "secondary";
    down.textContent = "↓";
    down.title = "Move down";
    down.setAttribute("aria-label", "Move " + item.label + " down");
    down.onclick = () => move(item.id, 1);
    const remove = iconButton("M9 3h6l1 2h4v2H4V5h4l1-2ZM6 9h12l-1 12H7L6 9Z", "Delete " + item.label, () => removeKey(item.id));
    remove.classList.add("danger");
    const edit = iconButton(
      "M3 17.25V21h3.75L17.8 9.94l-3.75-3.75L3 17.25ZM20.7 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83Z",
      "Edit " + item.label,
      () => startKeyEdit(item, row),
    );
    actions.append(up, down, edit, remove);

    row.append(handle, order, main, endpoint, status, actions);
    row._main = main;
    row._actions = actions;
    row.addEventListener("dragstart", (event) => startDrag(event, item));
    row.addEventListener("dragover", (event) => overDrag(event, item));
    row.addEventListener("dragend", endDrag);
    row.addEventListener("drop", (event) => dropDrag(event, item));
    return row;
  }

  /**
   * Turns one row into an editor.
   *
   * The secret field starts blank rather than showing the stored key: the page never receives it,
   * so an empty field must mean "keep it" and only typing replaces it.
   */
  function startKeyEdit(item, row) {
    if (row.classList.contains("editing")) return;
    editing = true;
    row.classList.add("editing");
    row.draggable = false;
    const main = row._main;
    main.textContent = "";

    const label = document.createElement("input");
    label.value = item.label;
    label.required = true;
    label.maxLength = 80;
    label.className = "keyedit-label";
    label.setAttribute("aria-label", "Label");
    const secret = document.createElement("input");
    secret.type = "password";
    secret.autocomplete = "off";
    secret.placeholder = "New API key (leave blank to keep)";
    secret.maxLength = 512;
    secret.className = "keyedit-key";
    secret.setAttribute("aria-label", "New API key");
    main.append(label, secret);
    let workspace = null;
    if (item.upstream === "opencode") {
      workspace = document.createElement("input");
      workspace.value = item.workspaceID || "";
      workspace.placeholder = "Workspace ID (optional)";
      workspace.maxLength = 128;
      workspace.className = "keyedit-workspace";
      workspace.setAttribute("aria-label", "Workspace ID");
      main.append(workspace);
    }

    const actions = row._actions;
    actions.textContent = "";
    const save = document.createElement("button");
    save.type = "button";
    save.textContent = "Save";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "secondary";
    cancel.textContent = "Cancel";
    actions.append(save, cancel);

    cancel.onclick = () => {
      editing = false;
      refresh();
    };
    save.onclick = async () => {
      save.disabled = true;
      try {
        const body = { label: label.value.trim() };
        if (secret.value.trim()) body.key = secret.value.trim();
        if (workspace) body.workspaceID = workspace.value.trim() || null;
        await json("/admin/keys/" + encodeURIComponent(item.id), {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        editing = false;
        message("Key saved.", "ok");
        await refresh();
      } catch (error) {
        message(error.message, "bad");
        save.disabled = false;
      }
    };
  }

  function renderUsage(value) {
    usage = value;
    $("keysMeta").textContent =
      value.keys.length + " key(s)." +
      (value.updatedAt ? " Updated " + new Date(value.updatedAt).toLocaleString() + "." : "");
    // Never rebuild while an edit is open: the poll would wipe the form every 5 seconds.
    if (editing) return;
    // The poll returns the same payload between upstream refreshes. Rebuilding then would throw
    // away whatever element the user is inspecting for no visible change.
    const stamp = JSON.stringify([value.keys, value.combined]);
    if (stamp === lastUsage) return;
    lastUsage = stamp;
    // All keys count, whichever platform they belong to; each window is averaged on its own.
    setBar("rolling", value.combined.rolling);
    setBar("weekly", value.combined.weekly);
    setBar("monthly", value.combined.monthly);
    const total = value.keys.length;
    const available = value.keys.filter((k) => k.status !== "limited" && k.status !== "invalid" && k.status !== "unavailable").length;
    $("quotaMeta").textContent =
      available + " of " + total + " key(s) usable. Each bar is the average of every key's own window, so keys sharing one account add no quota.";
    const view = $("keysView");
    view.textContent = "";
    value.keys.forEach((item, index) => view.append(renderKeyQuota(item, index)));
    const list = $("keyList");
    list.textContent = "";
    value.keys.forEach((item, index) => list.append(renderKeyRow(item, index)));
  }

  async function loadConfig() {
    renderConfig(await json("/admin/config"));
  }

  async function loadUsage() {
    if (!config || !config.store.available) return;
    renderUsage(await json("/usage"));
  }

  async function refresh() {
    // Explicit actions must always repaint, even when the usage payload itself did not change.
    lastUsage = "";
    try {
      await loadConfig();
      await loadUsage();
      if (config.store.retryable) message("Store is temporarily unavailable. Retry opening it when the underlying issue is fixed.", "bad");
    } catch (error) {
      message(error.message, "bad");
      try { await loadConfig(); } catch (_) {}
    }
  }

  function syncPlatform() {
    // Workspace only applies to opencode.ai keys; hide it elsewhere instead of leaving a dead field.
    $("workspace").classList.toggle("hidden", $("platform").value !== "opencode");
  }

  async function addKey(event) {
    event.preventDefault();
    const upstream = $("platform").value;
    const label = $("label").value;
    const key = $("key").value;
    const workspaceID = upstream === "opencode" ? $("workspace").value : "";
    if (!key.trim()) { message("Key is required.", "bad"); return; }
    const button = event.submitter;
    if (button) button.disabled = true;
    try {
      const body = { upstream, label, key };
      if (upstream === "opencode" && workspaceID.trim()) body.workspaceID = workspaceID.trim();
      await json("/admin/keys", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      $("key").value = "";
      $("label").value = "";
      $("workspace").value = "";
      message("Key added.", "ok");
      await refresh();
    } catch (error) {
      message(error.message, "bad");
      await loadConfig().catch(() => {});
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function removeKey(id) {
    if (!confirm("Delete this key?")) return;
    try {
      await json("/admin/keys/" + encodeURIComponent(id), {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      message("Key deleted.", "ok");
      await refresh();
    } catch (error) {
      message(error.message, "bad");
    }
  }

  async function move(id, direction) {
    if (!usage) return;
    // The page shows one list covering both pools, so moving is done in that same list: a key may
    // be moved past a key from the other upstream. Reordering inside one pool only was why the
    // arrows did nothing when each pool had a single key.
    const ids = usage.keys.map((key) => key.id);
    const index = ids.indexOf(id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= ids.length) return;
    const next = ids.slice();
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    try {
      await json("/admin/keys/order", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: next }),
      });
      await refresh();
    } catch (error) {
      message(error.message, "bad");
    }
  }

  // Drag-and-drop reorder for the Config key list, in the same unified order the page shows.
  let dragItem = null;

  function startDrag(event, item) {
    dragItem = item;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      // Firefox needs data set for a drag to start at all.
      try { event.dataTransfer.setData("text/plain", item.id); } catch (_) {}
    }
  }

  function overDrag(event, item) {
    if (!dragItem || dragItem.id === item.id) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  }

  function endDrag() {
    dragItem = null;
  }

  async function dropDrag(event, target) {
    const source = dragItem;
    dragItem = null;
    if (!source || source.id === target.id) return;
    event.preventDefault();
    const ids = usage.keys.map((key) => key.id);
    const from = ids.indexOf(source.id);
    const to = ids.indexOf(target.id);
    if (from < 0 || to < 0) return;
    const next = ids.slice();
    next.splice(from, 1);
    next.splice(to, 0, source.id);
    try {
      await json("/admin/keys/order", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: next }),
      });
      await refresh();
    } catch (error) {
      message(error.message, "bad");
    }
  }

  async function retryStore() {
    try {
      await json("/admin/store/retry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      message("Store reopened.", "ok");
      await refresh();
    } catch (error) {
      message(error.message, "bad");
      await loadConfig().catch(() => {});
    }
  }

  async function copy(text, label, inputId) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      message(label + " copied.", "ok");
    } catch (_) {
      const input = $(inputId || "clientKey");
      input.focus();
      input.select();
      message("Copy failed; the text is selected.", "bad");
    }
  }

  function showTab(name) {
    const home = name !== "config";
    $("paneHome").classList.toggle("hidden", !home);
    $("paneConfig").classList.toggle("hidden", home);
    $("tabHome").classList.toggle("active", home);
    $("tabConfig").classList.toggle("active", !home);
    $("tabHome").setAttribute("aria-selected", String(home));
    $("tabConfig").setAttribute("aria-selected", String(!home));
    // Keep the open tab in the URL so a refresh lands on the same view.
    if (home) history.replaceState(null, "", location.pathname + location.search);
    else history.replaceState(null, "", "#config");
  }

  function currentTab() {
    return location.hash === "#config" ? "config" : "home";
  }

  function schedule() {
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      if (!document.hidden && !editing) loadUsage().catch(() => {});
    }, 5000);
  }

  $("addForm").addEventListener("submit", addKey);
  $("tabHome").addEventListener("click", () => showTab("home"));
  $("tabConfig").addEventListener("click", () => showTab("config"));
  $("platform").addEventListener("change", syncPlatform);
  $("retryStore").addEventListener("click", retryStore);
  $("copyURL").addEventListener("click", () => copy(config && config.baseURLs.openai, "Base URL", "baseURL"));
  $("copyKey").addEventListener("click", () => copy(config && config.clientKey, "Client key", "clientKey"));
  $("showKey").addEventListener("click", () => {
    const input = $("key");
    const revealed = input.type === "password";
    input.type = revealed ? "text" : "password";
    // Swap the eye icon so the button shows the current state instead of a static label.
    $("showKey").setAttribute("aria-pressed", String(revealed));
    $("showKey").setAttribute("aria-label", revealed ? "Hide key" : "Show key");
    $("showKey").title = revealed ? "Hide key" : "Show key";
    $("showKey").querySelector(".eye-on").classList.toggle("hidden", revealed);
    $("showKey").querySelector(".eye-off").classList.toggle("hidden", !revealed);
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh();
  });
  document.addEventListener("keydown", (event) => {
    // Alt+1 / Alt+2 switch tabs, matching the visible order.
    if (!event.altKey) return;
    if (event.key === "1") showTab("home");
    else if (event.key === "2") showTab("config");
  });

  showTab(currentTab());
  syncPlatform();
  refresh();
  schedule();
})();`
