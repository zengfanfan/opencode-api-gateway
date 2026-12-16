# OpenCode API Gateway

OpenCode loads this local plugin from its global plugins directory. Open
[the dashboard](http://127.0.0.1:19891/) and use **Config** to add OpenCode Go
and CommandCode keys, reorder them, and choose models. **Home** shows the client
key, local URLs, account plans and usage. The upstream keys are write-only
in the UI. Leave a replacement key blank to keep the existing one.

## Connecting

OpenCode registers the provider `opencode-api-gateway` automatically. Choose
`haiku`, `sonnet` or `opus` and a low, medium or high variant. Each of the nine
choices maps separately to a model and an optional effort on each platform.
A blank model disables that platform for that choice. Display names can be
edited in Config. Client model IDs stay fixed.

External clients use the client key from Home. The default origin is
`http://127.0.0.1:19891`. Use Bearer authentication or the protocol's API-key header.

| Method | Path | Purpose |
| --- | --- | --- |
| POST | /v1/chat/completions | Chat Completions |
| POST | /v1/responses | Responses |
| POST | /anthropic/v1/messages | Anthropic Messages |
| GET | /v1/models or /anthropic/v1/models | Tier list, append /{id} for detail |
| GET | /usage | Combined and per-key usage |
| GET | /health | Listener and storage status |

Use `opus#high` or `opus-high` to select a strength explicitly. For a bare tier,
the OpenCode variant signals `low`, `high`, `max` select low, medium, high
respectively. The default is medium. Google models are available through
protocol translation at the three public inference endpoints.

## Routing and usage

The first eligible OpenCode key is preferred, with session affinity and a
configurable headroom margin. CommandCode is the fallback for the selected
mapping. Provider-side tools run serially. For ordinary requests the gateway
can start another candidate while waiting for visible output. Concurrent
attempts can incur charges on more than one key. After output starts, a
disconnection ends the response without replaying the request.

Each period averages the valid keys that reported it. Two keys on one account
share quota. CommandCode usage is informational. Missing CommandCode reset
times display the full period (5h, 7d, 30d). OpenCode plan information comes
from the billing source in inference responses. An eligible paid model can
receive a one-output-token probe when a key is added, replaced or idle.
The dashboard receives changes over server-sent events.

## Local configuration

The host's plugin settings control activation. Use the standard OpenCode
plugin entry to override defaults when needed:

```json
{
  "plugins": [{
    "package": "./plugins/opencode-api-gateway",
    "options": {
      "port": 19891,
      "dataFile": "~/.config/opencode/data/opencode-api-gateway/api-gateway.json",
      "pollSeconds": 60,
      "headroomPercent": 2,
      "maxInflight": 3,
      "hedgeDelayMs": 5000,
      "attemptTimeoutMs": 30000,
      "reasoningBudgetMs": 90000,
      "globalDeadlineMs": 645000,
      "postCommitIdleTimeoutMs": 870000,
      "maxPrecommitBytes": 1048576
    }
  }]
}
```

The startup deadline accommodates up to 20 keys per platform within 660 seconds
per pool. The local administration endpoints trust processes on this machine.
The JSON data file contains credentials in plaintext. Keep it private.
Versions 1–4 are read in memory and edits persist version 4. If the file is
corrupt or missing after initialization, restore a known good copy and use
Retry. The sibling SQLite file coordinates writers and polling ownership.

## Verification

Run in this package using Git Bash on Windows. Replace CHECKOUT with the
absolute OpenCode checkout directory. The integration scripts use synthetic
credentials, isolated storage and simulated upstream responses.

```sh
bun test
bun run typecheck
bun test/client/sdk.mjs CHECKOUT
bun test/client/browser.mjs CHECKOUT
bun script/e2e-normalize.ts CHECKOUT
bun script/e2e-postcommit.ts CHECKOUT
```
