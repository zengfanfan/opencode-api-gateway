# 多上游支持：OpenCode Go + Command Code

- 版本：v0.21（在 v0.20 基础上修订对外 URL 与 key 列表；其余条款不变）
- 状态：已按 v0.21 实施
- 目标：一个本地网关、一个 client key、一个 provider，同时使用 OpenCode Go 和 Command Code 两套订阅。

## 0.1 v0.21 修订：对外只有一个 URL 组、一个 key 列表

v0.20 把 Go 与 Command Code 暴露成 `/inference/go/...` 和 `/inference/cc/...` 两组 URL，
并让 `/usage` 返回 `upstreams.{go,cc}` 两套列表。这要求用户按上游记住不同地址，
不符合“一个本地 provider、一个端口”的直觉。v0.21 改为：

| 项目 | v0.20 | v0.21 |
| --- | --- | --- |
| 公开 URL | Go 与 cc 各一组 `/inference/{go,cc}/...` | 统一 `/v1`、`/anthropic/v1`、`/google/v1beta` |
| 上游判定 | 由 URL 前缀决定 | 由请求体 `model` 决定：`cc-*` 走 cc，其余走 go |
| `/admin/config.baseURLs` | `{go:{...},cc:{...}}` | `{openai,anthropic,gemini}`，不再分上游 |
| `/usage` | `upstreams.{go,cc}` 两套 | 单个 `keys[]`，每项带 `upstream`；`combined.{go,cc}` 为汇总 |
| 页面 key 列表 | Go、cc 两个区块 | 一个列表，用平台字段区分 |
| 新增 key | 两个独立表单/按钮 | 一个表单，先选平台 |

`/inference/go/*` 与 `/inference/cc/*` 仍作为兼容别名保留，行为不变；页面与 README 只展示
统一 URL。`cc-` 模型在统一 URL 上由网关把请求体 `model` 还原为上游原始 id。

## 0. 对 plan.md v0.18 的取代关系

`docs/plan.md` 仍是 Go 单上游部分的设计依据；下列条目被本文件取代，实施与验收以本文件为准：

| plan.md 条目 | v0.18 | v0.20 |
| --- | --- | --- |
| R3 / R6 / C41 / AC19 | 全局最多 20 把 key | 每个上游最多 20 把，总计最多 40 把 |
| R5（无 source 不注册） | 没有 `opencode-go` 就移除 provider | 只要 cc 目录非空仍然注册 provider |
| 5.3 / C42 / C45 / AC10 | DataFile v1 | DataFile v2，v1 自动升级 |
| 5.4 / C19 / C47 / C48 | 单 pool / 单 poller / 单上游生命周期 | 双 pool / 仅 Go poller / 全局 cc 目录 |
| R4 / N4 | 上游固定为 `https://opencode.ai`，allowlist 只有 Go | 两个固定 origin：`opencode.ai` 与 `api.commandcode.ai`；allowlist 按 upstream 分离 |
| 7.2 / C21 | `/usage` 顶层 `keys` + `combined` | `/usage.upstreams.{go,cc}` |
| 7.3 / C51 | `baseURLs.{openai,anthropic,gemini}` | `baseURLs.{go:{...},cc:{...}}` |
| C13 | 认证头只按 protocol | 认证头按 upstream + protocol |
| C14 | 单池 deadline | 每个上游独立按本池 key 数计算 |
| C39 / C40 | 单一 Go 模型的 provider 注册/跳过 | 规则保留；cc 模型按 2.7 额外处理 |
| C50 / C52 | 单上游生命周期 | 增加目录生命周期与清理门禁 |
| AC4 | 模型只来自 `opencode-go` | Go + cc 两类模型 |
| AC1 / AC9 | 单上游页面与 `/usage` | 双上游页面与分池 `/usage` |
| AC26 | 生命周期/重试契约 | 保持原契约，并叠加 catalog 清理门禁 |

`docs/implementation-contract.md` 的 C49-C52 继续有效，但涉及 provider 注册、`/usage` 形状、
key 上限和生命周期的部分按上表调整。

## 1. 需求

### 1.1 背景

`opencode-api-gateway` 当前只代理 `https://opencode.ai/inference/go/*`，key 池只有一组。
Command Code 的 GOAT 计划提供 OpenAI/Anthropic 兼容的 Provider API
（`https://api.commandcode.ai/provider/v1`），用户可以用自己的 API key 调用。

用户希望两套计划同时可用，而不是二选一。

### 1.2 功能需求

- R1 网关同时支持两个上游：`go`（OpenCode Go）和 `cc`（Command Code）。
- R2 每个上游有独立的 key 池（各自最多 20 把）、独立冷却和故障切换。
  key 永远不跨上游混用：cc key 绝不发到 `opencode.ai`，Go key 也绝不发到 `api.commandcode.ai`。
  页面只显示一条按用户意愿排序的 key 列表，平台是内部字段，不要求用户分组。
