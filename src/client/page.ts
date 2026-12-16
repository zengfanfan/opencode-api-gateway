export const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>API Gateway</title><link rel="stylesheet" href="/app.css"><script defer src="/app.js"></script></head>
<body><header><div class="row"><h1>API Gateway</h1><small id="version"></small>
<nav><a href="#home">Home</a><a href="#config">Config</a></nav></div></header>
<main><output role="status" id="message"></output>
<section id="offline" hidden><h2>Storage unavailable</h2><button id="retry">Retry</button></section>
<div id="home">
<section><div class="row"><h2>Usage</h2><small id="updated"></small></div><div id="summary"></div>
<p id="quota"></p></section>
<div id="cards"></div>
<section><h2>Connection</h2><div id="links"></div></section>
</div>
<div id="config" hidden>
<section><h2>API keys</h2><form id="add" class="row" autocomplete="off">
<select name="upstream" aria-label="Platform"><option value="opencode">OpenCode</option><option value="commandcode">CommandCode</option></select>
<input name="label" placeholder="Label" aria-label="Label">
<input type="password" required name="key" placeholder="API key" aria-label="API key" autocomplete="new-password">
<button type="button" id="reveal" aria-label="Show API key" title="Show API key">◉</button>
<input name="workspaceID" placeholder="Workspace ID (optional)" aria-label="Workspace ID">
<button class="primary">Add key</button></form>
<div id="keys"></div></section>
<section><h2>Model routing</h2><div id="routes"></div></section>
<section><h2>Storage</h2><p id="file"></p></section>
</div></main></body></html>`

export const css = `
:root{color-scheme:light dark;--bg:light-dark(#f5f6f8,#151718);--card:light-dark(white,#1f2123);
--line:light-dark(#dfe4e6,#393d40);--muted:light-dark(#596771,#a5b1ba);
--accent:light-dark(#006c60,#5bd6c7);--tint:light-dark(#e5f5f0,#173932)}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:light-dark(#182128,#edf0f3);font:14px/1.5 system-ui,sans-serif}
main,header>div{max-width:1020px;margin:auto;padding:0 20px}
header{background:var(--card);border-bottom:1px solid var(--line)}
header>div{height:66px}
h1,h2,p{margin:0}
h1{font-size:19px;letter-spacing:-.5px}
h2{font-size:16px}
nav{margin-left:auto;display:flex;gap:6px}
a,button,input,select{font:inherit;min-width:0;color:inherit;border-radius:7px;background:var(--card);padding:7px 10px;border:1px solid var(--line)}
button,a{cursor:pointer;white-space:nowrap;text-decoration:none}
a{border-color:transparent}
button:hover,a:hover,a[aria-current]{background:var(--tint);color:var(--accent)}
button:disabled{opacity:.45;cursor:default}
.primary{background:#006c60;color:white}
section{border:1px solid var(--line);background:var(--card);border-radius:12px;margin:16px 0;padding:20px}
.row,.key,.connection{display:flex;gap:8px;align-items:center}
.row>input,.connection>input,.key>input,.grow{flex:1}
small,p,.reset{color:var(--muted);font-size:13px;font-weight:400}
p{overflow-wrap:anywhere;margin-top:8px}
#updated{margin-left:auto}
#message:not(:empty){display:block;padding:12px 0;color:var(--accent)}
#message.error{color:light-dark(#ae301a,#ffa389)}
.meter{display:grid;grid-template-columns:75px 1fr 60px 115px;align-items:center;gap:8px;font-variant-numeric:tabular-nums;margin:12px 0}
.meter strong,.reset{text-align:right}
progress{width:100%;height:12px;accent-color:var(--accent)}
progress.near{accent-color:#c45b1d}
.pill{border-radius:20px;font-size:12px;padding:3px 9px;color:var(--accent);background:var(--tint)}
.connection,.key,#add,.mapping{margin-top:12px}
.connection label{width:95px}
.connection input{font-family:monospace}
.key{height:56px;border-top:1px solid var(--line);margin-top:0}
#keys{margin-top:18px}
.grow{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.key button{border-color:transparent}
.mapping{border-top:1px solid var(--line);padding-top:16px}
.cell{display:grid;grid-template-columns:65px 1fr 1fr 68px;align-items:end;gap:10px;margin:10px 0}
.cell label{display:grid;grid-template-columns:1fr minmax(78px,30%);gap:4px;min-width:0}
.cell label span{grid-column:1/-1;color:var(--muted);font-size:12px}
[hidden]{display:none!important}
@media(max-width:720px){
main,header>div{padding:0 10px}section{padding:14px}
#add{display:grid;grid-template-columns:1fr 1fr}
#keys{overflow-x:auto}.key{min-width:525px}
.cell{grid-template-columns:1fr auto;align-items:center}
.cell label{grid-column:1/-1}.cell button{grid-area:1/2}
.meter{grid-template-columns:56px 1fr 44px 92px;font-size:12px;gap:4px}
.reset{font-size:11px}.connection label{width:65px;font-size:12px}
}`
