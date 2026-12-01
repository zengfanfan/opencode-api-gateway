# opencode-api-gateway

Local OpenCode plugin that exposes one OpenAI/Anthropic/Google-compatible endpoint and pools
multiple OpenCode and CommandCode API keys behind it. Keys are entered only in the gateway
page; the plugin does not read `opencode-go`, Console, or OAuth credentials.

- Default URL: `http://127.0.0.1:19891`
- Management page: `http://127.0.0.1:19891/`
- Data file: `~/.config/opencode/data/opencode-api-gateway/api-gateway.json`
- Upstreams: OpenCode (`opencode.ai`) and CommandCode (`api.commandcode.ai`)

## This copy is the running one

`~/.config/opencode/plugins/opencode-api-gateway` is what OpenCode loads. It is the source of
truth for behaviour: after editing anywhere else, copy `src/` here and restart the service, then
confirm the gateway answers on the port before believing a change took effect.

Do not push this plugin to a remote. Two tests import sibling packages from the development
monorepo (`@opencode/plugin`, `../../../ai/src/...`) and cannot run from here; the monorepo copy
is where the full suite runs. Keep development commits local.


## Install

Install this directory as an OpenCode plugin (Git URL or a local plugin copy). The package is
not bundled with OpenCode and is not loaded automatically. Dependencies are provided by the
host runtime; do not copy `node_modules` into the installed plugin.

Optional plugin options:

```jsonc
{
  "plugins": [
    {
      // Package name, or the absolute local plugin directory.
      "package": "opencode-api-gateway",
      "options": {
        // The real kill switch: false starts nothing at all.
        "enabled": true,
        "port": 19891,
        "dataFile": "~/.config/opencode/data/opencode-api-gateway/api-gateway.json",
        "maxInflight": 3,
        "hedgeDelayMs": 5000,
        "attemptTimeoutMs": 30000,
        "reasoningBudgetMs": 90000,
        "globalDeadlineMs": 240000,
        "postCommitIdleTimeoutMs": 870000
      }
    }
  ]
}
```

Invalid values fall back to the defaults. `maxInflight` is clamped to 1..5; 20 keys with
`maxInflight` 1 or 2 and a 90s reasoning budget fall back to 3 so every key can still be tried
inside the 660s hard limit. The limit is per upstream: up to 20 OpenCode keys and 20 CommandCode keys.

## Use

1. Open the page and add one or more keys. Keys form one list in the order you arrange them; the
   page never asks you to group them, and the platform is an internal detail.
2. Pick one of the three tiers in OpenCode: `opencode-api-gateway/opus`, `sonnet` or `haiku`.
   Each tier offers the strengths `low`, `medium` and `high`.
3. Every cell picks the OpenCode model **and** the effort that model receives, plus the same
   pair for CommandCode. Models advertise different effort sets (`low/high/max`,
   `low/medium/high`, only `high`, or none at all), so the effort is stored per cell and the page
   only offers what the chosen model accepts. The gateway uses the OpenCode model first and switches to
   the CommandCode model only when the OpenCode pool has no usable key. Leave a model empty to disable
   that path; with both empty the tier is not offered.
4. External clients can use the base URLs and client key shown on the page. The model name
   decides the upstream, so OpenCode and CommandCode share one URL set:
   - OpenAI: `http://127.0.0.1:19891/v1`
   - Anthropic: `http://127.0.0.1:19891/anthropic/v1`
   - Gemini: `http://127.0.0.1:19891/google/v1beta`

OpenCode never sends the variant name, only the chosen variant's settings, which arrive as
`reasoning_effort`. That value tells the gateway which strength the user picked; the gateway then
sends the effort stored in that cell, and drops `reasoning_effort` entirely when the cell's model
takes none. External clients must send the model as `opus` (or `opus#high`, `opus-high`) and put
the strength in `reasoning_effort`.

Authentication accepts `Authorization: Bearer <clientKey>`, `x-api-key: <clientKey>`, or
`x-goog-api-key: <clientKey>` depending on the protocol. The client key is not an upstream key
and is never placed in provider settings. CommandCode always receives `Authorization: Bearer`.

OpenCode sends `x-opencode-session` automatically. External clients should send a stable
`x-opencode-session` (or `x-opencode-session-id`, which the gateway maps) to keep OpenCode cache
affinity. If both are missing the gateway generates a fresh id for OpenCode requests;
CommandCode requests are never given this header.