- R3 仍然只有一个本地 provider `opencode-api-gateway`、一个 client key、一个端口。
- R4 对外只暴露三个模型：`opus`、`sonnet`、`haiku`，每个模型有 `low`、`medium`、`high`
  三档强度。九宫格每格配置「Go 模型 + CC 模型」，实际上游模型 id 只写进发往上游的请求体，
  不出现在 OpenCode 的选择器里。
- R4a 强度按位置映射，不按上游档位名：`low`→`low`、`medium`→`high`、`high`→`max`，
  唯一映射表在 `src/tiers.ts`。
  OpenCode 不发送 variant 名字，只把 variant 的 settings 翻译成请求体里的 `reasoning_effort`；
  网关据此反推强度，因此 variant 必须携带 effort，读 `opus#high` 只是外部客户端的补充写法。
- R5 Command Code 模型的端点选择规则见 2.7，按 `supported_endpoints` 与
  `claude-*` 规则确定，不靠猜测。
- R6 Command Code 的模型目录从公开的 `GET https://api.commandcode.ai/provider/v1/models`
  获取，进程内缓存 1 小时，每小时刷新一次；获取失败时保留旧缓存。
- R7 Command Code 的额度来自官方 CLI 自身使用的账号接口（`/alpha/billing/credits` 的
  5 小时与每周窗口、`/alpha/billing/subscriptions` 的套餐与计费周期、`/alpha/usage/summary`
  的周期花费），用用户填的同一把 key 鉴权。这些接口不在公开文档中，因此：
  - 任一窗口读不到时该窗口显示“无数据”，不得由请求次数或金额反推伪造百分比；
  - 用量读取失败只影响显示，绝不改变 key 的可用状态；连续失败后该 key 暂停轮询 10 分钟；
  - 同账号的多把 key 窗口额度相同，页面必须如实呈现“按账号共享”，不得暗示可叠加。
- R8 旧版 v1/v2 数据文件必须无损迁移到 v3：原有 key 全部保留，且自动归入正确的上游。
  v2 文件缺少或写错 `upstream` 时必须 fail closed，不能猜测成 `go`。v1/v2 迁移后
  `enabled` 默认为 true、`tiers` 使用出货默认九格。
- R9 现有 Go 行为、安全边界、真实 OpenCode e2e 必须保持通过。
- R10 一个 tier 的一格先走 Go；仅当该格 Go 池没有可用 key（全部被限流/失效/未配置）时，
  才回退到该格映射的 CC 模型。没有配 CC 映射就只走 Go，绝不借用另一格的映射。
- R11 `OPENCODE_DISABLE_FREE_MODELS` 只过滤 Go 免费模型；cc 模型不受影响。
- R12 页面提供运行时开关：关闭后所有网关模型从选择器消失、代理请求返回 503、
  停止额度轮询，key 全部保留；开启后热生效，不需要重启 OpenCode。

### 1.3 非功能需求

- N1 新增/修改模块单文件不超过 600 行；`src` 下所有文件继续满足行数测试。
- N2 运行时只依赖 Bun/Node 内置模块和 `@opencode/plugin`，不新增依赖。
- N3 不把任何真实 key 写入日志、页面 JSON、错误信息或文档；
  上游错误 body 返回前必须脱敏。
- N4 上游地址固定，只有测试模式可以覆盖；用户不能通过请求参数指定任意上游或任意路径。
- N5 数据文件迁移必须幂等；只读打开 v1 不改写文件。

## 2. 设计

### 2.1 术语

| 术语 | 含义 |
| --- | --- |
| upstream | 上游订阅，`go` 或 `cc` |
| 本地路径 | 网关暴露的 `/inference/<upstream>/...` 路径 |
| 上游路径 | 发往真实上游的 path，例如 `/provider/v1/messages` |
| Route | 本地路径解析后的单一路由对象 |
| 模型目录 | Command Code 的 `/provider/v1/models` 返回的模型列表 |

### 2.2 数据模型 v2

```ts
type UpstreamID = "go" | "cc"

interface StoredKey {
  id: string
  label: string
  key: string
  upstream: UpstreamID
  workspaceID?: string   // 只有 go 使用
  createdAt: number
}

interface DataFile {
  version: 2
  clientKey: string
  keys: StoredKey[]
}
```

读取与迁移规则：

1. `version: 1`：每个 key 在内存中补 `upstream: "go"`，其余字段原样保留；
   下一次写入时持久化为 v2。只读打开不改写文件。
2. `version: 2`：每个 key 必须带合法的 `upstream`；缺失或未知值视为文件损坏，
   走现有 `backup-corrupt` 流程，不猜测、不静默归类。
