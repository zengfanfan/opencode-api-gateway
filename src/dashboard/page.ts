export const pageHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>OpenCode API Gateway</title>
  <link rel="stylesheet" href="/app.css">
</head>
<body>
  <main>
    <header class="top">
      <div>
        <h1>OpenCode API Gateway</h1>
        <p class="muted">One local endpoint, one key list, three model tiers. <span id="version"></span></p>
      </div>
      <div class="switch">
        <span id="stateText" class="pill">loading</span>
      </div>
    </header>

    <nav class="tabs" role="tablist" aria-label="Sections">
      <button id="tabHome" type="button" class="tab active" role="tab" aria-selected="true" aria-controls="paneHome">Home</button>
      <button id="tabConfig" type="button" class="tab" role="tab" aria-selected="false" aria-controls="paneConfig">Config</button>
    </nav>

    <div id="paneHome" role="tabpanel" aria-labelledby="tabHome">
      <section class="card">
        <h2>Quota</h2>
        <div class="bars">
          <div><span>Rolling</span><strong id="rollingText">-</strong><span class="muted" id="rollingReset"></span><div class="bar"><i id="rollingBar"></i></div></div>
          <div><span>Weekly</span><strong id="weeklyText">-</strong><span class="muted" id="weeklyReset"></span><div class="bar"><i id="weeklyBar"></i></div></div>
          <div><span>Monthly</span><strong id="monthlyText">-</strong><span class="muted" id="monthlyReset"></span><div class="bar"><i id="monthlyBar"></i></div></div>
        </div>
        <p class="muted" id="quotaMeta"></p>
      </section>

      <section class="card">
        <h2>Keys</h2>
        <p class="muted">Read-only. Each key's own quota, in the order the gateway tries them.</p>
        <div id="keysView" class="keys"></div>
        <p class="muted" id="keysMeta"></p>
      </section>

      <section class="card">
        <h2>Use in OpenCode</h2>
        <p class="muted">
          Provider <code>opencode-api-gateway</code> is registered automatically by the plugin, so the
          three models already appear in the picker. There is no URL to paste there.
        </p>
        <p class="muted">
          The base URL and client key below are only for external OpenAI/Anthropic/Gemini clients.
        </p>
        <div class="fields split">
          <label>Base URL (external clients)
            <span class="with-action">
              <input id="baseURL" readonly>
              <button id="copyURL" type="button" class="icon" title="Copy base URL" aria-label="Copy base URL"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 2h9a3 3 0 0 1 3 3v9a1 1 0 0 1-2 0V5a1 1 0 0 0-1-1H9a1 1 0 0 1 0-2Z"/><path d="M6 6h9a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V9a3 3 0 0 1 3-3Zm0 2a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1H6Z"/></svg></button>
            </span>
          </label>
          <label>Client key (external clients)
            <span class="with-action">
              <input id="clientKey" readonly>
              <button id="copyKey" type="button" class="icon" title="Copy client key" aria-label="Copy client key"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 2h9a3 3 0 0 1 3 3v9a1 1 0 0 1-2 0V5a1 1 0 0 0-1-1H9a1 1 0 0 1 0-2Z"/><path d="M6 6h9a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V9a3 3 0 0 1 3-3Zm0 2a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1H6Z"/></svg></button>
            </span>
          </label>
        </div>
        <p class="muted">Anthropic: <code id="anthropicURL"></code> · Gemini: <code id="geminiURL"></code></p>
        <p class="muted">Keys are entered on the Config tab and never leave this machine.</p>
      </section>
    </div>

    <div id="paneConfig" class="hidden" role="tabpanel" aria-labelledby="tabConfig">
      <section class="card">
        <h2>Keys</h2>
        <p class="muted">One list, tried top to bottom. Drag a row or use the arrows to reorder.</p>
        <ul id="keyList" class="keylist"></ul>
        <form id="addForm" class="addrow">
          <select id="platform" aria-label="Endpoint">
            <option value="opencode">opencode.ai</option>
            <option value="commandcode">commandcode.ai</option>
          </select>
          <input id="label" maxlength="80" placeholder="Label" aria-label="Label">
          <input id="workspace" maxlength="128" placeholder="Workspace ID (optional)" aria-label="Workspace ID">
          <span class="with-action">
            <input id="key" type="password" maxlength="512" autocomplete="off" placeholder="API key" aria-label="API key" required>
            <button id="showKey" type="button" class="icon" title="Show key" aria-label="Show key" aria-pressed="false">
              <svg class="eye-on" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5c-5 0-9 4.5-9 7s4 7 9 7 9-4.5 9-7-4-7-9-7Zm0 12a5 5 0 1 1 0-10 5 5 0 0 1 0 10Zm0-2.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z"/></svg>
              <svg class="eye-off hidden" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.3 2 2 3.3l3.2 3.2C3.6 7.8 2.5 9.4 2 10.5v.1c1 2.4 4.9 6.4 10 6.4 1.6 0 3.1-.4 4.4-1l3.3 3.3 1.3-1.3L3.3 2Zm8.7 13a4.5 4.5 0 0 1-4.4-5.4l1.7 1.7a2.5 2.5 0 0 0 3 3l1.7 1.7c-.6.2-1.3.3-2 .3Z"/><path d="M22 10.6c-.7-1.7-2-3.4-3.8-4.6l-1.5 1.5c1.4.9 2.5 2.1 3.1 3-.5 1-2 3-4.1 3.9l1.5 1.5c2.2-1.2 3.9-3.1 4.8-5.1v-.2Z"/></svg>
            </button>
          </span>
          <button type="submit" class="addkey" title="Add key" aria-label="Add key"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6V5Z"/></svg></button>
        </form>
      </section>

      <section class="card">
        <h2>Models</h2>
        <p class="muted">
          OpenCode sees three models: <code>haiku</code>, <code>sonnet</code> and <code>opus</code>,
          each with <code>low</code>, <code>medium</code> and <code>high</code>. Every cell picks the
          upstream model <em>and</em> the effort that model receives, because each model accepts a
          different set. A tier uses its opencode.ai model first and switches to the mapped
          commandcode.ai model only when that pool has no usable key. Leave a model empty to disable
          that path.
        </p>
        <div class="table-wrap">
          <table id="tiers">
            <thead>
              <tr>
                <th>Tier</th><th>Strength</th>
                <th>opencode.ai model</th><th>Effort</th>
                <th>commandcode.ai model</th><th>Effort</th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
        <p class="muted" id="tiersMeta"></p>
      </section>

      <section class="card">
        <h2>Storage</h2>
        <p class="path" id="storeInfo"></p>
        <button type="button" id="retryStore" class="secondary hidden">Retry opening store</button>
      </section>
    </div>

    <p id="message" class="message" aria-live="polite"></p>
  </main>
  <script src="/app.js"></script>
</body>
</html>`
