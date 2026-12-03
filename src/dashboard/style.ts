export const styleCss = `:root {
  color-scheme: light dark;
  --bg: #f6f7f9;
  --card: #ffffff;
  --text: #17191c;
  --muted: #6b7280;
  --line: #e3e6eb;
  --accent: #2563eb;
  --ok: #15803d;
  --warn: #b45309;
  --bad: #b91c1c;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #101215;
    --card: #181b20;
    --text: #e8eaee;
    --muted: #9aa1ad;
    --line: #2b3038;
    --accent: #60a5fa;
    --ok: #4ade80;
    --warn: #fbbf24;
    --bad: #f87171;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 980px; margin: 0 auto; padding: 24px 16px 64px; display: grid; gap: 16px; }
.top { display: flex; justify-content: space-between; align-items: start; gap: 16px; }
h1 { font-size: 22px; margin: 0 0 4px; }
h2 { font-size: 16px; margin: 0 0 12px; }
p { margin: 6px 0; }
code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 16px; }
.grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); }
label { display: grid; gap: 4px; color: var(--muted); font-size: 12px; }
input { width: 100%; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--text); font: inherit; }
input[readonly] { opacity: 0.9; }
/* Native selects inherit the same border, radius and height as the inputs, and keep the system arrow.
   The platform arrow is one glyph, so it cannot split into halves at fractional display scaling. */
select { width: 100%; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--text); font: inherit; }
select:focus, input:focus { outline: 2px solid var(--accent); outline-offset: 0; border-color: var(--accent); }
#tiers select { min-width: 130px; }
#tiers input.tier-label { min-width: 110px; }
button { padding: 8px 14px; border: 0; border-radius: 8px; background: var(--accent); color: white; font: inherit; cursor: pointer; }
button.secondary { background: transparent; color: var(--text); border: 1px solid var(--line); }
button:disabled { opacity: 0.5; cursor: default; }
.row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 12px; }
.pill { padding: 4px 10px; border-radius: 999px; border: 1px solid var(--line); font-size: 12px; }
.pill.plan { padding: 1px 6px; font-size: 11px; line-height: 16px; color: var(--accent); border-color: var(--accent); }
.pill.ok { color: var(--ok); border-color: var(--ok); }
.pill.warn { color: var(--warn); border-color: var(--warn); }
.pill.bad { color: var(--bad); border-color: var(--bad); }
.muted { color: var(--muted); font-size: 12px; }
.bars { display: grid; gap: 10px; }
/* strong is the percentage, the muted span is the countdown; both sit right, on one baseline. */
.bars > div { display: grid; grid-template-columns: 90px 1fr auto; gap: 8px; align-items: baseline; }
.bars strong { justify-self: end; font-weight: 400; font-variant-numeric: tabular-nums; }
.bars span.muted { font-variant-numeric: tabular-nums; white-space: nowrap; }
.bar { grid-column: 1 / -1; height: 8px; border-radius: 999px; background: var(--line); overflow: hidden; }
.bar i { display: block; height: 100%; width: 0; background: var(--ok); }
.bar i.near { background: var(--warn); }
.bar i.limited { background: var(--bad); }
.keys { display: grid; gap: 10px; }
.key { border: 1px solid var(--line); border-radius: 10px; padding: 10px; display: grid; gap: 8px; }
.key-head { display: flex; gap: 8px; align-items: center; }
.key-head .key-title { margin-right: auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* The key's own three windows share one grid, so every countdown lines up on the right edge. */
.key-bars { display: grid; gap: 6px; grid-template-columns: max-content minmax(60px, 1fr) auto; align-items: baseline; }
/* The summary rule spans all columns; inside a card each bar occupies its own middle cell. */
.key-bars .bar { grid-column: auto; height: 6px; }
.key-reset { font-variant-numeric: tabular-nums; white-space: nowrap; text-align: right; }

/* Config key list: a plain list where each row is one key. */
.keylist { list-style: none; margin: 0; padding: 0; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
.keyrow { display: grid; grid-template-columns: auto auto 1fr auto auto auto; gap: 10px; align-items: center; padding: 8px 10px; border-bottom: 1px solid var(--line); background: var(--card); }
.keyrow:last-child { border-bottom: 0; }
.keyrow.is-bad { box-shadow: inset 3px 0 0 var(--bad); }
.keyrow.is-warn { box-shadow: inset 3px 0 0 var(--warn); }
.keyrow .grip { color: var(--muted); cursor: grab; font-size: 14px; line-height: 1; user-select: none; }
.keyrow .order { color: var(--muted); font-variant-numeric: tabular-nums; min-width: 1.2em; text-align: right; }
/* Two text lines (21px title + 18px masked) set the resting height; the editor's inputs are
   shorter, so this keeps the row from shrinking when it opens. */
.keyrow-main { display: grid; gap: 0; min-width: 0; min-height: 39px; align-content: center; }
.keyrow-heading { display: flex; gap: 6px; align-items: center; min-width: 0; }
.keyrow-heading .keyrow-title { min-width: 0; }
.keyrow-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.keyrow-masked { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
.keyrow-actions { display: flex; gap: 4px; }
.keyrow-actions button { padding: 3px 8px; font-size: 12px; }
.keyrow-actions button.icon { width: 26px; height: 26px; padding: 0; }
/* Everything being edited stays on the one row the list already uses. The row keeps a fixed
   height in both states, so opening the editor does not resize the list. */
.keyrow.editing .keyrow-main { display: flex; gap: 6px; min-width: 0; }
.keyrow.editing .keyrow-main input { flex: 1 1 0; min-width: 70px; padding: 5px 8px; font-size: 12px; }
.keylist:empty::after { content: "No keys yet."; display: block; padding: 14px; color: var(--muted); text-align: center; }
.path { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; word-break: break-all; margin: 0; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 0; }
dt { color: var(--muted); }
dd { margin: 0; word-break: break-all; }
.message { min-height: 20px; }
.message.ok { color: var(--ok); }
.message.bad { color: var(--bad); }
.hidden { display: none; }
.tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); }
.tabs .tab { background: transparent; color: var(--muted); border: 0; border-bottom: 2px solid transparent; border-radius: 0; padding: 8px 14px; }
.tabs .tab.active { color: var(--text); border-bottom-color: var(--accent); font-weight: 600; }
#paneHome, #paneConfig { display: grid; gap: 16px; }
/* A pane id has higher specificity than .hidden, so the hidden state has to beat it explicitly. */
#paneHome.hidden, #paneConfig.hidden { display: none; }
.fields { display: grid; gap: 12px; }
/* The two external-client fields sit side by side instead of taking two rows. */
.fields.split { display: flex; flex-wrap: wrap; }
.fields.split > label { flex: 1 1 260px; }
/* Action button sits inside the field it belongs to: the wrapper is the field box, the input is
   transparent and the button floats over the input's right edge. */
.with-action { position: relative; display: block; }
.with-action > input { padding-right: 40px; }
.with-action > button.icon { position: absolute; top: 50%; right: 4px; transform: translateY(-50%); width: 32px; height: 32px; border: 0; background: transparent; }
.with-action > button.icon:hover { background: var(--line); color: var(--text); }
button.icon { display: inline-flex; align-items: center; justify-content: center; padding: 0; border-radius: 6px; color: var(--muted); flex: 0 0 auto; cursor: pointer; }
button.icon[aria-pressed="true"] { color: var(--accent); }
button.icon svg { width: 16px; height: 16px; fill: currentColor; }
#addForm { margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--line); }
/* One row: endpoint, label, workspace, key + eye, submit. Fields shrink; the button does not. */
.addrow { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.addrow > select { width: auto; flex: 0 0 auto; min-width: 150px; }
.addrow > input { width: auto; flex: 1 1 140px; min-width: 120px; }
.addrow > .with-action { flex: 2 1 220px; min-width: 180px; }
.addrow > .with-action > input { width: 100%; }
.addrow > button[type="submit"] { flex: 0 0 auto; white-space: nowrap; }
.addrow > button.addkey { width: 38px; padding: 8px 0; display: inline-flex; align-items: center; justify-content: center; }
.addkey svg { width: 16px; height: 16px; fill: currentColor; }
@media (max-width: 560px) { .top { flex-direction: column; } }
`