3. `version` 不是 1 或 2：按损坏处理。
4. 读取阶段不执行“每上游 20 把”上限，保证旧文件里的 21+ 把 key 不被判损坏。
5. 读取阶段拒绝重复的 key id（整份文件按损坏处理）；
   重复的 key 字符串允许读入，但 `addKey` 拒绝新增重复。
6. v2 中 `upstream: "cc"` 的记录即使带 `workspaceID`，也在读取时丢弃该字段，
   保证 cc 永远不会携带 Go 的 workspace 身份。
7. `emptyData()` 返回 v2。
8. 降级不支持：旧版 v0.18 会把 v2 当损坏并备份后新建空文件；README 必须写明升级前备份。

`Store` 变化：

- `keys` 仍返回全部 key（兼容现有测试）；新增 `keysFor(upstream)`。
- `addKey({ upstream?: "go" | "cc", ... })`，`upstream` 缺省 `"go"`。
  - 重复 key 字符串：全局拒绝。
  - 上限：先检查 `keysFor(upstream).length >= 20`，再检查 `>= maxKeysForConfig`。
  - 默认 label：`Go #n` 或 `CC #n`。
  - cc 忽略 `workspaceID`。
- `reorderKeys(upstream, ids)`：`ids` 必须恰好是该上游当前全部 key；
  只把这些 id 在该上游占据的位置按新顺序置换，其他上游的位置不动。
  例：`[go1, cc1, go2, cc2]` 重排 go 为 `[go2, go1]` 得到 `[go2, cc1, go1, cc2]`。
- `snapshot().keys[]` 增加 `upstream`；`order` 是该 key 在所属上游内的下标。
- `StoreSnapshot.keysFor` 不新增；页面从 `/usage` 拿分池数据。

### 2.3 路由：单一 Route

新增 `src/routing.ts`，作为唯一路由来源：

```ts
interface Route {
  upstream: UpstreamID
  protocol: Protocol
  path: string      // 上游相对路径
  search: string
}

routeFor(localPath: string, search: string): Route | undefined
isProxyPath(localPath: string): boolean   // routeFor(...) !== undefined
authHeaders(upstream, protocol, key): Record<string, string>
```

路由表：

| 本地路径 | upstream | protocol | 上游路径 |
| --- | --- | --- | --- |
| `/inference/go/openai/v1/*` | go | openai | 原路径 |
| `/inference/go/anthropic/v1/*` | go | anthropic | 原路径 |
| `/inference/go/google/v1beta/*` | go | google | 原路径 |
| `/inference/go/v1/models` | go | openai | `/inference/go/openai/v1/models` |
| `/v1/*`、`/anthropic/v1/*`、`/google/v1beta/*` | go | 对应协议 | 映射到对应 Go 路径 |
| `/inference/cc/openai/v1/chat/completions` | cc | openai | `/provider/v1/chat/completions` |
| `/inference/cc/openai/v1/models` | cc | openai | `/provider/v1/models` |
| `/inference/cc/anthropic/v1/messages` | cc | anthropic | `/provider/v1/messages` |
| `/inference/cc/anthropic/v1/models` | cc | anthropic | `/provider/v1/models` |

- cc 只允许上表四个本地端点（对应上游三个真实端点），不做 `*` 通配；
  其他 `/inference/cc/*` 一律 404。
- 禁止跨协议配对，例如 `/inference/cc/anthropic/v1/chat/completions` 返回 404。
- `Gateway` 在**本地 pathname** 上调用一次 `routeFor`，把 `Route` 传给 proxy；
  proxy 和 buildUpstreamRequest 不再自行解析路径或二次重写。
- `client-key` 是唯一例外：`http.request` hook 拿不到 Gateway 的 `Route`，
  因此它自己也调用同一个 `routeFor(url.pathname, url.search)` 取得
  `{ upstream, protocol }`，再调用 `authHeaders(upstream, protocol, clientKey)`。
  这是同一个路由函数的第二次调用，不是第二套路由表。
- `protocolFor(localPath)` 保留为 `routeFor(localPath, "")?.protocol ?? "unknown"` 的兼容包装，
  只用于只读判断，不参与路由或白名单；代理主路径不再使用它。
- `openai` 协议同时覆盖 Chat Completions 与 Responses 的 SSE 形状；
  cc 本版本不暴露 `/responses`，只有 `/chat/completions`。

### 2.4 认证、会话头、org 头

认证头：

| upstream | protocol | 头 |
| --- | --- | --- |
| go | openai | `Authorization: Bearer <key>` |
| go | anthropic | `x-api-key: <key>` |
| go | google | `x-goog-api-key: <key>` |
| cc | openai | `Authorization: Bearer <key>` |
| cc | anthropic | `Authorization: Bearer <key>` |