CommandCode models are discovered from the public
`https://api.commandcode.ai/provider/v1/models` list and cached for one hour. Models whose only
supported endpoint is `/responses` are skipped.

## Behaviour and limits

- **One key list, two internal pools.** The page shows one ordered list. Internally the keys are
  still split by platform so a OpenCode model only uses OpenCode keys and a CommandCode model only uses
  CommandCode keys. The tier mapping is what moves a request from one pool to the other, and only
  when the OpenCode pool has no usable key.
- **Turning it off is a real kill switch.** Set `"enabled": false` in the plugin options (below)
  and restart nothing: the plugin starts no server, registers no model, and never contacts an
  upstream. Keys and the tier table stay on disk. This is the same option list every OpenCode
  plugin takes; there is no separate switch inside the gateway page, because that page only exists
  while the gateway is running.
- **Quota is per account, not per key.** OpenCode keys in the same workspace see the same quota, and
  CommandCode keys on the same account see the same 5-hour, weekly and monthly figures. Adding a
  key of the same account does not add quota; the page shows each key with its account's numbers.
  The three headline bars average every key on both platforms, each window on its own, so a key
  with no data for a window is left out instead of counted as zero.
- **CommandCode usage comes from its own CLI routes.** The gateway reads the same `/alpha/*`
  endpoints the official CLI uses for its `/usage` screen, authenticated by the key you add. Those
  routes are not in the public docs; if they change, the page says usage is unavailable instead of
  guessing, and key status still comes from real inference requests. A failed usage read never
  disables a key. CommandCode model costs are shown as 0 in OpenCode.
- **Failover stops at the first visible content.** The gateway buffers reasoning/thinking and
  switches keys before visible text or a side-effect event. After content starts, it never retries
  or fabricates a continuation.
- **Hedged requests cost more.** The default allows up to 3 candidates in flight; worst case can
  spend roughly 3x tokens. Raise `hedgeDelayMs` or lower `maxInflight` to trade latency for cost.
- **Side-effect tools run serially.** Web search, code interpreter, MCP and similar provider tools
  force `concurrency=1` so two keys cannot repeat the side effect. These requests can take much
  longer; with 20 keys the per-candidate budget is compressed to about 32.75s.
- **Worst-case startup time.** With defaults, 20 keys start in about 185s without reasoning and
  about 545s when every key spends the full 90s reasoning budget. The safe bound is 645s.
  This applies per upstream pool.
- **`generate.*` is not supported.** Experimental generation paths do not go through the HTTP
  hook, so they see the placeholder and get a clear 401. Use another provider for them.
- **One local hop only.** Requests go OpenCode -> local gateway -> the selected upstream; there is
  no LAN exposure.
- **Port conflicts.** If the port is held by another process the plugin fails to start. If it is
  held by a compatible gateway with the same client key and data file, the plugin reuses it and
  watches for takeover.
- **Data file v2.** Existing v1 files are upgraded in memory and written as v2 on the next change.
  Downgrading to a v0.18 build is not supported: it treats a v2 file as corrupt. Back up the data
  file before upgrading.

## Security

- Keys are stored in plain text in the data file. The gateway only listens on `127.0.0.1`.
- The data file is created with mode `0600` where the platform supports it. Windows relies on the
  user-profile ACL.
- Never share the data file, the page, or the client key. `/admin/config` intentionally returns
  the client key for local page use; a local process running as the same user can read it.
- All routes reject foreign `Host`/`Origin` and browser cross-site requests. Only a top-level
  navigation to `/` is allowed from another site.
- Never delete `<dataFile>.lock.db` while a gateway or OpenCode process is running. To reset the
  store, stop every gateway/OpenCode process, then delete the data file, `<dataFile>.lock.db`,
  `<dataFile>.initialized`, and `<dataFile>.initializing`.
- If the lock DB is corrupt or has stale `-wal`/`-shm` side files, stop all processes and delete
  the lock DB and its side files. The data file is preserved.

## Development

Run from this package directory:

```powershell
bun.cmd test
bun.cmd check --no-script
bun.cmd script/e2e-postcommit.ts
```

`e2e-postcommit.ts` starts a real OpenCode server and a fake upstream in isolated temp
directories. It needs network access to load models.dev metadata and takes about 30 seconds.

The design and review record are in `docs/plan.md`, `docs/upstreams-v2.md`, and
`docs/review-log.md`. The implementation contract is `docs/implementation-contract.md`.