- `authHeaders(upstream, protocol, key)` 是唯一实现；`client-key.ts` 和
  `buildUpstreamRequest` 共用。
- 注入前先删除客户端的 `authorization`、`x-api-key`、`x-goog-api-key`、`api-key`、
  `x-opencode-org-id`，避免客户端 key 或旧凭证泄漏到上游。
- `x-opencode-session`：只有 `go` 才注入（优先客户端原值，其次
  `x-opencode-session-id` / `x-session-id`，最后生成 UUID）。`cc` 不生成、不补值。
- `x-opencode-org-id`：只有 `go` 且 key 有 `workspaceID` 时，在 401/403 重试中携带。
  cc 永远不携带。
- client key hook 伪代码：

  ```ts
  const route = routeFor(url.pathname, url.search)
  if (!route) return
  for (const name of AUTH_HEADERS) headers.delete(name)
  for (const [name, value] of Object.entries(
    authHeaders(route.upstream, route.protocol, clientKey),
  )) headers.set(name, value)
  ```

  对 cc 的 `/messages` 注入 Bearer，而不是 `x-api-key`。

### 2.5 代理与双 key 池

- 每个 server state 持有 `pools: { go: Pool; cc: Pool }`。
- `ProxyDeps` 改为 `pools: Record<UpstreamID, Pool>`，不再有单数 `pool`。
- 代理入口：
  1. 校验 client key。
  2. 读取 body。
  3. `routeFor` 已在 Gateway 完成，proxy 直接用 `route`。
  4. `modelID = modelOf(text)`；`sessionKey = sessionOf(request)`。
  5. 只在 `pools[route.upstream]` 中 `select` / `candidates`。
  6. 对冲、绑定、冷却、失败重试都限制在该池内。
- `buildUpstreamRequest` 使用 `route.upstream` 的 origin 和 `route.path`。
- `applyStatus` / `networkCooldown` 作用于当前池。
- Go key 提交成功后调用 Go usage 的 `scheduleRefresh(key.id)`；
  cc 提交成功后不调用任何 usage poller。
- 无可用 key：503，消息写明上游，例如
  `No usable Command Code key. Open the gateway page to add one.`。
- 请求体不改写：cc 模型的 `model` 字段由 `Model.Info.modelID` 携带上游 id。

### 2.6 Command Code 模型目录

新增 `src/catalog.ts`：

```ts
interface CcModel {
  id: string
  name: string
  contextLength: number
  endpoints: string[]
  created: number
}
```

- `fetchCatalog(fetcher, signal)`：
  - URL 固定为 `${upstreamOrigin("cc")}/provider/v1/models`。
  - `redirect: "manual"`，3xx 视为失败。
  - 不携带任何认证头或 key。
  - 10 秒超时；流式读取上限 1 MiB。
  - 解析 `{ object: "list", data: [...] }`；只保留字段合法的项。
- `CcCatalog`：
  - `models`、`error`、`fetchedAt`。
  - `current()` 同步读取缓存。
  - `refresh()` 单飞；失败保留旧缓存，只更新 `error`。
  - `start(onUpdate)` / `stop()`：`start` 时立即刷新一次，之后每 1 小时刷新。
  - `stop` 必须 abort 在途请求；abort 后的结果不得触发 `onUpdate`。
  - `status()` 返回 `{ models, fetchedAt, error, stale }`，不返回 key。
- 所有权：进程级一份，挂在 `GlobalState`，由 `ensureRegistrations` 启动，
  在最后一个 registration 释放时停止。多个端口/多个 store 共享同一份公开目录。
  reuser 进程自己启动一份，各自独立抓取。
- 目录刷新成功后，只有同时满足
  `registrations 存在且 refs > 0`、`store.available`、`canRetryStore` 时才
  `reloadProvider`；否则丢弃结果。
- 刷新触发点：`start`、cc key 增删、`POST /admin/refresh`、每小时定时器。

### 2.7 端点选择与模型合成

对每个 `CcModel`：

1. `id` 为空、包含 `#`、或清洗后为空 → 跳过并记录 `skippedModels`。
2. 端点规则：
   - `claude-*` → Anthropic `/messages`。
   - 否则如果支持 `/chat/completions` → OpenAI chat。
   - 否则如果**只**支持 `/messages` → Anthropic `/messages`。
   - 否则（只有 `/responses` 或未知）→ 跳过并记录。
3. 本地 id：
   - `base = "cc-" + upstreamID.replace(/[^A-Za-z0-9._-]/g, "-")`
   - 与 Go 本地 id 或其他 cc 本地 id 冲突时，追加
     `"-" + sha256(upstreamID).slice(0, 8)`；仍冲突则跳过。
   - `id` 中不允许出现 `#`（`Model.Ref` 用 `#` 分隔 variant）。
4. `Model.Info`：
   - `id`：上面的本地 id
   - `modelID`：上游 id
   - `providerID`：`opencode-api-gateway`
   - `name`：上游 name
   - `type`：`"chat"`
   - `package`：anthropic → `@opencode/ai/providers/anthropic`；
     openai → `@opencode/ai/providers/openai-compatible`
   - `settings`：`{ baseURL, encoding: "none", provider: GATEWAY_ID }`
     - anthropic base：`http://127.0.0.1:<port>/inference/cc/anthropic/v1`
     - openai base：`http://127.0.0.1:<port>/inference/cc/openai/v1`
   - `capabilities`：`{ tools: true, input: ["text"], output: ["text"] }`
   - `variants`：`[]`
   - `cost`：`[{ input: 0, output: 0, cache: { read: 0, write: 0 } }]`
   - `limit`：`{ context: contextLength, output: min(32768, contextLength) }`
   - `status`：`"active"`，`enabled: true`
   - `time.released`：`created * 1000`，非法时用当前时间
5. 同一个 cc 上游 id 只合成一次；目录内重复 id 视为第一条，后续跳过并记录。

模型归属：cc 模型只出现在 cc 路径，Go 模型只出现在 Go 路径；
不维护 `modelID -> upstream` 的运行时映射，发错路径由上游返回 400。

### 2.8 Provider 构造与 overlay 下放

有 Go source 时：

- Go 模型沿用现有复制、清洗、baseURL 映射逻辑。
- 把 source provider 级的 `compatibility`、`headers`、`body`、
  `settings.compaction`、`settings.cache` **下放到每个 Go 模型**：
  - `compatibility = { ...provider.compatibility, ...model.compatibility }`
  - `headers = mergeHeaders(provider.headers, model.headers)`（大小写不敏感，模型优先）
  - `body = mergeOverlay(provider.body, model.body)`（递归，模型优先）
  - `settings.compaction = mergeOverlay(provider.settings.compaction, model.settings.compaction)`
  - `settings.cache = mergeOverlay(provider.settings.cache, model.settings.cache)`
    （递归深合并，与 core 的 `mergeOverlay` 语义一致；不能用 `??=`，
    model 只覆盖部分字段时不能丢掉 provider 的其余字段）
- 然后 provider 级的 `compatibility`、`headers`、`body`、`compaction`、`cache` 清空，
  只保留 `apiKey`、`headerTimeout`、`chunkTimeout`、`encoding`、`baseURL`。
  这样 cc 模型不会继承 Go 的 header/body/兼容标志，Go 模型的有效值保持不变。

无 Go source 时，provider 模板：

```ts
{
  id: GATEWAY_ID,
  name: GATEWAY_NAME,
  activation: "enabled",
  package: "@opencode/ai/providers/openai-compatible",
  settings: {
    apiKey: GATEWAY_ID,
    headerTimeout: 690_000,
    chunkTimeout: 900_000,
    encoding: "none",
    baseURL: <cc openai 本地 base>,
  },
  headers: {},
  body: {},
}
```

注册条件：

- Go 模型存在，或 cc 目录非空**且至少有一把 cc key** → 注册。
- 没有任何 cc key 时不展示 cc 模型，避免在模型列表里出现 100+ 个不可用模型。
- 两者都没有 → 移除 provider，`error = "No chat models available"`。
- `sourceFound` 只表示 `opencode-go` 是否存在；无 source 但 cc 非空时
  `registered = true`、`error = null`。
- `OPENCODE_DISABLE_FREE_MODELS` 只作用于 Go 模型循环；cc 模型始终参与。
- `ProviderStatus` 增加 `catalog: { models, fetchedAt, error, stale }`。

### 2.9 接口契约

`GET /usage`：

```json
{
  "updatedAt": 1795846657036,
  "upstreams": {
    "go": {
      "label": "OpenCode Go",
      "keys": [
        {
          "id": "key_...", "label": "Go #1", "masked": "oc_s••••wKxl",
          "upstream": "go", "order": 0, "status": "ok",
          "workspaceID": null,
          "usage": { "rolling": {...}, "weekly": {...}, "monthly": {...} },
          "error": null, "lastUsedAt": 1795846657036
        }
      ],
      "combined": { "keys": 1, "total": 1, "available": 1, "unknown": 0,
                    "rolling": {...}, "weekly": {...}, "monthly": {...} }
    },
    "cc": {
      "label": "Command Code",
      "keys": [
        { "id": "key_...", "label": "CC #1", "masked": "cmd_••••",
          "upstream": "cc", "order": 0, "status": "unknown",
          "workspaceID": null, "usage": null, "error": null, "lastUsedAt": null }
      ],
      "combined": { "keys": 0, "total": 1, "available": 1, "unknown": 1,
                    "rolling": null, "weekly": null, "monthly": null }
    }
  }
}
```

- `combined` 直接使用 `Pool.aggregate()`；cc 的 `keys` 为 0（没有用量数据），
  `unknown = total`。
- `status` 是读取时计算的有效状态（见 2.13），不是过期的 `lastStatus`。
- `order` 是所属上游内的下标。

`GET /health`：

```json
{
  "ok": true, "service": "opencode-api-gateway", "version": "0.1.0",
  "port": 19891,
  "keys": 3, "available": 3,
  "updatedAt": 0, "initializing": false,
  "clientKeyHash": "...", "dataFileHash": "...",
  "store": { ... },
  "upstreams": {
    "go": { "keys": 2, "available": 2, "usage": true },
    "cc": { "keys": 1, "available": 1, "usage": false }
  },
  "provider": {
    "sourceFound": true, "registered": true, "error": null,
    "skippedModels": [],
    "catalog": { "models": 105, "fetchedAt": 0, "error": null, "stale": false }
  }
}
```

- `keys`/`available` 是两个池的总数，语义在 README 写明。
- `provider` 沿用现有字段，并增加 `catalog`。

`GET /admin/config`：

```json
{
  "version": "0.1.0", "port": 19891,
  "dataFile": "...", "dataFileHash": "...",
  "clientKey": "sk-gateway-...", "clientKeySource": "file",
  "baseURLs": {
    "go": {
      "openai": "http://127.0.0.1:19891/inference/go/openai/v1",
      "anthropic": "http://127.0.0.1:19891/inference/go/anthropic/v1",
      "gemini": "http://127.0.0.1:19891/inference/go/google/v1beta"
    },
    "cc": {
      "openai": "http://127.0.0.1:19891/inference/cc/openai/v1",
      "anthropic": "http://127.0.0.1:19891/inference/cc/anthropic/v1"
    }
  },
  "providerID": "opencode-api-gateway",
  "store": { ... }, "provider": { ... },
  "gateway": {
    "...": "现有字段",
    "effective": {
      "maxInflight": 3,
      "perCandidateMs": 90000,
      "maxKeysForConfig": 7,
      "maxKeysPerUpstream": 20,
      "requiredAllKeysMs": { "go": 190000, "cc": 190000 }
    }
  }
}
```

`POST /admin/keys`：body 增加 `upstream`，缺省 `"go"`；cc 的 `workspaceID` 忽略。

`POST /admin/keys/order`：body 改为 `{ upstream, ids }`，`upstream` 缺省 `"go"`。

`POST /admin/refresh`：刷新 Go usage 和 cc 目录；
返回 `{ ok: true, updatedAt, catalog: {...} }`。Go usage 超时仍返回 504。

### 2.10 Dashboard

- Connect：显示 Go OpenAI base、cc OpenAI base、client key；仍只有一个 client key。
- Quota：只展示 Go 的 rolling/weekly/monthly 汇总。
- Keys：拆成 "OpenCode Go" 和 "Command Code" 两个区块，各自列表、添加表单、
  上下移动、删除。
- cc 区块固定说明：上游不提供百分比，状态来自真实请求；`usage: null` 不画进度条。
- 添加 body 带 `upstream`；排序 body 带 `{ upstream, ids }`。
- Storage / Provider 区块保留；Provider 增加 cc 目录模型数、刷新时间、错误。

### 2.11 生命周期

- `ServerState`：`pools: Record<UpstreamID, Pool>`、`poller: UsagePoller`（仅 Go）。
- `UsagePoller` 只接收 `store.keysFor("go")`；`refreshAll` 和 `scheduleRefresh`
  都必须先确认 key 属于 Go。
- `ensurePoller` 绑定 `owner.pools.go`；cc 没有 poller。
- `startStoreSync`：对两个池分别 `sync(store.keysFor(id))`。
- `createProxy` / `createAdmin` 接收两个池。
- Admin 的 `/usage`、`POST /admin/keys`、`DELETE /admin/keys/:id`、
  `POST /admin/keys/order` 只同步所属上游：
  `pools[upstream].sync(store.keysFor(upstream))`；`/usage` 分别同步两个池。
  生产代码禁止把 `store.keys` 传给 `Pool.sync`、`UsagePoller` 或任何按池逻辑；
  `store.keys` 只用于测试和总数展示。
- `GlobalState` 增加进程级 `catalog?: CcCatalog`；
  `ensureRegistrations` 启动，最后一个 registration 释放时停止。
- `cleanup` / `finalizeServer` / `resetLifecycleForTests`：
  停止 catalog 定时器、abort 在途请求、清空 catalog 引用。
- `reloadProvider` 的 debounce 保持；catalog 回调必须过 2.6 的门禁。
- 端口复用/watchdog 逻辑不变；探针只比对 clientKeyHash/dataFileHash。

### 2.12 安全

- 上游 origin 只有两个固定值；测试覆盖必须同时满足 `OPENCODE_API_GATEWAY_TEST=1`。
  两个测试变量：`OPENCODE_API_GATEWAY_TEST_UPSTREAM`（go）、
  `OPENCODE_API_GATEWAY_TEST_UPSTREAM_CC`（cc）。
- `routeFor` 是唯一路由来源；不使用请求 host、query、header 决定上游。
- cc 端点精确白名单：上游 `/chat/completions`、`/messages`、`/models`；
  其他路径 404，不做通配代理。
- 继续过滤 query 里的 `key` / `api_key`。
- 错误脱敏：
  - `terminal` 错误 body 返回前调用 `redactBytes`。
  - secrets 包括：当前使用的 key、当前池全部 key、client key。
  - `redact.ts` 增加正则兜底：`oc_sk_[A-Za-z0-9_-]+`、
    `Bearer\s+[A-Za-z0-9._\-]+`、`sk-[A-Za-z0-9_-]{12,}`。
  - 能 JSON 解析时递归替换字符串值；否则按文本替换。
  - 日志同样脱敏；不得输出 key。
- cc key 的 `workspaceID` 在 store 层丢弃；代理层再加 `upstream === "go"` 门禁。

### 2.13 状态与错误映射

- `Pool.views()` 和 `aggregate()` 在读取时计算有效状态：
  - `invalidUntil > now` → `invalid`
  - `noGoUntil > now` → `no-go`
  - `cooldownUntil > now` → `lastStatus === "limited" ? "limited" : "error"`
  - 否则有 usage → 按 meters 重算；没有 usage → `unknown`
- 这样 cc 的 429/5xx/401 冷却到期后，页面自动恢复，不依赖 Go poller。
- HTTP 状态映射沿用现有 `applyStatus`：

| 状态 | 动作 |
| --- | --- |
| 401 | 该 key `invalid` 300 秒 |
| 402 | 该 key `no-go` 60 秒 |
| 403 / 404（真实模型 id） | 该模型冷却 600 秒 |
| 408 / 409 / 425 / 5xx | 该 key 瞬时冷却 30 秒 |
| 429 | 该 key 限流，按 `Retry-After` 或 60 秒 |

- Command Code 的 403 `upgrade_required` 走模型冷却，不判死整个 key。
- HTTP 状态由 `applyStatus` 处理；2xx 流内/非流式 JSON 错误仍沿用现有
  R7/C38 逻辑：从 `error.status` / `error.code` / `error.type` 提取状态
  （含现有字符串表），再交给同一个 `applyStatus`。cc 的 openai/anthropic
  2xx 错误事件也必须走这条路径。

## 3. 实施计划

- P0 文档：更新 plan.md 顶部指向本文件，标注取代关系；更新 README 的双上游说明。
- P1 store v2：数据模型、迁移、`keysFor`、按上游增删排序、v2 fail-closed；
  补迁移/边界/幂等测试。
- P2 routing：`routing.ts`、`routeFor`、`isProxyPath`、`authHeaders`、
  `protocolFor` 包装；补路由、认证头、安全测试。
- P3 proxy/pool：双 Pool、Route 单一数据流、上游 origin/path、Go-only session/org 头、
  提交后只刷新 Go usage；补 cc 代理与隔离测试。
- P4 catalog/provider：目录抓取与缓存、端点选择、模型合成、overlay 下放、
  无 source 注册；补 provider/catalog 测试。
- P5 admin/dashboard：三个接口新形状、双区块页面；补接口和页面测试。
- P6 lifecycle：双 pool、Go poller、catalog 生命周期、清理门禁；
  跑 Go e2e 回归和 cc mock e2e。
- P7 安装验收：复制到全局插件目录，用户重启 Desktop，人工验收两套模型。
- 每个阶段完成即跑 `bun.cmd test` 和 `bun.cmd check --no-script`，阶段结束提交一次。

## 4. 验收标准

### 4.1 数据与隔离

- AC1 v1→v2：迁移前后 key 的 `id/label/key/workspaceID/created` 完全一致；
  只读打开不写文件（字节不变）；写入后 `version = 2`；重复打开幂等。
- AC2 v1 文件有 21 把 key 仍可读取；重复 id 按损坏处理；v2 缺 `upstream`
  或未知 `upstream` 按损坏处理；cc 记录的 `workspaceID` 被丢弃。
- AC3 每上游上限：单池第 21 把返回 400；`maxKeysForConfig` 也按单池计算；
  另一池不受影响；40 把总数可存在。
- AC4 交错排序：`[go1, cc1, go2, cc2]` 重排 go 为 `[go2, go1]` 得到
  `[go2, cc1, go1, cc2]`。
- AC5 真实请求级隔离：抓取 Go/cc 上游请求，断言 cc 请求不含任何 Go key，
  Go 请求不含任何 cc key；Go usage fetcher 一次都不能收到 cc key。
  从页面添加/删除/排序 cc key 后，Go pool 的 `list()` 不含 cc key；
  `/usage` 的 go/cc 区块互不串。

### 4.2 路由与认证

- AC6 认证头矩阵：go openai/anthropic/google、cc openai/anthropic 五组分别正确，
  且不出现多余认证头。
- AC7 cc 的 `/messages` 使用 `Authorization: Bearer`；`/chat/completions` 同理。
- AC8 cc 不生成 `x-opencode-session`、不带 `x-opencode-org-id`；
  Go 保持现有行为。
- AC9 cc 只允许四个本地端点：openai `/chat/completions`、openai `/models`、
  anthropic `/messages`、anthropic `/models`；
  其他 `/inference/cc/*` 和跨协议配对返回 404；路径穿越/编码攻击仍被拒绝。
- AC10 旧别名 `/v1/*`、`/anthropic/v1/*`、`/google/v1beta/*` 仍映射到 Go。

### 4.3 代理与模型

- AC11 `/inference/cc/openai/v1/chat/completions` 发往
  `https://api.commandcode.ai/provider/v1/chat/completions`；body 的 `model`
  保持上游 id。
- AC12 `/inference/cc/anthropic/v1/messages` 发往 `/provider/v1/messages`。
- AC13 Go 三条路径、别名、真实 OpenCode e2e 全部保持通过。
- AC14 provider 同时包含 Go 和 cc 模型；cc 本地 id 有 `cc-` 前缀，
  `modelID` 是上游 id，baseURL 指向正确协议路径。
- AC15 无 `opencode-go` source 时，只要有 cc key 且 cc 目录非空仍注册 provider；
  `sourceFound=false`、`registered=true`、`error=null`。没有 cc key 时不展示 cc 模型。
- AC16 provider 级 Go overlay 已下放：cc 模型不带 Go 的
  compatibility/headers/body/compaction/cache；Go 模型有效配置不变。
- AC17 `OPENCODE_DISABLE_FREE_MODELS=1` 时 Go 免费模型被跳过，cc 模型仍出现。
- AC18 模型 id 碰撞：`a/b` 与 `a-b`、Go `cc-*` 与 cc 本地 id、`#` 负例；
  不得静默覆盖，冲突项记录到 `skippedModels`。

### 4.4 目录、接口、页面

- AC19 catalog 解析、字段校验、10 秒超时、1 MiB 上限、`redirect:"manual"`、
  不带认证头；失败保留旧 cache。
- AC20 catalog 每 1 小时刷新一次（fake clock）；刷新失败不清空旧模型；
  无 cache 时 cc 暂不出现，成功后自动注册。
- AC21 cleanup 后 in-flight catalog 不重新注册 provider；reuser 进程有独立目录。
- AC22 `/usage` 同时返回两个上游；cc 百分比为 `null`，不伪造数据；
  `order` 按所属上游。
- AC23 `/health` 的 `keys/available` 是总数，`upstreams` 分池正确，
  `provider.catalog` 有模型数和错误。
- AC24 `/admin/config.baseURLs` 为 `{go, cc}` 结构；`requiredAllKeysMs` 按单池计算。
- AC25 页面可以分别添加、删除、排序两个上游的 key；cc 不显示百分比条。
- AC26 cc 状态过期：429/5xx/401 冷却到期后页面状态恢复为 unknown，
  不依赖 Go poller。

### 4.5 安全与质量

- AC27 错误脱敏：Go key、cc key、client key 出现在上游错误 body 时，
  客户端响应和日志都不出现原值。
- AC28 `bun.cmd test` 全过、`bun.cmd check --no-script` 无错误、单文件 <= 600 行。

## 5. 风险与限制

- Command Code 没有公开用量接口；页面无法显示真实剩余额度。
- 未用真实 Command Code key 做过端到端验证；首次接入需要用用户自己的 key 验证
  鉴权头、流式、工具调用和 403 `upgrade_required`。
- cc 模型成本显示为 0，OpenCode 的会话费用统计对 cc 不准确。
- 跨上游不切换，用户需要手动选择另一个上游的模型。
- 不支持降级到 v0.18：旧版会把 v2 当损坏；升级前必须备份数据文件。
- cc 目录是公开列表，可能包含用户订阅不覆盖的模型；这些模型会在首次请求时返回
  403/404，网关按模型冷却处理。
