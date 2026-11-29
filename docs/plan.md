# opencode-api-gateway 需求、设计与实施计划

- 文档版本：v0.18（第 18 轮独立评审 PASS）
- 状态：评审通过，进入编码；m96-m99 纳入 `docs/implementation-contract.md`
- **多上游追加（v0.20）：`docs/upstreams-v2.md` 已独立评审 PASS；其中列出的取代条目以该文件为准。**
- 目标仓库：`D:\zeng\code\opencodez\4`（只改动本副本）
- 目标运行时：OpenCode Desktop 2.3.2 / OpenCode V2 Plugin API
- 插件名：`opencode-api-gateway`
- 默认端口：`19891`
- 默认数据文件：`~/.config/opencode/data/opencode-api-gateway/api-gateway.json`

---

## 1. 背景与目标

用户有多个 OpenCode Go API key，希望把它们当作一个池使用：

1. 在一个本地网关里配置多把 Go key，并查看每把 key 的额度与合并额度。
2. 当前 key 满了以后，自动切换到下一把；切换尽量对用户无感知。
3. 对本地 `127.0.0.1` 暴露统一的 URL 和本地 key，供 OpenCode 以及其他兼容客户端使用。
4. 网关自己管理 key，不读取 `opencode-go` 集成、Console 登录或 OAuth 凭证。

---

## 2. 已确认决策

| 项目 | 决策 |
| --- | --- |
| 额度展示 | 先做网关网页 + `GET /usage` JSON；本阶段不做 OpenCode 内嵌 GUI |
| Key 来源 | 用户在新网关页面填写；与 `opencode-go`、Console、OAuth 完全无关 |
| Key 存储 | 独立的 `api-gateway.json`，不写入 `opencode.jsonc` |
| Provider | 新增 `opencode-api-gateway`，不覆盖现有 `opencode-go` |
| 开发位置 | 先在 `4/packages/plugins/opencode-api-gateway`，评审和测试通过后再安装到全局插件目录 |
| 端口 | 默认 `19891`，可配置 |
| 数据文件 | 默认 `~/.config/opencode/data/opencode-api-gateway/api-gateway.json`，可配置 |
| 无缝切换 | 内容提交前使用对冲请求自动切换；内容开始输出后网关不重试、不伪造续写 |
| 全部失败 | 正常路径下，所有可用 key 都至少启动一次后才向用户返回错误；`globalDeadlineMs` 会自动提升到足够试完 20 把 key 的下界（硬上限 660 秒），默认参数下 20 把 key 在“全程无 reasoning”时最晚约 185 秒、在“每把都思考 90 秒”时最晚约 545 秒（配置上界 645 秒）全部启动 |
| Key 凭证隔离 | 不读取现有 OpenCode 凭证；只复用 models.dev 中 `opencode-go` 的**模型元数据** |
| Key 数量上限 | 20 把；页面拒绝更多 |
| 对冲默认值 | `maxInflight=3`、`hedgeDelayMs=5000`、`attemptTimeoutMs=30000`（无字节/事件）、`reasoningBudgetMs=90000`（纯思考上限）、`globalDeadlineMs=240000` |
| 副作用工具 | 请求含 provider-executed tool（web search、code interpreter、MCP 等）时强制串行（并发 1），避免多个 key 重复执行和重复计费 |

> 说明：网关不读取现有 OpenCode 凭证。这里只复用 models.dev 中 `opencode-go` 的模型元数据（模型 ID、能力、价格、限制、variants）来构造 `opencode-api-gateway` 的 provider 定义。若该目录项不存在，provider 不注册，并在页面与日志中提示。

---

## 3. 需求

### 3.1 功能需求

#### R1 本地网关

- 插件在 OpenCode server 进程内启动 HTTP 服务。
- 只监听 `127.0.0.1`，默认端口 `19891`，可通过 plugin options 修改。
- 提供：
  - `GET /`：管理页面。
  - `GET /app.js`、`GET /app.css`：页面静态资源。
  - `GET /health`：健康检查，不包含任何完整密钥。
  - `GET /usage`：聚合额度 JSON，只包含掩码 key。
  - `GET /admin/config`：页面所需配置（本地 client key、URL、数据文件路径、provider 状态）。
  - `POST /admin/keys`：添加 key。
  - `DELETE /admin/keys/:id`：删除 key。
  - `POST /admin/keys/order`：调整 key 顺序。
  - `POST /admin/refresh`：强制刷新额度（限流）。
  - 代理路由：`/inference/go/...` 与协议别名，详见 R4。
- 网关不是通用开放代理：只允许转发到固定上游和固定路径前缀。
- 所有路由（包括读接口）统一执行本机请求校验，防 DNS rebinding，详见 9。

#### R2 页面配置 key

- 首次打开页面，即使没有任何 key，也能正常显示并添加第一把 key。
- 支持添加、删除、上移/下移排序。
- 每把 key 可设置：
  - 标签（可选；默认按当前最大编号 +1，如 `Go #1`、`Go #2`）。
  - 可选的 workspace ID（用于额度查询的可选 `x-opencode-org-id` 回退；不是必填）。
- 列表只显示掩码，例如 `oc_sk_••••abcd`；添加完成后立即清空输入框。
- 支持显示/隐藏正在输入的 key；保存后不再提供“显示完整 key”功能。
- 同一把 key 不能重复添加。
- 删除前需要确认。
- 页面显示：
  - 每把 key 的状态、三条额度进度、重置时间、最近一次使用时间。
  - 所有 key 的合并剩余（按可统计 key 平均）。
  - 本地网关 URL、本地 client key、OpenCode provider/model 提示。
  - 数据文件路径与“文件包含明文密钥”的安全提示。
  - 存储状态、provider 源状态、被跳过的模型、备份路径（如有）。
  - 最近刷新时间与手动刷新按钮。
- 页面默认中文，技术名词可保留英文。

#### R3 Key 存储

- 默认文件：`~/.config/opencode/data/opencode-api-gateway/api-gateway.json`。
- `~` 展开为用户主目录；目录不存在时自动创建。
- 可通过 plugin options 的 `dataFile` 覆盖。
- 文件内容至少包含：
  - `version`
  - `clientKey`：网关自己的本地访问 key
  - `keys`：数组，元素为 `{ id, label, key, workspaceID?, createdAt }`，数组顺序即优先级
- `clientKey` 首次启动时随机生成，之后保持不变。
- 最多 20 把 key；标签最大 80 字符；key 最大 512 字符；workspaceID 最大 128 字符。
- 文件写入：
  - 使用临时文件 + rename。
  - 临时文件创建时就设置 `0600`（POSIX）。
  - 写入前获取跨进程 SQLite `BEGIN IMMEDIATE`（见 5.3）；提交后释放。
  - 写入成功后才更新内存并返回成功。
  - 写入失败返回 500，不把 key 加入内存/页面列表。
- 读取文件：
  - 不存在：按 5.3 用 `.initializing` + 临时文件 + rename 原子创建；`.initialized` 存在 -> `created-default`，否则 `created-first`。
  - 解析失败：按 5.3；`.initializing` 存在且 `.initialized` 不存在 -> 首启未完成 `created-first/keysLost=false`；否则备份为 `.corrupt-*`/`.oversize-*`，`keysLost=true`。
  - 读取失败：`store.ok=false`、`store.available=false`、`clientKey=null`，页面显示错误；不生成内存 clientKey。
  - 文件恢复可读后，通过 `/admin/store/retry` 或重启重新读取；采用文件中的 clientKey，页面提示外部客户端需要更新。
- 跨进程同步：
  - 每 5 秒检查 mtime + size；变化时拿锁重新读取；拿不到锁就跳过本轮。
  - 页面和 `http.request` hook 读取当前 clientKey。
- POSIX 下文件权限设为 `0600`；Windows 下依赖用户目录默认权限，文档提示不要分享该文件。

#### R4 统一入口与代理

本地入口：

```text
OpenAI Chat / Responses:
  http://127.0.0.1:19891/inference/go/openai/v1

Anthropic Messages:
  http://127.0.0.1:19891/inference/go/anthropic/v1

Gemini:
  http://127.0.0.1:19891/inference/go/google/v1beta
```

协议别名（方便外部客户端）：

```text
http://127.0.0.1:19891/v1/...            -> /inference/go/openai/v1/...
http://127.0.0.1:19891/anthropic/v1/...  -> /inference/go/anthropic/v1/...
http://127.0.0.1:19891/google/v1beta/... -> /inference/go/google/v1beta/...
```

模型列表路径：

```text
/inference/go/openai/v1/models     （OpenAI 客户端实际会请求的路径）
/inference/go/v1/models            （本地别名 -> /inference/go/openai/v1/models，不原样转发）
/v1/models                         （别名 -> /inference/go/openai/v1/models）
```

- 上游固定为 `https://opencode.ai`，路径和 query 原样保留（按参数名小写后删除 `key` / `api_key`）。
- 本地 client key 可从以下位置接受：
  - `Authorization: Bearer <clientKey>`
  - `x-api-key: <clientKey>`
  - `x-goog-api-key: <clientKey>`
  - `?key=<clientKey>`（Gemini 兼容）
- 上游认证头按协议设置，**不能统一用 Bearer**：
  - OpenAI：`Authorization: Bearer <真实 Go key>`；删除 `x-api-key`、`x-goog-api-key`。
  - Anthropic：`x-api-key: <真实 Go key>`；删除 `authorization`、`x-goog-api-key`。
  - Gemini：`x-goog-api-key: <真实 Go key>`；删除 `authorization`、`x-api-key`、query `key`/`api_key`。
- 这是 OpenCode 自身 `opencode-go` provider 已验证可用的方式：Anthropic 包用 `x-api-key`，Google 包用 `x-goog-api-key`。
- 其他头：
  - 删除 `cookie`、`host`、`content-length`、`connection`、`transfer-encoding`、`proxy-*`、`accept-encoding`、`upgrade`、`te`、`trailer`。
  - 保留 `content-type`、`accept`、`anthropic-version`、`x-opencode-session-id`、`x-opencode-session`、`x-opencode-*` 等业务头。
- 路径安全：
  - 先 `decodeURIComponent` 并检查 `..`、`%2e`、`%2f`、反斜杠、NUL；`decodeURIComponent` 抛异常 -> 400。
  - 再用 `new URL(path, "https://opencode.ai")` 规范化，检查最终 origin 和 pathname 前缀。
  - 只允许 R4 列出的前缀/路径；其他一律 404。
- 上游重定向：
  - `fetch(..., { redirect: "manual" })`。
  - 3xx 直接返回 502，不跟随，避免把带 key 的请求发到别的 host。
- 响应头 allowlist：
  - `content-type`、`cache-control`、`retry-after`、`x-should-retry`、`x-opencode-log-id`、`x-request-id`。
  - 其他一律删除，特别是 `set-cookie`、`content-encoding`、`content-length`、`transfer-encoding`、`connection`、`keep-alive`、`proxy-*`、`server`。
  - 非流式响应：完整缓冲后由网关重新设置 `content-length` 为实际字节数；上游 `content-encoding` 丢弃（Bun fetch 已解压）。
  - 流式响应用网关自己的头：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache`、`X-Accel-Buffering: no`，不设置 `content-length`。
  - 提交时额外设置 `x-should-retry: false`（见 R7）。
- 请求体：
  - 最大 64 MiB；超过 413。
  - 完整缓冲以便重试；压缩请求体原样缓冲，不解析。
- 非流式响应最大 64 MiB。
- 不转发 `/usage` 到上游；`/usage` 是本地聚合接口。
- 本地 client key 错误返回 `401`；如果收到的是占位值 `opencode-api-gateway`，返回 401 并明确提示“网关 provider 不支持 experimental generate”。

#### R5 Provider 自动注册

- 新增 provider：`opencode-api-gateway`，显示名 `OpenCode API Gateway`。
- 从 `opencode-go` 源模板复制**启用的 chat 模型**（`type` 为空或 `"chat"`），模型 ID 不变。
- **每个复制模型都必须有本地 baseURL**：
  - `sourceBase = model.settings?.baseURL ?? source.provider.settings?.baseURL`
  - `mapped = mapBaseURL(sourceBase)`
  - `sourceBase` 缺失或 `mapped === undefined` -> 跳过该模型，记录到 `provider.skippedModels`。
  - 成功时 `model.settings.baseURL = mapped`，不依赖 provider 继承。
  - 如果 `model.package ?? source.provider.package` 属于“自己拼 URL、会忽略 baseURL”的包（Bedrock、Azure、Cloudflare、Google Vertex、SAP、watsonx 等），跳过该模型，避免绕过本地网关。
- `mapBaseURL` 必须 fail closed：
  - 用 `new URL(sourceBase)` 解析；解析失败 -> `undefined`。
  - 协议必须是 `https:`；host 必须是 `opencode.ai`；拒绝 username/password、query、hash。
  - pathname 必须精确等于或位于以下前缀之下（前缀 + `/`）：
    - `/inference/go/openai/v1`
    - `/inference/go/anthropic/v1`
    - `/inference/go/google/v1beta`
  - 其他路径、`/inference/go/...` 下的未知前缀、带 query 的 URL 一律 `undefined`。
  - 返回 `http://127.0.0.1:<activeProviderPort>` + 原 pathname；不保留 search/hash。
- provider `settings` 用 **allowlist 显式构造**，不要 `...info.settings`：
  - 只允许：`baseURL`（可映射时才写入）、`apiKey`（占位值）、`headerTimeout`、`chunkTimeout`、`compaction`、`cache`、`encoding: "none"`。
  - 源 provider 的 `authToken`、`accessToken`、`gatewayApiKey`、`fetch`、`transport`、`tls`、自定义 headers/body 一律不复制。
  - `transport` 强制不使用（本地网关只支持 HTTP）；`encoding` 固定 `"none"`，网关 provider 强制 JSON 明文请求体，便于副作用工具检测。
  - `headerTimeout` 设为 `690000`（覆盖串行试完 20 把 key 的最坏 660 秒），`chunkTimeout` 设为 `900000`；这两个值只写在 **provider settings**，运行时 `ModelResolver` 会把 provider 的原始 settings 合并进请求，provider 级有效。
  - 如果源 provider baseURL 存在但不可映射：不写入 `baseURL`；只要还有模型没有自己的本地 baseURL，就不注册 provider。
- 模型 settings **保留所有非认证字段**，不要只用 timeouts 白名单：
  - 保留 `reasoningEffort`、`thinking`、`thinkingConfig`、`enableThinking`、`effort` 等推理变体设置，以及 `compaction`、`cache` 等。
  - `baseURL = mapped`；`encoding = "none"`；源存在 `settings.provider` 时改成 `"opencode-api-gateway"`。
  - 删除 `apiKey`、`authToken`、`accessToken`、`gatewayApiKey`、`fetch`、`transport`、`tls`；`canonical = undefined`。
  - `headers` 用认证头 denylist（大小写不敏感）清理，保留非认证头；`body` 递归删除认证字段，保留 `thinking`、`chat_template_kwargs` 等业务字段。
  - 不要给 model 添加 `headerTimeout`/`chunkTimeout`：`Provider.modelSettings` 会把它们丢掉，写了也不会生效，只会制造假信心。
- variants：克隆源 variant 的全部字段，保留 `id`、`settings.reasoningEffort`/`thinking`/`thinkingConfig`、`headers`、`body`；删除 `apiKey`/`authToken`/`accessToken`/`gatewayApiKey` 和认证 headers/body 字段；`settings.baseURL` 使用 variant 自己的源 baseURL（可映射时）或模型的 mapped，`settings.encoding = "none"`，`settings.provider` 改成 gateway；variant 自己的 baseURL 不可映射时丢弃该 variant。`Model.Variant` 没有 `name` 字段，不要添加。
- 本地 client key **不放进 provider settings**：
  - provider `settings.apiKey` 使用非秘密占位值 `opencode-api-gateway`，只为满足 provider 包的构造要求。
  - 真正的本地 client key 由 `ctx.session.hook("http.request", ..., { providerID: "opencode-api-gateway" })` 在请求发出前注入；hook 每次用当前 `activeProviderPort` 计算 origin，不缓存注册时端口：
    - 先检查 `new URL(event.request.url).origin === "http://127.0.0.1:" + activeProviderPort`。
    - 再检查 path 属于网关协议前缀。
    - 按协议设置 `authorization` / `x-api-key` / `x-goog-api-key`。
    - 删除其他认证头。
    - 原地修改 `event.request.headers`，不替换 Request。
  - 这样 `/api/provider`、GUI 插件、日志都看不到真正的 client key。
- **不支持 `ctx.generate.*`（text/image/decisions/video）**：
  - 这些路径不经过 `SessionModelRequest`，不会触发 `http.request` hook。
  - 它们会发送占位值并被网关 401；README/页面明确说明“网关 provider 只支持 session 模型；experimental generate 请使用其他 provider”。
  - 网关对占位值统一返回清晰 401，不区分 generate 类型；测试覆盖 `generate.text` 与 `generate.image` 至少各一条。
- provider `activation = "enabled"`，不绑定任何 integration，不依赖 Console 凭证。
- provider/model/variant 的 `canonical` 一律删除。
- 不修改、不覆盖现有 `opencode-go` provider。
- 即使还没有任何 key，也注册 provider；请求会返回 `503` 并提示打开网关页面添加 key。
- 源 `opencode-go` 不存在时，不注册 provider，记录一次日志，页面显示 `provider.sourceFound=false`；每次 provider transform 重跑时再次尝试，并补“先无源、后有源”的测试。
- 若 `OPENCODE_DISABLE_FREE_MODELS` 为 `1`/`true`，跳过没有正输入价格的模型，与内置行为保持一致。
- 只复制 chat 模型；非 chat 模型本期不复制。
- `provider.skippedModels` 在 `/admin/config` 中显示（只显示模型 ID/原因，不含 key）。

#### R6 Key 选择与自动切换

- 顺序：按页面配置的数组顺序，先第一把，再第二把。
- 最多 20 把 key；页面拒绝更多。
- 跳过：
  - 任一额度窗口 `limited = true`。
  - 任一窗口 `percent >= 100`。
  - 已标记 `invalid` / `no-go` 且仍在冷却期。
  - 该 key 对该模型在模型级冷却期内。
- Headroom：
  - 默认 `2%`；当只有 1 把 key 时默认 `0%`。
  - 新会话优先选择使用率低于 `100 - headroom` 的 key。
  - 如果所有 key 都高于 headroom 但未满，仍使用顺序最靠前的可用 key，不提前失败。
  - 已绑定会话的 key 即使进入 near，也优先保留，直到 limited/失败，以保住 prompt cache。
- 会话粘性：
  - 优先读取 `x-opencode-session-id`（真实 session ID）。
  - 没有时回退到 `x-opencode-session`（affinity，可能跨 fork 共享）。
  - 同一会话优先使用已绑定的 key；只有该 key 被限流、失效、模型级不可用或失败时才换。
  - 成功提交内容或重试成功后更新绑定。
  - 绑定表最多 10000 条，TTL 12 小时，LRU 淘汰。
  - key 被删除时清理对应绑定。
- 模型级冷却：
  - 401 -> 整把 key `invalid`，冷却 300 秒。
  - 403/404 -> 优先视为 `(keyID, modelID)` 不可用，冷却 600 秒；不误伤整把 key。
  - 402 -> key 级配额/账户冷却 60 秒。
  - 408/409/425 -> key 级短冷却 30 秒。
  - 429 -> key 级冷却，`retry-after` 或最早 `resetsAt` 或 60 秒。
  - 5xx/网络错误 -> key 级短冷却（30 秒/10 秒）。
  - 400/422/其他未列出的 4xx -> 不重试（避免掩盖请求错误），直接返回客户端。
  - 2xx 流内错误按提取到的状态重新映射，不能统一按 400。
  - 成功请求或成功 usage 查询后清除对应冷却。
- 提交前的 HTTP 状态分类见 R7，R6 只定义状态如何记录；两者必须一致。
- 并发请求各自独立选择；不要求全局轮询负载均衡。

#### R7 无缝切换（对冲请求）

请求体完整缓冲后按 key 发起请求。为了满足“所有 key 都至少尝试一次”，并避免慢 key 阻塞后续 key，采用**对冲请求（hedged requests）**。

配置默认值：

```ts
maxKeys: 20                 // 页面上限
hedgeDelayMs: 5000          // 一个候选超过该时间没有可见内容/错误，就启动下一个候选
attemptTimeoutMs: 30000     // 单个候选连续 30s 没有任何字节/完整 SSE 事件就中止
reasoningBudgetMs: 90000    // 单个候选从开始到可见内容/错误/干净终止的上限；只输出 reasoning 也最多 90s
globalDeadlineMs: 240000    // 提交前的全局安全下限，按 key 数自动提升，硬上限 660000
maxInflight: 3              // 默认最多同时 3 个候选；1 表示完全串行
maxPrecommitBytes: 1048576  // 每个候选的 SSE 预提交缓冲上限（1 MiB）
postCommitIdleTimeoutMs: 870000 // 提交后无“解析后的 SSE 事件”超时；0 表示关闭
```

启动节奏（默认 `maxInflight=3`、`hedgeDelay=5s`、`attemptTimeout=30s`、`reasoningBudget=90s`）：

- 0s 启动第 1 把；5s 第 2 把；10s 第 3 把。
- 如果候选完全没有字节/事件：第 1 把 30s 超时后启动第 4 把；第 2 把 35s、第 3 把 40s；第 7~9 把约 60/65/70s；第 10~12 把约 90/95/100s；第 13~15 把约 120/125/130s；第 16~18 把约 150/155/160s；第 19~20 把约 180/185s。
- 如果候选一直输出 reasoning 但没有可见内容：每把占用槽到 90s；第 4~6 把约在 90/95/100s 启动，第 7~9 把约在 180/185/190s，第 10~12 把约在 270/275/280s，第 13~15 把约在 360/365/370s，第 16~18 把约在 450/455/460s，第 19~20 把约在 540/545s。
- 安全上界：`max(attemptTimeoutMs, reasoningBudgetMs) * ceil(N / maxInflight) + hedgeDelayMs * (maxInflight - 1)`。20 把、3 并发为 `90*7 + 5*2 = 640s`，加 5s 余量为 645s，低于硬上限 660s。
- `globalDeadlineMs` 按当前配置自动提升到上述上界 + 5s；硬上限 660s。用户调大 `attemptTimeoutMs`/`reasoningBudgetMs` 或调低 `maxInflight` 时会自动延长，不会出现“还没试完就 504”。
- 如果自动提升后仍超过 660s，该配置组合被拒绝，回退到默认值并记录日志。**20 把 key** 时默认 90s reasoning 下 `maxInflight=1`（1805s）和 `2`（910s）会被拒绝，回退到 3；小池（如 2 把）用 `maxInflight=1` 是允许的，按实际 key 数计算。要用 1/2 并发承载 20 把，必须把 `reasoningBudgetMs` 降到能从 660s 内试完的值。
- 副作用工具请求另按串行计算，见下方“副作用工具检测”。
- 如果用户有超过 20 把 key，页面拒绝；不承诺支持。

算法：

1. 计算候选列表：按顺序过滤不可用 key；会话绑定 key 优先作为候选 1。
2. 计算本次请求的有效并发和有效 deadline：
   - 请求体含 provider-executed tool（见下方“副作用工具检测”）-> `concurrency = 1`，完全串行，避免多个 key 重复执行副作用。
   - 否则 `concurrency = maxInflight`。
   - 普通请求 `perCandidateMs = max(attemptTimeoutMs, reasoningBudgetMs)`。
   - 副作用工具串行请求 `perCandidateMs = min(max(attemptTimeoutMs, reasoningBudgetMs), floor((660000 - 5000) / N))`；N=20 时为 32750ms。这样无论用户把 attempt/reasoning 调多大，20 把串行都能在 660s 内全部启动。
   - `effectiveDeadline = min(660000, max(globalDeadlineMs, perCandidateMs * ceil(N / concurrency) + hedgeDelayMs * (concurrency - 1) + 5000))`。
   - 正常配置下 `effectiveDeadline` 已在配置阶段保证能覆盖 20 把 key；特殊串行请求最多 660s。
3. 启动候选 1。
4. 每隔 `hedgeDelayMs`，如果还没有候选提交，且在途候选数小于 `concurrency`，启动下一个候选。
5. 任一候选返回提交前可重试错误（见状态表）：
   - 标记该 key/模型，关闭该候选。
   - 如果还有未启动的 key，立即启动下一个（不等待 hedge 定时器）。
6. 候选超时：
   - `attemptTimeoutMs` 内没有任何字节/完整 SSE 事件 -> 中止，标记“无响应超时”。
   - `reasoningBudgetMs` 内还没有可见内容/错误/干净终止（即使一直有 reasoning）-> 中止，标记“思考超时”。
   - 两种情况都立即启动下一个 key（如果还有）。
   - 这样既不会误杀 35~60 秒后才出可见文本的推理模型，也不会让一个只输出思考的候选无限占槽。
7. 任一候选产生“可见内容”或“副作用事件”：
   - 立即提交该候选。
   - **清除 `attemptTimeoutMs`、`reasoningBudgetMs` 和 `effectiveDeadline` 定时器**。
   - 中止其他候选。
   - 发送 200 头和该候选缓冲的字节，然后直通其流。
   - 设置 `x-should-retry: false`。
   - 启动 `postCommitIdleTimeoutMs` 计时器；每解析出一个完整 SSE 事件（或收到一个完整非 SSE chunk）重置；超时则中止流。
8. 所有候选都失败/超时，且没有候选提交：按“全部失败”表返回。
9. 到达 `effectiveDeadline`（提交前）：
   - 中止所有候选。
   - 正常情况下此时所有 key 都已启动过；这是异常兜底。
   - 如果全部候选最终都是 limited -> `429`；否则 `504`。
10. 客户端断开：
   - 中止所有候选，不再重试。

提交前 HTTP 状态分类（低于 2xx 的状态；2xx 后由流内事件判断）：

| 上游结果 | 处理 | 是否尝试下一个 key |
| --- | --- | --- |
| 400 / 422 | 请求本身错误，直接返回该状态和脱敏 body | 否 |
| 401 | 整把 key `invalid` 300 秒 | 是 |
| 402 | key 级配额/账户冷却 60 秒 | 是 |
| 403 / 404 | 该 `(keyID, modelID)` 冷却 600 秒 | 是 |
| 408 / 409 / 425 | key 短冷却 30 秒 | 是 |
| 429 | key 冷却 `retry-after` / 最早 `resetsAt` / 60 秒 | 是 |
| 5xx | key 短冷却 30 秒 | 是 |
| 3xx | `502`，不跟随重定向 | 否 |
| 其他未列出的 4xx | 默认终端，返回该状态和脱敏 body | 否 |
| 网络错误 / 连接重置 | key 短冷却 10 秒 | 是 |
| 2xx + 结构化 error / `response.failed` | 提取 `error.status`/`error.code`/`status` 后按本表重新映射；401/402/403/404/408/409/425/429/5xx 切换并冷却，400/422 终端，未知 4xx 终端；无法提取状态时按可重试处理 | 按映射结果 |

- 401/403/404 必须尝试下一个 key；否则“全部 key invalid -> 503”永远无法到达。
- 400/422/未知 4xx 不切换，避免把请求本身的错误伪装成 key 故障。
- 2xx 流内错误不能统一按 400；必须按提取到的状态重新映射。提取位置：
  - OpenAI Chat：`error.code`（数字）。
  - Anthropic：`error.type`（字符串）。
  - OpenAI Responses：`status` / `error.code`。
  - Gemini：`error.code`（数字）。
- 字符串错误码映射：`authentication_error`/`invalid_api_key` -> 401；`permission_error` -> 403；`not_found_error`/`model_not_found` -> 404；`rate_limit_error`/`rate_limit_exceeded` -> 429；`invalid_request_error`/`validation_error` -> 400/422；`overloaded_error`/`server_error`/`api_error` -> 5xx；未知字符串码按可重试处理。

提交前的响应头：

- 在任一候选提交前，不向客户端发送响应头/响应体。
- 候选提交时，才发送 200 头和内容。
- 正常模型首内容在 1~2 秒内，用户感知不到额外延迟。
- 慢模型最多等到 `effectiveDeadline`（默认下限 240s，按 key 数自动提升；20 把最坏 645s，串行请求最多 660s）。OpenCode provider 的 `headerTimeout` 固定设为 690s、`chunkTimeout` 设为 900s，覆盖最坏情况。
- 外部客户端如果 header timeout 只有 30~60 秒，需要调低 `globalDeadlineMs` 或加大客户端超时；README 说明。

有效内容/副作用判定（按协议）：

- 提交规则：只有“可见内容”或“副作用事件”才提交；reasoning/thinking 先进入预提交缓冲，不提交。
- OpenAI Chat Completions：
  - 提交：`choices[].delta.content` 非空。
  - 提交：`choices[].delta.refusal` 非空。
  - 提交：`choices[].delta.tool_calls[]` 的 `id`、`function.name`、`function.arguments` 任一非空。
  - 提交：`choices[].delta.function_call` 的 `name`/`arguments` 非空。
  - 只缓冲：`choices[].delta.reasoning_content` / `reasoning` 非空。
- OpenAI Responses：
  - 提交：`response.output_text.delta`、`response.refusal.delta`、`response.function_call_arguments.delta`。
  - 提交：`response.output_item.added` 且 item 为 `function_call` 且 name 非空。
  - 只缓冲：`response.reasoning_summary_text.delta`、`response.reasoning_text.delta`。
  - 副作用事件：`web_search_call`、`file_search_call`、`code_interpreter_call`、`mcp_call` 等 provider-executed tool 事件；这类请求已强制串行，因此提交时不会存在其他候选。
- Anthropic Messages：
  - 提交：`content_block_start` 的 `content_block.type === "tool_use"` 且 name 非空。
  - 提交：`content_block_start` 的 `content_block.type === "server_tool_use"` 或 `web_search_tool_result`（副作用，已强制串行）。
  - 提交：`content_block_delta` 的 `delta.text`、`delta.partial_json` 任一非空。
  - 只缓冲：`content_block_delta` 的 `delta.thinking` 非空、`thinking` block。
  - 提交：`message_start` 的 `message.content` 含可见 text/tool_use 内容。
- Gemini：
  - 提交：`candidates[].content.parts[]` 中 `text` 非空。
  - 提交：`functionCall.name` 非空。
  - 提交：`inlineData.data`、`executableCode`、`codeExecutionResult` 非空。
  - 只缓冲：`thought`、`thoughtSignature` 非空。
- reasoning-only 结束：
  - 如果只收到 reasoning/thinking，随后收到干净终止事件，则提交并 flush 已缓冲的 reasoning，避免无限等待。
  - 如果 reasoning 之后、可见内容之前收到错误，则丢弃该候选并切换下一个 key。
- 预提交缓冲上限 `maxPrecommitBytes` 包含 reasoning；超过上限时提交当前候选，记录一次警告。
- 终止语义（视为干净结束，不再重试）：
  - OpenAI Chat `finish_reason: "content_filter"`。
  - Anthropic `stop_reason: "refusal"`。
  - OpenAI Responses `response.incomplete`（干净终止）。
  - SSE `[DONE]`。
  - 干净的空响应（有 finish/stop 事件但无内容）也提交，避免无限重试。
- 错误语义（提交前可重试；提交后走非重试错误）：
  - OpenAI Responses `response.failed`。
  - 结构化 `error` 事件。
  - `type` 以 `.error` 结尾。
- 未知协议：
  - 使用通用检测（非空 `text`、`content`、`delta`、`arguments`、`partial_json` 字符串）。
  - `thinking`/`reasoning` 只缓冲，不作为提交依据。
  - 仍无法判断时，等待 `attemptTimeoutMs` / `reasoningBudgetMs` / `effectiveDeadline`，不提前提交。

副作用工具检测（在缓冲请求体后、启动候选前执行）：

- 只检查 JSON 明文请求体；如果 `content-encoding` 存在且不是 identity，或 JSON 解析失败，按“可能有副作用”处理，本次请求强制串行。
- 采用保守默认：只要出现“无法确认是纯客户端工具”的字段，就串行，不靠穷举已知名字。
- OpenAI Responses / OpenAI Chat：
  - `tools[]` 中任一 `type` 不是 `function` / `custom` 的工具对象（覆盖 web_search、file_search、code_interpreter、computer_use、image_generation、mcp、未知类型）。
  - 顶层只要存在 `web_search_options` 键就串行，**包括 `{}`**；`background`/`store` 为 true、`mcp_servers` 非空也串行。
  - 顶层字段用**纯客户端 allowlist**：出现 allowlist 之外的键 -> 串行。Chat allowlist 至少包含 `model/messages/temperature/top_p/n/stream/stream_options/stop/max_tokens/max_completion_tokens/presence_penalty/frequency_penalty/logit_bias/logprobs/top_logprobs/user/response_format/seed/tools/tool_choice/parallel_tool_calls/functions/function_call/reasoning_effort/reasoning/verbosity/service_tier/metadata/modalities/prediction/audio/prompt_cache_key/safety_identifier/chat_template_kwargs/thinking/enable_thinking/thinking_budget/store/background`；Responses allowlist 至少包含 `model/input/instructions/max_output_tokens/temperature/top_p/tools/tool_choice/parallel_tool_calls/reasoning/text/stream/include/metadata/service_tier/prompt_cache_key/safety_identifier/truncation/previous_response_id/conversation/modalities/prediction/audio/store/background`。`store`/`background` 为 `true` 时串行，为 `false`/缺省不串行；`web_search_options` 单独处理，存在即串行。
- Anthropic：
  - 顶层 `mcp_servers` 非空 -> 串行。
  - `tools[]` 中任一对象带 `type` 且不是 `custom` -> 串行（覆盖 `web_search_*`、`web_fetch_*`、`code_execution_*`、`bash_*`、`text_editor_*`、`computer_*`、`memory_*` 及未知类型）。
  - 无 `type` 且带 `name` + `input_schema` 的普通客户端工具不触发串行。
- Gemini：`tools[]` 中任一对象含有 `functionDeclarations` 之外的键 -> 串行（覆盖 `googleSearch`、`googleSearchRetrieval`、`fileSearch`、`retrieval`、`codeExecution`、`urlContext`、`computerUse`、`mcpServers`、`googleMaps` 及未知键）。
- 检测到副作用工具 -> 本次请求 `concurrency=1`；不会同时启动多个候选，因此不会出现多个 key 同时执行 web search / 文件搜索 / 网页抓取 / 代码执行 / MCP 调用。
- 负例测试：Anthropic `mcp_servers`、`web_fetch_*`，Gemini `fileSearch`、`retrieval`，OpenAI 未知 tool type、顶层 `web_search_options: {}`、`web_search_options` 带子字段、`background:true`、`store:true`、未知顶层 `provider_tools`，都必须触发串行；普通客户端 `function`/`input_schema` 工具不触发。
- 代价：这类请求按顺序执行，单个候选上限为 `min(max(attemptTimeoutMs, reasoningBudgetMs), floor((660000 - 5000) / N))`；20 把 key 时为 32.75s/把，总等待约 660s。页面和 README 说明“副作用工具请求为了不重复执行，会明显变慢，且单把 key 的思考预算会被压缩”。

SSE 解析：

- 用流式 `TextDecoder`，处理 UTF-8 跨 chunk。
- 支持 `\n\n`、`\r\n\r\n`、多行 `data:`、注释行、`event:` 行、`[DONE]`。
- 只把结构化错误字段（`error` 对象、`type` 以 `.error` 结尾、`response.failed`）当错误；不把正文里的 "error" 字符串误判为错误。
- 按响应 `Content-Type` 和请求路径区分：
  - `text/event-stream` -> SSE 提交检测，预提交缓冲上限 `maxPrecommitBytes`（1 MiB）。
  - `application/json` -> 非流式，整包缓冲到 64 MiB；若含错误对象，提取 `error.status`/`error.code`/`status` 后走与 SSE 相同的状态映射：400/422/未知 4xx 终端，401/402/403/404/408/409/425/429/5xx 切换并冷却。
  - `application/json` 的数组流（Gemini 非 `alt=sse`）-> 整包缓冲到 64 MiB；数组中单条错误按同一条状态映射处理，不能统一“含错误就重试”。
- SSE `maxPrecommitBytes` 超限时，提交当前候选，中止其他候选；文档说明这是极端情况。

提交后的失败：

- 网关自身不重试、不伪造续写。
- 200 响应头带 `x-should-retry: false`，让 OpenCode 对非中断类错误不重试。
- 按协议发送**非重试错误事件**，再干净终止：
  - OpenAI Chat：`data: {"error":{"message":"...","type":"invalid_request_error","code":400}}`，随后 `data: [DONE]`。
  - Anthropic：`event: error` + `data: {"type":"error","error":{"type":"invalid_request_error","message":"..."}}`，随后 `event: message_stop`。
  - OpenAI Responses：`event: error` + `data: {"type":"error","status":400,"error":{"code":"invalid_request_error","message":"..."}}`；`error` 是终止事件，发送后直接关闭，不再发 `response.completed`/`[DONE]`。
  - Gemini：`data: {"error":{"code":400,"message":"..."}}`。
- 这些形状会映射为 `InvalidRequest`（`isRetryable=false`，且不是 `Transport`/`incomplete-stream`），避免 OpenCode 重跑 step。
- 必须执行 AC15b spike：
  - 用 AI SDK 协议解析器直接解析上述形状，断言 `AIError.reason._tag === "InvalidRequest"` 且 `isRetryable === false`。
  - 用真实 OpenCode 2.3.2 + 测试专用 upstream 做 e2e：内容开始后关闭上游，断言只发一次请求、没有重复文本/tool call。
  - 如果某个协议找不到非重试形状，该协议在提交后失败时按文档降级，不能宣称“绝不重复”；AC15b 不通过则回到评审。
- 提交后 `postCommitIdleTimeoutMs` 超时：
  - 中止流；发送上面的非重试错误事件（如果还能写）；关闭。
  - 默认 870 秒，略小于 OpenCode 的 900 秒 chunkTimeout；计时器只在解析出完整 SSE 事件时重置，注释/keepalive 不重置，避免“客户端已超时但网关还在等”。

全部失败（还没有发送响应头）：

| 候选最终状态 | 返回 |
| --- | --- |
| 全部 limited 或 429 | `429` + `retry-after`；取最早有效 `resetsAt`，clamp 1..3600 秒；没有任何有效 `resetsAt` 时用 60 秒兜底 |
| 全部 401 / invalid / no-go / 402 | `503` + `{ error: { type: "NoUsableKey" } }` |
| 有 400/422 或未知 4xx 终端错误 | 直接返回该终端错误（请求本身有问题，不伪装成 key 故障） |
| 全部超时 | `504` |
| 混合结果（limited + invalid/no-go + 402 + 5xx + 超时） | 按以下优先级：有 400/422/未知 4xx -> 终端错误；全部 limited/429 -> 429；全部 invalid/no-go/402 -> 503；没有任何 key 可用（invalid/no-go/402 + limited + 5xx 混合）-> 503；其余 -> 最后一个错误；如果最后一个是超时且没有其他错误 -> 504 |
| 没有候选（无 key / 全部冷却） | 全部 limited -> 429；否则 `503` + 页面地址 |

- 已经提交（内容已开始）：
  - 按上面的“提交后的失败”处理。
- 错误消息不得包含真实 key。

#### R8 额度查询与聚合

- 每把 key 定时查询：

```text
GET https://opencode.ai/zen/go/v1/usage
Authorization: Bearer <Go key>
Accept: application/json
```

- 如果响应 401/403，且该 key 配置了 `workspaceID`，重试一次并带：
  ```text
  x-opencode-org-id: <workspaceID>
  ```
- 页面添加 key 时提供可选的 workspace ID 字段；不填也能用（现有 `opencode-usage` 插件已验证 API key 单用通常可用）。
- 实现前用一把真实 key 做一次只读 spike，确认是否需要该头；如果不需要，字段保留为排障/兼容用途。
- 默认每 60 秒一次，可配置，最小 15 秒。
- 每把 key 独立、并行查询；同一把 key 同时最多一个在途请求。
- 每次查询：
  - 10 秒超时。
  - 响应最大 1 MiB。
  - `AbortController`；key 删除/插件停止时中止。
  - 递归 `setTimeout`，避免 `setInterval` 重入。
- 解析：

```json
{
  "usage": {
    "rolling": { "status": "ok", "percent": 42, "resetsAt": "..." },
    "weekly": { "status": "ok", "percent": 18, "resetsAt": "..." },
    "monthly": { "status": "rate-limited", "percent": 100, "resetsAt": "..." }
  }
}
```

- 映射：
  - `status === "rate-limited"` -> `limited = true`。
  - `percent` 必须为有限数字，裁剪到 0..100。
  - `resetsAt` 解析为毫秒时间戳；无效时为 0。
- 401 -> `invalid`，冷却 300 秒。
- 403 -> `no-go`，冷却 300 秒。
- 429 -> 冷却 `retry-after`，否则最早 `resetsAt`，否则 60 秒。
- 5xx -> 冷却 30 秒。
- 网络错误 -> 保留上一次数据，显示错误，路由上 fail-open（仍可尝试）。
- 请求成功后，异步触发该 key 的额度刷新（同一 key 10 秒内最多一次）。
- 页面手动刷新：
  - 全局限流 5 秒。
  - 等待刷新完成后返回新的 `updatedAt`。
  - 如果已有刷新在途，等待它完成。
- 聚合口径：
  - 每个窗口的 `combined` 只统计“有 usage 数据，且状态不是 `invalid` / `no-go`”的 key。
  - `limited` 的 key 计入，已用百分比按 100、剩余按 0 计。
  - 没有数据的 key 不计入分母，单列 `unknown`。
  - `combined.percent` = 这些 key 的已用百分比平均值。
  - `combined.remaining` = `100 - combined.percent`。
  - `combined.keys` = 计入的 key 数；`combined.total` = 所有 key 数；`combined.available` = 未 limited/invalid/no-go 的 key 数（unknown 计入 available，但单列 `unknown` 数量）。
  - 示例：key1 rolling 42%，key2 rolling 20% -> `combined.percent=31`，`combined.remaining=69`；`keys` 数组必须有两条完整数据。
  - 不同套餐/不同 workspace 的百分比不可直接相加；页面标注“按 key 平均”。
  - 同一 workspace 的多把 key 会显示相同额度，文档提示它们不增加总额度。

#### R9 错误处理

- 页面/API 错误统一为：
  ```json
  { "error": { "type": "string", "message": "string" } }
  ```
- 网关不得因为单个 key 查询失败、单个请求失败或页面输入错误而崩溃。
- 数据文件读失败、写失败、端口占用、provider 源缺失都要有明确日志/页面提示。
- 端口被非本网关占用：
  - 插件 setup 失败，只记录日志，不承诺页面提示（页面起不来）。
- 端口被另一个本网关占用：
  - 校验 `clientKeyHash` 后复用；页面由占用端口的进程提供。
  - 复用方启动 watchdog，每 5 秒探测 `/health`；owner 退出后尝试自己 `Bun.serve` 接管。
- 上游错误 body：
  - **转发前和写日志前都脱敏**。
  - 实现 `redact(text, secrets)`：
    - 用已知 key 精确替换。
    - 正则兜底：`oc_sk_[A-Za-z0-9_-]+`、`sk-[A-Za-z0-9_-]{12,}`、`Bearer\s+[A-Za-z0-9._-]+`。
    - JSON 可解析时递归脱敏；否则按文本脱敏。
- 日志脱敏：
  - 不记录完整上游 key、本地 client key、请求体、提示词。
- `store` / `provider` 状态通过 `/admin/config` 暴露给页面，见 7.3。
- 如果收到占位值 `opencode-api-gateway`，返回 401 并提示 `experimental generate` 不支持。

#### R10 安装与文档

- 源码位于 `packages/plugins/opencode-api-gateway`。
- `package.json` 必须明确：
  ```json
  {
    "name": "opencode-api-gateway",
    "version": "0.1.0",
    "private": true,
    "type": "module",
    "exports": { ".": "./src/index.ts" },
    "scripts": {
      "test": "bun test",
      "typecheck": "bun check --no-script"
    },
    "peerDependencies": {
      "@opencode/plugin": "2.3.2"
    }
  }
  ```
- `typecheck` 脚本与仓库现有 `packages/plugins/figma/package.json` 一致（`bun check --no-script`），阶段 0 先在副本 4 实际执行一次确认可用；如果不行，改用该包已验证的 `bun run typecheck`。
- 测试通过后，安装到：
  ```text
  C:\Users\zeng\.config\opencode\plugins\opencode-api-gateway
  ```
- 全局配置增加：
  ```jsonc
  {
    "plugins": [
      {
        "package": "./plugins/opencode-api-gateway",
        "options": {
          "port": 19891
        }
      }
    ]
  }
  ```
- README 包含：
  - 安装、启动、打开页面。
  - 添加 key、workspace ID（可选）、排序、删除。
  - OpenCode 模型选择：`opencode-api-gateway/<model>`。
  - 外部客户端 URL 与本地 key；三种协议的认证头示例。
  - 安全说明：文件含明文 key、只监听本机、不要分享。
  - 限制：同一 workspace 不叠加、内容开始后无法保证无感、端口冲突、默认最多 3 个对冲候选可能产生约 3 倍 token 成本、provider-executed tool 请求串行会明显变慢、`generate.*` 不支持。
  - 排障：端口占用、数据文件损坏/缺失、provider 源缺失、usage 查询失败、lock DB 缺失/损坏（缺失且无 side files 会自动新建；**运行中禁止删除 `<dataFile>.lock.db`**，必须先停止所有 gateway/OpenCode 进程，否则可能双写丢 key；损坏时先停止所有进程，删除 `.lock.db` 及 `-journal`/`-wal`/`-shm` 后重启，数据文件保留）；彻底重置 store 需停止进程后同时删除数据文件、锁库、`<dataFile>.initialized` 和 `<dataFile>.initializing`，否则缺失数据文件会提示原 key 已丢失；`postCommitIdleTimeoutMs=0` 时 reload 仍以 1 小时为 drain 上限。
  - `effectiveDeadline` 与客户端 header timeout 的关系；默认 90s reasoning 下 20 把 key 最坏约 545 秒启动（安全上界 645 秒）；`maxInflight=1` 需把 reasoningBudget 降到约 30s，20 把约 605 秒。

### 3.2 非功能需求

- N1：只使用现有依赖和 Bun/Node 标准能力，不新增运行时依赖；跨进程锁使用 Bun 内置的 `bun:sqlite`。
- N2：单个源码文件不超过 600 行；按职责拆分模块。
- N3：不修改 `opencode-go` provider、Console 集成、`opencode-usage` 插件。
- N4：只改动 `D:\zeng\code\opencodez\4`；不碰 1、2、3、5、6。
- N5：不读取、不导入、不迁移用户现有的 `opencode-go`/Console/OAuth 凭证。
- N6：网关只监听 `127.0.0.1`，不做 LAN 暴露。
- N7：请求体、预提交缓冲、非流式响应、管理请求体都有大小上限。
- N8：正常请求只增加一次本地 HTTP 跳转；不引入轮询热路径。
- N9：页面无外部 CDN、无外部字体、无第三方脚本。
- N10：所有新增文本文件使用 UTF-8 无 BOM。
- N11：运行时只 import host 提供的 `@opencode/plugin` 和 Bun/Node 内置模块；不依赖 `@opencode/schema` 等未注入模块。

### 3.3 非目标

- 不做 OpenCode 内嵌侧边栏/对话框（后续阶段可做）。
- 不做跨协议翻译（只做路径保持的透传）。
- 不做把 OAuth 令牌当上游 key。
- 不做读取 `opencode-go` 集成凭证。
- 不做流式响应中途的“续写”或补全。
- 不做独立守护进程（本期跟随 OpenCode server 生命周期）。
- 不做密钥加密存储（本期明文文件 + 用户目录权限 + 文档警告）。
- 不做多用户、远程访问、权限分级。
- 不做美元金额汇总（只做百分比）。
- 不支持 `ctx.generate.*` / `experimental.generate.*` 使用网关 provider。

---

## 4. 总体架构

```text
OpenCode Desktop
  └─ OpenCode server (Bun)
       └─ opencode-api-gateway plugin
            ├─ Provider transform
            │    ├─ 注册 opencode-api-gateway（模型来自 models.dev 的 opencode-go 元数据）
            │    └─ http.request hook 注入本地 client key
            ├─ Gateway HTTP server (127.0.0.1:19891)
            │    ├─ /                管理页面
            │    ├─ /app.js,/app.css
            │    ├─ /health
            │    ├─ /usage
            │    ├─ /admin/*
            │    └─ /inference/go/*  反向代理
            ├─ Key store (api-gateway.json + SQLite 互斥)
            ├─ Key pool (使用率/冷却/会话粘性)
            ├─ Hedged failover (提交前多 key 对冲)
            └─ Usage poller -> https://opencode.ai/zen/go/v1/usage

OpenCode / 外部客户端
  └─ http://127.0.0.1:19891/inference/go/...  + 本地 client key
       └─ Gateway -> 选择真实 Go key -> https://opencode.ai
```

---

## 5. 模块设计

### 5.1 目录结构

```text
packages/plugins/opencode-api-gateway/
├─ package.json
├─ tsconfig.json
├─ README.md
├─ docs/
│  ├─ plan.md
│  ├─ review-log.md
│  ├─ postcommit-spike.md          # 阶段 4 生成
│  ├─ sqlite-spike.md              # 阶段 1 生成
│  └─ implementation-contract.md   # 设计评审通过后、编码前生成
├─ src/
│  ├─ index.ts          # 插件入口、生命周期、provider/hook 注册
│  ├─ config.ts         # options 解析、路径展开、范围校验
│  ├─ clock.ts          # 可注入时钟/定时器
│  ├─ store.ts          # 数据文件读写、clientKey、key CRUD、脱敏
│  ├─ store-lock.ts     # SQLite 互斥锁/事务
│  ├─ pool.ts           # key 状态、选择、会话粘性、冷却、聚合
│  ├─ usage.ts          # 额度查询、解析、刷新调度
│  ├─ gateway.ts        # Bun.serve、路由分发、本机请求校验
│  ├─ admin.ts          # 管理 API、页面配置、状态
│  ├─ proxy.ts          # 代理路由、请求体、响应头、错误
│  ├─ upstream.ts       # 上游 fetch、协议认证头、对冲/超时编排
│  ├─ precommit.ts      # 预提交缓冲、SSE 解析、提交判定
│  ├─ protocols.ts      # 四种协议的内容/错误/终止/副作用判定
│  ├─ provider.ts       # 从 opencode-go 复制模型、URL 映射、状态
│  ├─ client-key.ts     # http.request hook 注入、动态 origin/path 校验
│  ├─ redact.ts         # 密钥脱敏
│  ├─ dashboard.ts      # 组合页面/样式/脚本
│  └─ dashboard/
│     ├─ page.ts        # HTML 字符串
│     ├─ style.ts       # CSS 字符串
│     └─ script.ts      # JS 字符串
└─ test/
   ├─ store.test.ts
   ├─ store-lock.test.ts
   ├─ pool.test.ts
   ├─ usage.test.ts
   ├─ aggregate.test.ts
   ├─ precommit.test.ts
   ├─ protocols.test.ts
   ├─ hedge.test.ts
   ├─ postcommit.test.ts
   ├─ gateway.test.ts
   ├─ security.test.ts
   ├─ lifecycle.test.ts
   ├─ provider.test.ts
   ├─ client-key.test.ts
   ├─ dashboard.test.ts
   └─ line-count.test.ts
```

### 5.2 配置

```ts
export interface Options {
  port?: number                  // 默认 19891
  dataFile?: string              // 默认 ~/.config/opencode/data/opencode-api-gateway/api-gateway.json
  hedgeDelayMs?: number          // 默认 5000，范围 1000..30000
  attemptTimeoutMs?: number      // 默认 30000，范围 5000..300000；无字节/事件超时
  reasoningBudgetMs?: number     // 默认 90000，范围 5000..300000；纯思考/无可见内容上限
  globalDeadlineMs?: number      // 默认 240000，范围 10000..660000；不足时自动提升
  maxInflight?: number           // 默认 3，范围 1..5；1 表示完全串行
  maxPrecommitBytes?: number     // 默认 1048576，范围 262144..8388608
  postCommitIdleTimeoutMs?: number // 默认 870000，范围 0..870000；0 表示关闭
  headroomPercent?: number       // 默认 2；只有 1 把 key 时默认 0；范围 0..50
  pollSeconds?: number           // 默认 60，范围 15..3600
}
```

- 非法值回退默认值并记录一次日志。
- `reasoningBudgetMs` 从候选启动开始计时，是绝对上限；必须 `>= attemptTimeoutMs`，不足时自动提升到 `attemptTimeoutMs` 并记录日志。这样不会出现“attempt 还没到、reasoningBudget 先到”的歧义。
- 启动时按**当前 key 数**计算，不再硬编码 20：
  - `perCandidateMs = max(attemptTimeoutMs, reasoningBudgetMs)`。
  - `requiredFor(n) = perCandidateMs * ceil(n / maxInflight) + hedgeDelayMs * (maxInflight - 1) + 5000`。
  - `requiredAllKeysMs = requiredFor(max(1, keys.length))`；如果 `globalDeadlineMs < requiredAllKeysMs`，自动提升到它（上限 660000）。
  - 如果当前配置的 `requiredAllKeysMs > 660000`，回退到默认值（`maxInflight=3`、`hedgeDelayMs=5000`、`attemptTimeoutMs=30000`、`reasoningBudgetMs=90000`、`globalDeadlineMs=645000`）并记录日志。
  - 计算 `maxKeysForConfig = min(20, maxInflight * floor((655000 - hedgeDelayMs * (maxInflight - 1)) / perCandidateMs))`。添加 key 时如果会超过 `maxKeysForConfig`，返回 400，提示“降低 reasoningBudgetMs 或提高 maxInflight”，不静默接受。
  - 示例：2 把 key、`maxInflight=1`、90s reasoning -> `required=185s`，允许，`maxKeysForConfig=7`；默认 20 把、3 并发 -> `required=645s`，`maxKeysForConfig=21`（cap 20），允许。
- 每个请求再计算 `effectiveDeadline`：普通请求按 `perCandidateMs`；副作用串行请求按 `perCandidateMs=min(perCandidateMs, floor(655000/N))`，保证 20 把串行也能在 660s 内全部启动。
- provider 的 `headerTimeout` 固定 690000，覆盖 660s 上限 + 30s 余量；`chunkTimeout` 固定 900000。这两个值只写在 provider 级，model/variant 级写了也会被 `Provider.modelSettings` 丢掉。
- `dataFile` 支持 `~`、绝对路径；相对路径按进程工作目录解析，但文档建议用绝对路径或 `~`。
- 不提供 `upstream` 用户配置；上游固定为 `https://opencode.ai`。
- 测试通过内部工厂注入假上游/假时钟；另有一个**仅测试环境变量** `OPENCODE_API_GATEWAY_TEST_UPSTREAM`，只在 `OPENCODE_API_GATEWAY_TEST=1` 时读取，用于真实 OpenCode e2e 的 post-commit 验证。生产不读取该变量。
- 不提供 `keys` / `keysFile` 配置；key 只通过页面管理。

### 5.3 数据文件

```ts
interface DataFile {
  version: 1
  clientKey: string
  keys: Array<{
    id: string          // key_<uuid>
    label: string
    key: string
    workspaceID?: string
    createdAt: number
  }>
}
```

- `clientKey` 格式：`sk-gateway-<random>`，长度 32~64。
- `id` 用 `crypto.randomUUID()`。
- 数组顺序即优先级；最多 20 把。
- 添加时 trim；空 key 拒绝；重复 key 返回 409。
- 跨进程互斥（`bun:sqlite` 是 Bun 内置，不新增依赖）：
  - 锁库：`<dataFile>.lock.db`，只作为互斥文件，不存业务数据。
  - 打开：`PRAGMA journal_mode=DELETE`、`busy_timeout=2000`；执行 `CREATE TABLE IF NOT EXISTS mutex(id INTEGER PRIMARY KEY)` 验证可写。
  - 初始化标记：`<dataFile>.initialized`（`0600`，内容 `1`），数据文件成功读取/创建后写入；**不自动删除**。它只区分首启与已有数据丢失，不做 generation/fence。
  - 首启临时标记：`<dataFile>.initializing`（`0600`）。首次创建数据文件前写入，数据文件 rename 成功并写完 `.initialized` 后删除；用于区分“首启未完成”和“已有 store 损坏”。
  - `.initializing` 写入失败按可重试 store 失败处理（同 `.initialized` 写失败）；删除失败不影响 store，下次成功读取时 best-effort 清理。
  - 锁库路径先对 `dataFile` 本身做 `realpath`（不存在时 realpath 父目录 + 文件名），Windows 下统一大小写；父目录不存在时先创建；创建/规范化失败返回 503。
  - 所有数据文件读写都在同一个 `BEGIN IMMEDIATE` 事务里完成；事务内使用同步 `bun:sqlite` + 同步文件操作，不能 `await`。读操作拿不到锁时，mtime 同步跳过本轮；管理请求返回 503。
  - 事务内：
    1. 读取数据文件：
       - 不存在：
         - `.initialized` 存在 -> 已有数据丢失：`recovery.type="created-default"`、`keysLost=true`，页面明确提示原 key 已丢失。
         - `.initialized` 不存在 -> 首启/首启崩溃恢复：`recovery.type="created-first"`、`keysLost=false`。
         - 创建前写 `.initializing`；用同目录临时文件 + flush + `0600` + rename 创建默认文件（不直接写目标文件）；rename 后写 `.initialized`，再删除 `.initializing`。
       - 存在但为空/半写/解析失败：
         - `.initializing` 存在且 `.initialized` 不存在 -> 首启未完成：把该文件移到 `.incomplete-...`，用临时文件 + rename 创建默认文件，`recovery.type="created-first"`、`keysLost=false`，写 `.initialized` 后清理 `.initializing`。
         - 否则 -> 按已有 store 损坏处理：备份为 `.corrupt-...`（或超限 `.oversize-...`），用临时文件 + rename 创建新文件，写 `.initialized`；`recovery.type="backup-corrupt"|"backup-oversize"`、`keysLost=true`、`recovery.backupPath` 指向备份。
    2. 写入 `.initialized` 失败（或创建前 `.initializing` 写入失败）-> `store.ok=false`、`store.available=false`、`store.retryable=true`，返回 503；清空内存 clientKey/hash，允许 retry/自动 reopen。`.initializing` 删除失败不算失败，残留文件由下次成功读取清理。
    3. 应用变更；已有文件用同目录临时文件 + flush + rename 覆盖（覆盖是预期行为）。
    4. 提交。
  - 锁库缺失但数据文件存在：自动新建锁库，确保 `.initialized` 存在，保留数据文件。
  - 数据文件存在且成功读取：幂等写入 `.initialized`（缺失时），并 best-effort 删除残留 `.initializing`；删除失败不阻塞 store。
  - 失败 -> `ROLLBACK`，返回 500/503；不更新内存。
  - 数据文件 rename 是**实际提交点**；SQLite 事务只提供互斥，不能回滚已经完成的 rename。进程在 rename 后、`COMMIT` 前被杀时，数据文件变更保留，下次读取采用新文件。
  - SQLite 写锁保证同一时刻只有一个 writer；进程暂停/死亡时，新 writer 等待或回滚。
  - lock DB 缺失：如果没有 `-journal`/`-wal`/`-shm` 残留，自动新建；有任一 side file 残留 -> 503，提示手动删除 side files 后再启动，避免旧 journal 作用到新锁库。
  - lock DB 损坏（打开、PRAGMA、CREATE、BEGIN 任一阶段返回 `SQLITE_CORRUPT`/`SQLITE_NOTADB`）：**不自动重建**，返回 503，`lockDB.manualDeleteRequired=true`；页面提示“停止所有 gateway 进程，删除 `<dataFile>.lock.db` 及 `-journal`/`-wal`/`-shm` 后重启”，数据文件保留。
  - `-journal` 存在且 lock DB 存在：让 SQLite 正常 hot journal 恢复；`-wal`/`-shm` 存在（旧版本遗留）：503，`manualDeleteRequired=true`，提示删除锁库 side files 后重启。
  - 运行中任何 `BEGIN IMMEDIATE`/读写返回 `SQLITE_CORRUPT`/`SQLITE_NOTADB`：立即标记 `lockDB.ok=false`、`manualDeleteRequired=true`、`store.available=false`，移除 provider，推理 503；不再继续使用该连接，需停止进程手动删除锁库。
  - 运行中手动删除锁库会让两个进程各自持锁；README 明确禁止，必须先停止所有 gateway 进程。这是本期已知限制。
- 写文件：
  - 同目录临时文件 `api-gateway.json.tmp-<random>`。
  - 临时文件创建时 `mode 0600`；写完 flush 后 rename 覆盖。
  - 写入成功后才更新内存并返回成功。
  - 写入失败返回 500，不加入列表。
  - 数据文件最大 1 MiB；超过时拒绝写入并返回 500。
- 读文件/恢复（全部在 SQLite `BEGIN IMMEDIATE` 锁内；创建/恢复规则**以 5.3 为唯一权威**）：
  - 不存在：按 5.3 用 `.initializing` + 临时文件 + rename 原子创建；`.initialized` 存在 -> `created-default`，否则 `created-first`；不直接写目标文件。
  - 存在但无效：`.initializing` 存在且 `.initialized` 不存在 -> 首启未完成，`created-first/keysLost=false`；否则备份为 `.corrupt-*`/`.oversize-*`，`keysLost=true`、`recovery.backupPath` 指向备份。
  - 有效文件 -> 直接采用，不做备份/覆盖。
  - 读取失败（权限/IO）且锁内重试仍失败：
    - `store.ok=false`、`store.available=false`、`clientKey=null`、`clientKeySource=null`。
    - 不生成内存 clientKey；页面显示错误，`/health.clientKeyHash=null`。
    - 通过 `/admin/store/retry` 或重启重新读取；文件恢复后采用文件中的 clientKey，页面提示外部客户端需要更新。
- 跨进程同步：
  - 每 5 秒检查 `mtimeMs + size`；变化时拿锁重新读取；拿不到锁就跳过本轮。
  - 如果 `store.retryable=true` 且 `store.available=false`，每 5 秒尝试 reopen 一次（不依赖 `/admin/store/retry`）；成功且 `store.stopped=false`、`storeRefs(storeKey)>0` 时才调用 `ensureRegistrations()`、`ensurePoller()`、`ctx.provider.reload()`；cleanup 后的在途 reopen 结果直接丢弃，不重新注册。
  - reopen 使用 store 实例自己的 `reopenInFlight` single-flight：同一 store 的自动 reopen 与手动 retry 不会并发打开；自动 reopen 用 250ms busy timeout，拿不到锁就下一轮；手动 retry 先等待在途自动 reopen（最多 250ms），在途失败/超时后立即用自己的 2s busy timeout 再试一次，不继承自动失败的 503；连续失败退避 5 秒。
  - reopen 在 `BEGIN IMMEDIATE` 前后和写文件前检查 `abortReopen` 信号；收到 abort 时立即 `ROLLBACK`，不做文件 rename/备份。`disposeStore` 不强制关闭仍在使用的连接，等该 reopen settle 后再关。
  - 页面和 `http.request` hook 读取当前 clientKey。
- clientKey 比较：对两边做 SHA-256 后用 `crypto.timingSafeEqual` 比较，避免按字节提前返回。
- 文件损坏后，页面显示备份路径。
- POSIX 下文件权限 `0600`；Windows 依赖用户目录权限。

### 5.4 Key 池

```ts
type Meter = { percent: number; limited: boolean; resetsAt: number }
type Usage = { rolling: Meter; weekly: Meter; monthly: Meter }

interface KeyState {
  id: string
  label: string
  key: string
  workspaceID?: string
  usage?: Usage
  usageAt?: number
  usageError?: string
  cooldownUntil?: number
  invalidUntil?: number
  noGoUntil?: number
  modelCooldowns: Map<string, number> // modelID -> until
  lastUsedAt?: number
  lastStatus?: "ok" | "near" | "limited" | "invalid" | "no-go" | "error" | "unknown"
}
```

- 池只存在内存中；数据文件只存静态 key。
- 每次页面/API 读取时从 store 同步 key 列表；删除/排序后立即生效。
- 状态字段更新规则：
  - `lastUsedAt`：候选实际发出请求时更新（无论成功失败）；页面显示“最近尝试时间”。
  - `lastStatus`：提交成功 -> `ok`；任一窗口 limited/percent>=100 -> `limited`；未满但任一窗口 `percent >= 100 - headroom` -> `near`；401 -> `invalid`；402 -> `no-go`；5xx/网络 -> `error`；没有 usage 数据 -> `unknown`；成功 usage 查询后按最新 meters 重算。403/404 是模型级冷却，不写整把 key 的 `lastStatus`；页面另显示 `modelCooldowns`。400/422 终端错误也不改变 key 状态。
  - `usageError`：usage 请求失败时写入脱敏错误；成功时清空。
  - key 删除/排序不影响其他 key 的状态；绑定清理只清对应 session。
- 选择算法：
  1. 过滤 `invalidUntil` / `noGoUntil` 未过期的 key。
  2. 过滤任一窗口 `limited` 或 `percent >= 100` 的 key。
  3. 过滤该模型在 `modelCooldowns` 未过期的 key。
  4. 若有会话绑定且绑定 key 未被过滤，直接使用。
  5. 新会话：优先第一个 `percent < 100 - headroom` 的 key。
  6. 若都高于 headroom，使用顺序最靠前的可用 key。
  7. 若没有可用 key：
     - 全部 limited：返回 `429`，`retry-after` = 最早 `resetsAt`（clamp 1..3600 秒）。
     - 全部 invalid/no-go：返回 `503` / 最后一个错误。
- 会话绑定：
  - 优先 `x-opencode-session-id`；回退 `x-opencode-session`。
  - `Map<sessionKey, keyID>`，最多 10000，TTL 12h，LRU。
  - 提交成功或重试成功时写入/更新。
  - key 被删除时清理对应绑定。
- `near` 状态：
  - `percent >= 100 - headroomPercent` 且未 limited。
  - 只影响新会话选择；已绑定会话保留。
- 冷却清除：
  - 成功请求后清除该 key/model 的冷却。
  - 成功 usage 查询后清除 `invalid`/`noGo`/`error`（如果数据正常）。

### 5.5 网关路由与安全

- `Bun.serve({
    hostname: "127.0.0.1",
    port,
    development: false,
    idleTimeout: 0, // 关闭 Bun 默认 10s idle；由网关自己的 attempt/global/postCommit 定时器控制
    maxRequestBodySize: 64 * 1024 * 1024,
    fetch(req, server) {
      if (isProxyPath(req)) server.timeout(req, 0) // 双保险，避免长流被 Bun 掐断
      return handle(req, server)
    },
    error: () => Response.json({ error: { type: "InternalError", message: "Internal error" } }, { status: 500 })
  })`。
- 必须保留 `idleTimeout: 0`；Bun 默认 10 秒会切断“提交前 30s 无字节”和“提交后静默”的流，导致所有自定义超时失效。测试用生产配置启动 server，验证 11~15 秒无字节不被 Bun 关闭。
- 路由匹配顺序：
  1. `GET /`、`/app.js`、`/app.css`
  2. `GET /health`
  3. `GET /usage`
  4. `GET /admin/config`
  5. `POST /admin/keys`、`DELETE /admin/keys/:id`、`POST /admin/keys/order`、`POST /admin/refresh`
  6. 代理路径 allowlist
  7. 其他：404
- **所有路由**先执行 `assertLocalRequest(request)`：
  - 读取 `Host`，转小写、去掉末尾 `.`；必须是 `127.0.0.1:<port>` 或 `localhost:<port>`。
  - `Origin` 存在时转小写并去掉末尾 `/`，必须是 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`。
  - `Sec-Fetch-Site` 存在时：
    - `same-origin` / `none` -> 允许。
    - `cross-site` / `same-site` -> 只有 `GET /`、`Sec-Fetch-Mode: navigate`、`Sec-Fetch-Dest: document` 的顶层导航允许（方便从别的站点点链接打开页面）；其他路由/方法/资源一律 403。
  - 不满足 -> 403。
  - `/admin/config` 的威胁模型：能伪造 Host/Origin 的本机进程仍可拿到 clientKey；网关只防浏览器跨站/DNS rebinding，不防本机同用户恶意进程，README 明确说明。
- 管理写操作额外要求：
  - `Content-Type` 前缀为 `application/json`（允许 `; charset=utf-8`）。
  - body 最大 16 KiB。
  - `DELETE` 也发送 JSON body `{}`，统一规则。
- 代理 allowlist：
  - `/inference/go/openai/v1/...`
  - `/inference/go/anthropic/v1/...`
  - `/inference/go/google/v1beta/...`
  - `/inference/go/v1/models` -> 本地重写为 `/inference/go/openai/v1/models`
  - `/v1/...` -> `/inference/go/openai/v1/...`
  - `/anthropic/v1/...` -> `/inference/go/anthropic/v1/...`
  - `/google/v1beta/...` -> `/inference/go/google/v1beta/...`
  - 只接受 `GET`、`POST`、`PUT`、`PATCH`、`DELETE`、`HEAD`、`OPTIONS`；`OPTIONS` 只返回 204 并带 `Allow`，不做 CORS 放行。
- 路径安全：
  - `decodeURIComponent` 用 try/catch，失败 400。
  - 拒绝包含 `..`、`%2e`、`%2f`、反斜杠、NUL 的路径。
  - `new URL(path, "https://opencode.ai")` 规范化后再次检查 origin 和 pathname 前缀。
- 页面响应头：
  - `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: no-referrer`
  - `Cache-Control: no-store`
  - `style-src 'unsafe-inline'` 仅用于进度条的 CSSOM 宽度/颜色；页面不拼接用户 HTML。
- 不设置 `Access-Control-Allow-Origin`。
- 页面不拼接用户输入到 HTML；标签用 `textContent`/CSSOM。

### 5.6 上游代理与对冲

- 请求体：
  - 读取 `Content-Length` 预检；没有则边读边计数。
  - 超过 64 MiB -> 413。
  - 缓冲为 `Uint8Array`，重试/对冲时复用。
- 候选启动：
  - 每个候选使用独立的 `AbortController`。
  - `attemptTimeoutMs` 定时器：连续无字节/事件时 abort。
  - `reasoningBudgetMs` 定时器：到点仍无可见内容/错误/干净终止时 abort（覆盖“只输出思考”）。
  - `effectiveDeadline` 定时器：到点 abort 所有候选；按 R7 的 `concurrency`/`perCandidateMs` 计算。
  - **提交时清除这三个定时器**；提交后只保留 `postCommitIdleTimeoutMs`。
- 上游 URL：
  - `https://opencode.ai` + 允许的 path + query；query 参数名按小写比较后删除 `key` / `api_key`（大小写不敏感）。
  - `redirect: "manual"`；3xx -> 502，不跟随。
- 认证头：
  - 按 R4 的协议设置。
- 响应头：
  - 流式：网关自己的 `text/event-stream` 头，加 `x-should-retry: false`。
  - 非流式：allowlist。
- 重试/对冲上限：
  - 每把 key 最多启动一次。
  - 普通请求最多 `maxInflight` 个同时进行；副作用工具请求 `concurrency=1`。
  - 所有 key 都可作为候选；默认 3 并发下 20 把 key 在无 reasoning 时最晚约 185 秒、全程 reasoning 时约 545 秒全部启动（安全上界 645 秒）。
  - `effectiveDeadline` 是安全上限，不是正常失败路径。
- 日志：
  - `key "Go #1" -> 429, trying "Go #2"`。
  - 不记录 key 值。
  - 记录请求 ID/候选数/最终 key ID（可选）。

### 5.7 预提交缓冲与提交

```ts
interface Candidate {
  keyID: string
  controller: AbortController
  buffer: Uint8Array[]
  bufferedBytes: number
  committed: boolean
  sawFinish: boolean
  sawVisible: boolean
  sawReasoning: boolean
  retryable: boolean
}
```

- 每个候选独立缓冲。
- 收到 chunk：
  - 未提交时追加原始字节。
  - 解析完整 SSE 事件。
  - 错误 -> 标记 retryable，关闭候选。
  - 可见内容/副作用 -> 提交该候选。
  - reasoning/thinking -> 只追加缓冲，不提交。
  - 超过 `maxPrecommitBytes` -> 提交该候选，记录一次警告。
- 提交：
  - 清除 `attemptTimeoutMs` / `reasoningBudgetMs` / `effectiveDeadline`。
  - 中止其他候选。
  - 发送 200 头和该候选的缓冲字节（包含已缓冲的 reasoning）；加 `x-should-retry: false`。
  - 直通该候选剩余流。
  - 启动 `postCommitIdleTimeoutMs`；每解析出一个完整 SSE 事件重置。
- 候选结束：
  - 已提交 -> 正常结束。
  - 未提交且 `sawFinish` -> 提交并 flush（覆盖 reasoning-only 结束）。
  - 未提交且无 finish -> retryable。
- 客户端取消：
  - 中止所有候选，不再重试。
- 提交后 idle timeout：
  - 中止流；发送协议非重试错误事件（如果还能写）；关闭。
  - 默认 870 秒，略小于 OpenCode 的 900 秒 chunkTimeout。
- 副作用工具请求在 R7 已强制 `concurrency=1`；本模块不依赖“提交后中止其他候选”来避免重复副作用。

### 5.8 额度查询

- 使用手动解码器验证上游 JSON（运行时只 import Bun/Node 内置和 `@opencode/plugin`）。
- 并发查询所有 key，`Promise.allSettled`。
- 每把 key 同时最多一个在途查询。
- 结果合并到 `KeyState`。
- 页面读取 `/usage` 使用缓存，不直接请求上游。
- `POST /admin/refresh` 等待一次全量刷新，5 秒内重复请求返回 429。
- 请求成功后对使用的 key 做一次 debounce 刷新（10 秒）。

### 5.9 Provider 注册

```ts
ctx.provider.transform((editor) => {
  const source = editor.get("opencode-go")
  if (!source || activeProviderPort === undefined || !store.available) {
    status.sourceFound = Boolean(source)
    status.registered = false
    status.error = !source
      ? "Source provider opencode-go not found"
      : !store.available
        ? "Gateway store unavailable"
        : "No active gateway port"
    status.skippedModels = []
    editor.remove("opencode-api-gateway")
    return
  }
  status.sourceFound = true

  const sourceProviderBase = typeof source.provider.settings?.baseURL === "string"
    ? source.provider.settings.baseURL
    : undefined
  const providerBase = mapBaseURL(sourceProviderBase)

  const models = []
  const skipped = []
  for (const model of source.models.values()) {
    if ((model.type ?? "chat") !== "chat") continue
    if (!model.enabled) continue
    if (disableFree && !model.cost.some((cost) => cost.input > 0)) continue
    const sourceBase = model.settings?.baseURL ?? sourceProviderBase
    const mapped = mapBaseURL(sourceBase)
    if (!mapped) { skipped.push(model.id); continue }
    const cloned = cloneModelForGateway(model, mapped)
    if (!cloned) { skipped.push(model.id); continue }
    models.push(cloned)
  }
  if (models.length === 0) {
    status.registered = false
    status.error = "No model has a valid local baseURL"
    status.skippedModels = skipped
    editor.remove("opencode-api-gateway")
    return
  }

  const info = {
    id: "opencode-api-gateway",
    name: "OpenCode API Gateway",
    activation: "enabled",
    package: source.provider.package,
    compatibility: source.provider.compatibility,
    settings: buildProviderSettings(source.provider.settings, providerBase),
    headers: {},
    body: {},
  }
  editor.add({ info, models })
  status.registered = true
  status.skippedModels = skipped
})

function buildProviderSettings(source, mappedBase) {
  const safe = {}
  if (mappedBase) safe.baseURL = mappedBase
  safe.apiKey = "opencode-api-gateway" // 非秘密占位值
  safe.headerTimeout = 690000
  safe.chunkTimeout = 900000
  safe.encoding = "none"
  if (source?.compaction !== undefined) safe.compaction = source.compaction
  if (source?.cache !== undefined) safe.cache = source.cache
  return safe
}
```

- `mapBaseURL`：
  - 非字符串返回 `undefined`。
  - `new URL()` 解析失败 -> `undefined`。
  - 协议必须是 `https:`；host 必须是 `opencode.ai`；拒绝 username/password、query、hash。
  - pathname 必须精确等于或位于 `/inference/go/openai/v1`、`/inference/go/anthropic/v1`、`/inference/go/google/v1beta` 之下（前缀 + `/`）。
  - 返回 `http://127.0.0.1:<activeProviderPort>` + pathname；不保留 search/hash。测试不能用配置的 `0` 端口，必须先启动 server 取 `server.port` 或以固定临时端口注入。
- `cloneModelForGateway`：
  - 用 `{ ...model, providerID: "opencode-api-gateway", canonical: undefined, settings, headers, body, variants }` 保留 `modelID`/`name`/`type`/`family`/`compatibility`/`capabilities`/`limit`/`cost`/`time`/`status`/`enabled` 等全部元数据。
  - 保留源 `model.package`（每个模型自己的协议 SDK）；没有时回退 provider package。
  - `URL_BUILDING_PACKAGES`（Bedrock/Azure/Cloudflare/Google Vertex/SAP/watsonx 等会自己拼 URL 的包）直接跳过模型，不能只靠 `baseURL` 覆盖。
  - `settings = stripAuthSettings(model.settings)` 后覆盖 `baseURL: mapped`、`encoding: "none"`，源存在 `settings.provider` 时改成 `"opencode-api-gateway"`；保留 `reasoningEffort`/`thinking`/`thinkingConfig`/`compaction`/`cache` 等。
  - `headers = stripAuthHeaders(model.headers)`、`body = stripAuthBody(model.body)`，保留非认证头和非认证 body 字段。认证头 denylist（大小写不敏感）：`authorization`、`x-api-key`、`x-goog-api-key`、`api-key`、`x-auth-token`、`cookie`、`proxy-authorization`。
  - 删除 `apiKey` / `authToken` / `accessToken` / `gatewayApiKey` / `fetch` / `transport` / `tls` / `headerTimeout` / `chunkTimeout`；model 级不保留 timeouts，避免死配置。
  - variants：对每个 variant 用 `{ ...variant, settings, headers, body }`；`settings = stripAuthSettings(variant.settings)` 后覆盖 `baseURL`/`encoding:"none"`/（源存在时）`provider`，并删除 `headerTimeout`/`chunkTimeout`；保留 `reasoningEffort`/`thinking` 等；`headers/body` 清理认证字段；不添加 `name`；variant 自己的 baseURL 不可映射时丢弃该 variant。
  - 如果某个 model 的 `settings.baseURL` 存在但不可映射，整个模型跳过。
- 负例测试：给源 provider/model/variant 注入哨兵 `apiKey`、`authToken`、`accessToken`、`gatewayApiKey`、认证 header、body 字段、不可映射 baseURL；断言 `/api/provider` 和 clone 结果里都不出现这些哨兵，也不出现未映射的 `https://opencode.ai` URL。
- 正例测试：variant 的 `reasoningEffort`/`thinking`/`thinkingConfig`/`body.thinking` 等非认证字段必须保留，选择 high/max 后请求体确实变化。
- `http.request` hook（实现放在 `src/client-key.ts`，`index.ts` 只负责注册一次）：
  - 仅对 `providerID: "opencode-api-gateway"` 注册。
  - 每次请求动态计算 `gatewayOrigin = activeProviderPort === undefined ? undefined : "http://127.0.0.1:" + activeProviderPort`；不缓存注册时的端口。
  - `const url = new URL(event.request.url)`；如果 `gatewayOrigin === undefined` 或 `url.origin !== gatewayOrigin`，不修改。
  - 如果 path 不匹配网关协议前缀，不修改。
  - 按 path 设置认证头：
    - `/inference/go/openai/` -> `authorization: Bearer <clientKey>`
    - `/inference/go/anthropic/` -> `x-api-key: <clientKey>`
    - `/inference/go/google/` -> `x-goog-api-key: <clientKey>`
  - 删除其他认证头；原地修改 headers，不替换 Request。
  - 端口 A→B 后 hook 自动按 B 判断；发往 A 的请求不注入。测试覆盖正向（新活跃 port 注入）和反向（旧 port 不注入）。
- `Generate.*` 不覆盖：README/页面明确不支持；网关对占位值统一返回清晰 401。
- 不调用 `ctx.provider.reload()`；models.dev 刷新会触发 transform 重跑。
- Provider 每次运行 transform 都执行，幂等；如果第一次 transform 时源 `opencode-go` 尚未出现，只记录 `sourceFound=false`，下一次 transform 再注册；测试覆盖“先无源、后有源”。
- 如果 `activeProviderPort` 为 `undefined`、源 provider 不存在，或该 port 对应的 `ServerState`/共享 store 不存在、`store.available=false`，transform 显式 `editor.remove("opencode-api-gateway")`，避免模型继续指向已停止端口或不可用存储。
- `store.available` 变化（锁库损坏、读失败、重试成功）时 debounce 50ms 调用 `ctx.provider.reload()` 并调用 `ensurePoller()`：false 时移除 provider 并停止该 key 的 poller，true 时重新注册并恢复轮询；测试覆盖启动不可用、运行中失效、重试恢复三种情况。
- transform 顺序不保证 models.dev 一定先跑：如果第一次 transform 看到 `sourceFound=false`，setup 完成后启动一个**有界重试**（1s 后 `ctx.provider.reload()`，最多 3 次，cleanup 时取消），确保源后出现时能注册；不无限轮询。
- `providerStatus` 按 port 保存在 `Map<port, ProviderStatus>`；provider baseURL 跟随**当前活跃 gateway port**（本进程 owner 或复用到的健康网关都算）：
  - 任一新 owner 启动/接管，或 reuser 探测到健康网关时，设为活跃 port。
  - 活跃 port 停止时，优先切到另一个仍在运行的 owner/reuser port；没有则把 `activeProviderPort` 设为 `undefined`。
  - 活跃 port 变化后，debounce 50ms 调用一次 `ctx.provider.reload()`，让 transform 用新 port 重新注册；如果切换到 `undefined`，transform 移除 `opencode-api-gateway` provider，避免模型指向死端口。
  - 不在 transform 内部调用 `reload()`，避免递归。
  - transform 和 `http.request` hook 取 store 的规则：active port 在本进程 `servers` 中时用其 `storeKey`；复用其他进程的网关时用本 setup 的 `storeKey`（同一 `dataFileHash`）。`/health`/`/usage` 使用各自 server 的 store。这样 A/B 不同 `dataFile` 时不会混用额度或 clientKey。
- 同一进程同 port 但 `dataFile`/clientKey 不同：复用前必须同时校验 `/health` 的 `clientKeyHash` 和 `dataFileHash`；不一致则不复用，按端口冲突处理。

### 5.10 页面

- 单页，无框架，无构建步骤。
- 页面拆成 `page.ts` / `style.ts` / `script.ts`，每个文件 <600 行。
- HTML 结构：
  - Header：标题、版本、健康状态。
  - 接入信息：URL、client key、provider/model 提示、复制按钮。
  - 额度总览：三个窗口的合并剩余、可用 key 数、更新时间。
  - Key 列表：卡片或表格，每行标签、掩码、状态、三条 bar、重置时间、最近使用、上移/下移/删除。
  - 添加 key：标签、key 输入（password + 显示切换）、可选 workspace ID、添加按钮。
  - 数据文件：路径、备份路径、安全提示、store 状态。
  - Provider 状态：源是否存在、已注册模型数、被跳过的模型。
  - 错误/提示区：`aria-live="polite"`。
- JS：
  - 启动时 `GET /admin/config`、`GET /usage`。
  - 每 5 秒 `GET /usage`；页面隐藏时暂停。
  - 添加/删除/排序后立即刷新；失败时重新拉取 config 显示 store 状态。
  - 所有服务端文本用 `textContent`。
  - 复制用 `navigator.clipboard.writeText`，失败时选中文本。
- CSS：
  - 深色/浅色跟随 `prefers-color-scheme`。
  - 纯本地，无外部资源。
  - 响应式，窄屏可纵向排列。
  - bar 用 CSSOM 设置宽度/颜色，不拼 HTML。

### 5.11 生命周期与端口冲突

- 进程级单例：
  - `globalThis[Symbol.for("opencode-api-gateway")]` 保存 `{ servers: Map<port, ServerState>, stores: Map<dataFileHash, Store>, pollers: Map<dataFileHash, Poller>, registrations?: { transform, hook, refs } }`。
  - `ServerState = { port, server?, refs, stopTimer?, owner, watchdog?, storeKey }`；`storeKey = dataFileHash`。同一进程同一 `dataFile` 只打开一个 store / 一个 lock DB 连接，所有 server 共享。
  - `Store` 拥有 `{ key, available, retryable, stopped, stop(), resume(), abortReopen(), reopenInFlight? }`；`store.stop()` 同步清除 5 秒 mtime/自动 reopen 定时器、置 `stopped=true`、abort 在途 reopen，但不关闭 lock DB；`store.resume()` 仅在 lock DB 尚未关闭时恢复定时器并清 `stopped`。
  - `Poller` 绑定一个 `storeKey`；`pollers` 每个 storeKey 最多一个，poller 只读该 store 的 keys。
- 同一进程多个 Location：
  - 第一个 setup 启动 server，并调用进程级 `ensureRegistrations()`（只注册一次 provider transform + `http.request` hook）和 `ensurePoller()`；`registrations.refs=1`。
  - 后续 setup 同 port `refs++`，不同 port 建新的 `ServerState`；`registrations.refs++`，不重复注册 transform/hook；`stores.get(storeKey)` 已存在则复用。
  - `ensurePoller()` 按 `storeKey` 协调：对每个 key，若存在 active owner（`owner=true && refs>0`）且共享 store `available=true && stopped=false`，确保该 key 有一个 poller 并绑定该 store；否则停止并删除该 key 的 poller。A/B 同一 dataFile 只有一个 poller；不同 dataFile 各自一个。reuser 不单独启动 poller。
  - `storeRefs(key)` = 该 key 下所有 `ServerState.refs` 之和；cleanup 后 `storeRefs(key)=0` 时立即 `store.stop()`，然后该 port 进入 **30 秒 reload grace**，期间新 setup 到达则取消并对 store 调用 `resume()`；`storeRefs(key)>0` 时不停止 store。
  - 只有 `registrations.refs=0`（所有插件 setup 都清理）时才 dispose transform/hook 并清空 `registrations`；之后新 setup 由 `ensureRegistrations()` 重新创建。单个 port 的 `refs=0` 不能 dispose 全局注册。
  - grace 结束后调用 `server.stop()`（Bun 的优雅停止：停止接受新连接，但在途请求/流继续完成），不要调用 `stop(true)`。
  - `server.stop()` 的 promise 在全部连接结束后 resolve；另设 `drainMaxMs` 看门狗：`postCommitIdleTimeoutMs === 0` 时为 3600000（1 小时），否则 `max(700000, postCommitIdleTimeoutMs + 30000)`（默认 870s 时约 900s）；超过仍有连接才 `stop(true)`，避免在 gateway 自己的 post-commit idle 之前切断流。
  - 这样 reload、端口切换、owner 退出都不会在 30 秒时切断长回答；测试用 45 秒以上长流验证。
- 端口变化：
  - 新 port 独立 ServerState；旧 port 在自己的 refs 为 0 时按上面的 grace/drain 停止。
  - `activeProviderPort` 跟随最近启动/接管的 owner port，或 reuser 探测到的健康网关 port；活跃 port 停止时切到另一个仍在运行的 owner/reuser port，没有则设为 `undefined` 并移除 provider。
  - 变化后 debounce 50ms 调用一次 `ctx.provider.reload()`；测试覆盖 A 停 B 起、A/B 同时存在、全部停止三种情况。
- 跨进程端口冲突：
  - `Bun.serve` 抛 `EADDRINUSE`。
  - 请求 `GET http://127.0.0.1:<port>/health`，1 秒超时。
  - `clientKeyHash:null` 且 `initializing:true`（对端 server 已起、store 正在打开）-> 每 200ms 重试，最多 2 秒；仍为 null 则不复用，报“网关正在初始化”。
  - `clientKeyHash:null` 且 `initializing:false`（store 打开失败）-> 立即不复用；`store.retryable=true` 报“网关存储暂不可用”，否则报“网关存储不可用”；不得把 null 当匹配。
  - 探测到 hash 后，本进程先打开 store 得到自己的 `clientKeyHash`，再比较 `service`、`clientKeyHash`、`dataFileHash`。
  - 三者都匹配：
    - 复用另一个进程的网关；本进程不启动 server，不单独启动 poller，`owner=false`。
    - `activeProviderPort=existingGatewayPort`，调用进程级 `ensureRegistrations()`（store 可用时），启动 watchdog。
    - 启动 watchdog：每 5 秒探测 `/health`（1 秒超时）。
    - 如果探测失败，尝试自己 `Bun.serve` 接管；成功则 `owner=true`，调用 `ensurePoller()`；失败则继续 watchdog，不放弃。
    - 日志说明“复用已有网关进程”。
  - 否则：插件 setup 失败，日志说明端口被另一个网关/进程占用，建议改端口或关闭另一个实例。
- owner 停止：
  - 立即把该 `ServerState.owner=false`；grace 期间只保留 server 引用，不再算 active owner。
  - 同样先 `server.stop()` 优雅等待在途流，`drainMaxMs` 后才 `stop(true)`。
  - 如果复用方存在，watchdog 会在 owner 停止后接管。
- 停止时：
  - 清除该 port 的 watchdog 定时器并置空，防止 reload/disable 后旧 watchdog 继续接管。
  - 当 `storeRefs(storeKey)=0` 时调用 `store.stop()`：清除 5 秒定时器、置 `stopped=true`、abort 在途 reopen；在途结果一律丢弃，不再 `ensureRegistrations()`/`ensurePoller()`/`ctx.provider.reload()`。`storeRefs>0`（同 dataFile 还有其他 port/Location）时不动共享 store。
  - 调用 `ensurePoller()` 重算：没有 active owner 的 storeKey 停止并删除 poller；A 停止、B 仍 owner 时保留 B 的 poller（同 dataFile 共用一个，不同 dataFile 各一个）。
  - 优雅 `server.stop()`，超时才 `stop(true)`。
  - 当 `servers` 中已没有任何 `ServerState` 使用该 `storeKey`（grace/drain 全部结束）时调用 `disposeStore(key)`：`store.stop()`、`abortReopen()`，等待 `reopenInFlight` 结束（abort 后应在 busy timeout 内回滚）；关闭前再次检查 `storeRefs(key)>0` 或 `store.stopped=false`，若期间有新 setup `resume()` 则取消 dispose；结束后关闭 SQLite lock DB 连接并删除 `stores/pollers` 条目。若 10 秒仍未结束，记录错误并保留条目，下一轮 cleanup 再试，绝不在操作中途关闭连接。不删除数据文件/lock DB 文件。
  - `registrations.refs=0` 时 dispose provider transform 和 `http.request` hook；单个 port 停止不影响全局注册。
- cleanup 不立即强制停止 server；测试覆盖 reload/45 秒以上流式请求不被切断。
- 测试覆盖 reuser cleanup/reload 后，旧 watchdog 不再接管；cleanup 后 store 的 5 秒定时器停止，在途 reopen 完成后不重新注册；A/B 同 dataFile 只有一个 transform/hook/poller，不同 dataFile 各自一个 poller；A 的 refs=0 后 B 仍能注入 clientKey、provider 仍注册；owner 停止进入 grace 后 poller 不再启动；A 停止 B 活跃时 poller 绑定 B 的 store。

---

## 6. 关键流程

### 6.1 启动

1. 解析 options，计算规范化 `dataFile` 和 `dataFileHash`（只依赖路径）。
2. 启动/探测 server，让 `/`、`/health`、`/admin/config` 即使 store 失败也可访问：
   - 端口空闲：先启动 server；初始 `/health` 返回 `clientKeyHash:null`、`store.available=false`、`provider.registered=false`、`initializing:true`。
   - `EADDRINUSE`：探测 `/health`。不是本网关 -> 启动失败；`clientKeyHash=null` 且 `initializing:true` 时每 200ms 重试，最多 2 秒，仍为 null -> 不复用并报“网关正在初始化”；`initializing:false` 且 null -> 不复用；`store.retryable=true` 报“网关存储暂不可用”，否则报“网关存储不可用”；有 hash 时才进入第 3 步打开 store 并比较 `clientKeyHash`+`dataFileHash`。
   - `clientKeyHash:null` 永不参与复用匹配。
3. 打开 store：按 `dataFileHash` 从 `stores` 取共享实例；不存在才获取 SQLite 互斥锁、读取/创建数据文件，得到 `clientKey` 和 keys。同一进程同一 dataFile 最多一个 lock DB 连接。
   - 首启/首启崩溃 -> `recovery={type:"created-first",keysLost:false}`；已有数据丢失 -> `{type:"created-default",keysLost:true}`；损坏/超限 -> `{type:"backup-corrupt"|"backup-oversize",keysLost:true,backupPath}`。成功后 `store.ok=true`、`store.available=true`。
   - lock DB 损坏/旧 WAL/SHM -> `lockDB.ok=false`、`manualDeleteRequired=true`、`store.available=false`；server 保持降级运行，页面显示手动删除提示，推理 503，provider 不注册。
   - busy/权限/io/磁盘满 -> `lockDB.ok=false`、`manualDeleteRequired=false`、`store.retryable=true`、`store.available=false`；页面显示“重试打开存储”，不提示删除锁库。
   - 读失败或 `.initializing`/`.initialized` 写失败 -> `store.ok=false`、`store.available=false`、`store.retryable=true`、`clientKey=null`、`clientKeySource=null`、`clientKeyHash=null`；不再生成内存 clientKey，允许 retry/自动 reopen。
4. 端口被本网关占用且 hash 匹配 -> `activeProviderPort=existingGatewayPort`、`owner=false`，不启动 server/poller，启动 watchdog；否则 `activeProviderPort=server.port`、`owner=true`。
5. 调用进程级 `ensureRegistrations()`（幂等注册 provider transform + hook，只做一次）；transform 用 `activeProviderPort` 对应的共享 store 判断 `available`，不可用时 `editor.remove`；hook 每次用当前 `activeProviderPort` 计算 origin，只在 store 可用时注入 clientKey。随后调用 `ensurePoller()` 按 `storeKey` 协调 poller；reuser 不单独启动 poller。注册后 debounce 50ms 调一次 `ctx.provider.reload()`。
6. 注册 cleanup；`registrations.refs=0` 时才移除 provider/hook 并 reload；单个 port 停止不影响仍活跃的 port。同一 port 或同一 `dataFileHash` 在 grace 内重新 setup：复用 `ServerState`/共享 store，`refs++`，若 store 已 `stopped` 则 `resume()` 并调用 `ensurePoller()`（不新建锁库连接）。
7. 日志：URL、key 数量、provider 注册结果。

### 6.2 添加 key

1. 页面 `POST /admin/keys`。
2. 校验本机请求、JSON、大小。
3. 获取 SQLite 事务锁，re-read 当前文件。
4. 校验 label/key/workspaceID 长度、重复、20 把上限，以及 `keys.length + 1 <= maxKeysForConfig`；超过时返回 400 并提示降低 `reasoningBudgetMs` 或提高 `maxInflight`。
5. 写入文件（临时文件 + rename）。
6. 成功：更新内存 pool，异步查询 usage，返回掩码条目。
7. 失败：返回 500/503，不加入列表，页面显示错误。

### 6.3 请求与对冲

1. 客户端请求代理路径。
2. `assertLocalRequest`。
3. 校验本地 client key；占位值返回 401 + 明确提示。
4. 读取并缓冲请求体（上限 64 MiB）。
5. 解析 session key（优先 `x-opencode-session-id`）。
6. 计算候选列表、`concurrency`（副作用工具请求为 1）、`perCandidateMs` 和 `effectiveDeadline`。
7. 启动候选 1。
8. 对冲/错误/超时处理：
   - 状态表里的可重试错误 -> 标记、启动下一个候选；400/422/未知 4xx 直接返回。
   - `attemptTimeout`（无字节/事件）或 `reasoningBudget`（只思考无可见内容）-> abort、启动下一个候选。
   - 可见内容/副作用 -> 提交，清除 attempt/reasoningBudget/effectiveDeadline 定时器，abort 其他。
   - reasoning/thinking -> 只缓冲，不提交。
9. 提交后流式返回；`x-should-retry: false`；post-commit idle 870s，按解析后的 SSE 事件重置。
10. 成功/失败后更新 pool 状态、触发 usage 刷新。

### 6.4 全部失败

- 没有可用 key 且全部 limited：
  - `429`，`retry-after` = 最早有效 `resetsAt`（clamp 1..3600 秒）；无有效值时 60 秒兜底。
  - body：`{ error: { type: "AllKeysLimited", message: "..." } }`。
- 没有可用 key 且全部 invalid/no-go：
  - `503`，`{ error: { type: "NoUsableKey", message: "..." } }`。
- 所有候选都失败/超时，且没有提交：
  - 按 R7“全部失败”表处理混合结果，不只返回最后一个错误。
- 已提交后失败：
  - 按 R7 的“提交后的失败”处理；网关不重试。
- `effectiveDeadline` 到达：
  - 中止所有候选，返回 `504`（或全部 limited/429 时 429）。
  - 配置阶段已保证默认参数下 20 把 key 能全部启动；这是异常兜底。

### 6.5 额度刷新

1. 递归 `setTimeout` 每 `pollSeconds` 触发。
2. 对每把 key 并行查询，带 10 秒超时/1 MiB 限制/AbortController。
3. 更新 `KeyState`。
4. 页面下一次 `/usage` 读取新数据。
5. 请求成功后额外 debounce 刷新。
6. 停止/删除 key 时中止在途请求。

---

## 7. 接口定义

### 7.1 `GET /health`

```json
{
  "ok": true,
  "service": "opencode-api-gateway",
  "version": "0.1.0",
  "port": 19891,
  "keys": 2,
  "available": 1,
  "updatedAt": 1730000000000,
  "initializing": false,
  "clientKeyHash": "a1b2c3d4e5f6a7b8",
  "clientKeySource": "file",
  "dataFileHash": "d4e5f6a7b8c9d0e1",
  "store": { "ok": true, "available": true, "retryable": false, "error": null, "persisted": true },
  "provider": { "sourceFound": true, "registered": true }
}
```

- 不包含 clientKey 或上游 key。
- `port` 返回实际监听端口（serving server 的 `server.port`），不是配置里的 `0`；示例中的 `19891` 只是默认值。
- `clientKeyHash` 为 SHA-256(clientKey) 前 16 个十六进制字符。
- `dataFileHash` 为规范化绝对路径的 SHA-256 前 16 个十六进制字符；跨进程复用必须同时匹配 `clientKeyHash` 和 `dataFileHash`。
- store 正在打开时：`initializing:true`、`clientKeyHash:null`、`clientKeySource:null`、`dataFileHash`（路径 hash，仍可用）、`store:{ok:false,available:false}`、`provider:{sourceFound,registered:false}`、`keys:0`、`available:0`。
- store 打开永久失败（corrupt/legacy side files）：`initializing:false`、`clientKeyHash:null`、`store.available=false`、`store.retryable=false`、`store.lockDB.manualDeleteRequired=true`；**`clientKeyHash:null` 永不参与复用匹配**。
- store 打开可重试失败（busy/权限/io/磁盘满/读失败/marker 写失败）：`initializing:false`、`clientKeyHash:null`、`store.available=false`、`store.retryable=true`；页面显示“重试打开存储”，端口探测立即不复用并报“网关存储暂不可用”。
- store 可用后上述字段更新；`initializing:false`。

### 7.2 `GET /usage`

```json
{
  "updatedAt": 1730000000000,
  "keys": [
    {
      "id": "key_a",
      "label": "Go #1",
      "masked": "oc_sk_••••abcd",
      "order": 0,
      "status": "ok",
      "workspaceID": null,
      "usage": {
        "rolling": { "percent": 42, "limited": false, "resetsAt": 1730000000000 },
        "weekly": { "percent": 18, "limited": false, "resetsAt": 1730000000000 },
        "monthly": { "percent": 30, "limited": false, "resetsAt": 1730000000000 }
      },
      "error": null,
      "lastUsedAt": 1730000000000
    },
    {
      "id": "key_b",
      "label": "Go #2",
      "masked": "oc_sk_••••efgh",
      "order": 1,
      "status": "ok",
      "workspaceID": null,
      "usage": {
        "rolling": { "percent": 20, "limited": false, "resetsAt": 1730000000000 },
        "weekly": { "percent": 10, "limited": false, "resetsAt": 1730000000000 },
        "monthly": { "percent": 15, "limited": false, "resetsAt": 1730000000000 }
      },
      "error": null,
      "lastUsedAt": null
    }
  ],
  "combined": {
    "keys": 2,
    "total": 2,
    "available": 2,
    "unknown": 0,
    "rolling": { "percent": 31, "remaining": 69 },
    "weekly": { "percent": 14, "remaining": 86 },
    "monthly": { "percent": 22.5, "remaining": 77.5 }
  }
}
```

- 没有任何 usage 数据时，对应窗口为 `null`。
- `status`：`ok` / `near` / `limited` / `invalid` / `no-go` / `error` / `unknown`。
- 不返回完整 key。
- 掩码不假设固定前缀：长度 >12 时显示前 4 + `••••` + 后 4；长度 <=12 时只显示 `••••`。
- 聚合口径见 R8。
- store 未就绪/不可用时返回 503：`{ "error": { "type": "store_unavailable", "message": "..." }, "store": { "ok": false, "available": false, "lockDB": {...} } }`；页面显示重试或手动删除提示。

### 7.3 `GET /admin/config`

```json
{
  "version": "0.1.0",
  "port": 19891,
  "dataFile": "C:\\Users\\zeng\\.config\\opencode\\data\\opencode-api-gateway\\api-gateway.json",
  "clientKey": "sk-gateway-...",
  "clientKeySource": "file",
  "baseURLs": {
    "openai": "http://127.0.0.1:19891/inference/go/openai/v1",
    "anthropic": "http://127.0.0.1:19891/inference/go/anthropic/v1",
    "gemini": "http://127.0.0.1:19891/inference/go/google/v1beta"
  },
  "providerID": "opencode-api-gateway",
  "store": {
    "ok": true,
    "available": true,
    "retryable": false,
    "error": null,
    "recovery": null,
    "writable": true,
    "persisted": true,
    "lockDB": {
      "ok": true,
      "error": null,
      "errorCode": null,
      "manualDeleteRequired": false
    }
  },
  "provider": {
    "sourceFound": true,
    "registered": true,
    "error": null,
    "skippedModels": []
  },
  "gateway": {
    "owner": true,
    "reused": false,
    "watchdog": false,
    "configured": {
      "maxInflight": 1
    },
    "effective": {
      "maxInflight": 1,
      "perCandidateMs": 90000,
      "maxKeysForConfig": 7,
      "requiredAllKeysMs": 185000
    }
  }
}
```

- 示例中的 `19891` 只是默认值；实际响应使用 **serving server** 的真实端口，端口 0 或切换后返回该 server 的实际端口；`dataFile`/`clientKey`/`store`/`provider` 也全部来自同一个 serving server，不混用 active port 的数据（C51）。
- `gateway.effective` 用于页面显示实际并发、单候选预算、当前配置最多能承载多少 key，以及为试完当前 key 数需要的最短 deadline；每次添加/删除 key 或读取 `/admin/config` 时重新计算 `requiredAllKeysMs`/`maxKeysForConfig`，不能沿用启动时的快照。同时返回 `gateway.configured.maxInflight` 与 `effective.maxInflight`，两者不同时页面明确提示“已回退”。示例是“2 把 key + maxInflight=1”的配置，不是默认 3 并发。
- `/admin/config` 全部字段来自 **serving server** 的 `ServerState`/store 和该 port 的 `providerStatus`；不读取 active port 的 store，避免 A/B 不同 dataFile 时页面混用 clientKey。

- 只允许 GET。
- 仅本机可访问；页面需要显示 clientKey 供外部客户端复制。
- `clientKey` 在 store 不可用时为 `null`；不再生成内存 clientKey，`clientKeySource` 也为 `null`。
- `store.available=true` 仅当 lock DB 可用、数据文件成功读取/创建、且 `.initialized` 写入成功；false 时推理 503、provider 不注册。
  - 运行中另一次管理写导致的 `SQLITE_BUSY` 只是该次操作 503，不把 `store.available` 置 false，不移除 provider，推理继续；也不改变 `store.retryable`、`lockDB.ok`、`lockDB.errorCode`，页面只显示本次操作错误。
  - 只有初始打开失败、读失败、`.initializing`/`.initialized` 写失败、lock DB `CORRUPT`/`NOTADB`/权限/磁盘导致无法读取时，才置 `store.available=false` 并移除 provider。
- `store.retryable=true` 表示 busy/权限/io/磁盘满、读失败或 marker 写失败，可通过 `POST /admin/store/retry` 重试；页面显示“重试打开存储”按钮。成功后重新加载 keys，调用进程级 `ensureRegistrations()` 和 `ensurePoller()`，再调用 `ctx.provider.reload()`。
- `provider.registered=false` 表示 store 不可用或源 provider 缺失，模型选择器里不应出现网关模型；`store.available` 变化时 reload provider。
- 不返回上游 key。
- `store.writable` 用 `fs.access(dir, W_OK)` + 最近一次写入结果判断。
- `store.ok` 在数据文件或 `.initializing`/`.initialized` 写入失败时为 false；数据文件缺失后成功创建文件仍为 true。
- `store.persisted=true` 表示数据文件已在磁盘成功加载/创建、`.initializing`/`.initialized` 状态已就绪且最近一次写入已提交；store 不可用或写失败时为 false。
- `recovery.backupPath` 为 `string|null`，只有 `backup-corrupt`/`backup-oversize` 有值；`created-first`/`created-default` 为 null。
- `store.recovery` 为 null 或 `{type:"created-first"|"created-default"|"backup-corrupt"|"backup-oversize", backupPath, keysLost}`：
  - `created-first`：首启或首启崩溃恢复，`keysLost=false`；
  - `created-default`：已有 store 的数据文件丢失，`keysLost=true`；
  - `backup-corrupt`/`backup-oversize`：`keysLost=true`，`backupPath` 指向备份，页面提示可从备份手动恢复。
- `store.lockDB` 是独立状态：`errorCode` 取值 `corrupt`/`legacy_side_files`/`busy`/`permission`/`io`；只有 `corrupt`/`legacy_side_files` 时 `manualDeleteRequired=true`，页面提示停止所有 gateway 进程后删除锁库及 side files；`busy`/`permission`/`io` 只提示重试或检查权限/磁盘，不能提示删除锁库。
- 锁库在启动时损坏：server 以降级模式启动，页面和 `/admin/config` 仍可访问并显示手动删除提示；推理返回 503，provider 不注册。

### 7.4 管理接口

- `POST /admin/keys`
  - body：`{ "label": "Go #2", "key": "oc_sk_...", "workspaceID": "wrk_..." }`（workspaceID 可选）
  - 成功：`201` + `{ "key": { "id", "label", "masked", "order" } }`
  - 重复：`409`
  - 超限/非法/超过 `maxKeysForConfig`：`400`（超过时提示降低 reasoningBudget 或提高 maxInflight）
  - 写文件失败：`500`
  - 锁超时：`503`
- `DELETE /admin/keys/:id`
  - body：`{}`（JSON；`Content-Type: application/json`；同样受 16 KiB 限制）
  - 成功：`200` + `{ "ok": true }`
  - 不存在：`404`
  - 写失败：`500`
- `POST /admin/keys/order`
  - body：`{ "ids": ["key_a", "key_b"] }`
  - 必须是当前所有 key 的完整排列；否则 `400`。
- `POST /admin/refresh`
  - 成功：`200` + `{ "ok": true, "updatedAt": ... }`
  - 5 秒内重复：`429`
  - 等待在途刷新完成；10 秒超时 -> `504`
- `POST /admin/store/retry`
  - 仅当 `store.retryable=true` 时允许；尝试重新打开 lock DB、读取/创建数据文件。
  - **生命周期门禁**：入口检查 `store.stopped=false`、`registrations.refs>0`、且 `servers` 中存在同 `storeKey` 且 `refs>0` 的 `ServerState`；任一不满足返回 `409`（“网关实例正在停止/已清理”），不 reopen、不注册。
  - 与自动 reopen 共享该 store 的 `reopenInFlight` single-flight；手动 retry 先等待在途自动 reopen（最多 250ms），在途失败/超时后立即用自己的 2s busy timeout 再试一次，不并发打开、不继承自动失败的 503。
  - 成功返回前再次检查上述生命周期条件；不满足则丢弃结果并返回 `409`，不调用 `ensureRegistrations()`/`ensurePoller()`/`ctx.provider.reload()`。
  - 成功：`200` + `{ "ok": true, "store": {...} }`；重新加载 keys，调用 `ensureRegistrations()` 和 `ensurePoller()`，再调用 `ctx.provider.reload()`。
  - 仍 busy/权限/io/磁盘满或 marker 写失败：`503` + 更新后的 store 状态。
  - `manualDeleteRequired=true`（损坏/legacy side files）：`409`，提示停止进程后手动删除锁库，不重试。

---

## 8. 错误处理

| 场景 | 行为 |
| --- | --- |
| 端口被非本网关占用 | 插件 setup 失败，仅日志提示改端口 |
| 端口被另一个本网关占用 | 同时校验 clientKeyHash + dataFileHash 后复用 + watchdog |
| 数据文件损坏/超限 | 加锁备份 + 新建；`recovery.type="backup-corrupt"|"backup-oversize"`、`keysLost=true`、`recovery.backupPath` 指向备份 |
| 数据文件缺失（首启/首启崩溃） | 锁内创建文件；`store.ok=true`、`recovery={type:"created-first",keysLost:false}`，不提示 key 丢失 |
| 数据文件缺失（已有 store） | 锁内创建文件；`store.ok=true`、`recovery={type:"created-default",keysLost:true}`，页面提示原 key 已丢失 |
| 数据文件读失败 | `store.ok=false`、`store.available=false`、`store.retryable=true`、`clientKey=null`，页面显示错误；不生成内存 clientKey |
| `.initializing`/`.initialized` 写失败 | `store.ok=false`、`store.available=false`、`store.retryable=true`、`clientKey=null`/hash=null、`persisted=false`；页面显示重试打开存储，允许 retry/自动 reopen |
| 数据文件写失败 | 返回 500；不更新内存；页面提示 |
| 数据文件锁超时 | 返回 503；页面提示重试 |
| cleanup 后旧页面 retry | `409`“网关实例正在停止/已清理”；不 reopen、不注册；grace 内新 setup 已 resume 后才允许 |
| lock DB 缺失且无 side files | 自动新建；两个进程首次启动由 SQLite 串行化 |
| lock DB 缺失但 `-journal`/`-wal`/`-shm` 存在 | 返回 503；提示停止所有进程，删除 side files 后重启；不自动新建 |
| lock DB 损坏/旧 WAL/SHM | 返回 503；`lockDB.manualDeleteRequired=true`；server 降级运行，页面提示停止所有进程后删除锁库及 side files；数据文件保留 |
| lock DB busy/权限/io/磁盘满 | 启动时返回 503；`store.retryable=true`、`manualDeleteRequired=false`；页面显示“重试打开存储”，不提示删除锁库。运行中另一个 writer 导致的 busy 只让本次管理写 503，不移除 provider、不停止推理 |
| 运行中 lock DB CORRUPT/NOTADB | 立即 `store.available=false`，移除 provider，推理 503；停止进程手动删除锁库 |
| 没有 key | provider 仍注册；代理返回 503 并指向页面 |
| 单个 key usage 查询失败 | 保留旧数据；页面显示错误；路由 fail-open |
| 单个 key 401 | key invalid 300 秒 |
| 单个 key 403/404 | 模型级冷却 600 秒；不误伤整把 key |
| 所有 key limited | 429 + 最早 retry-after |
| 所有 key invalid | 503 |
| 上游 400/422 | 直接返回，不重试 |
| 上游 5xx | 换/对冲 key；全失败按混合结果表 |
| 提交前流错误 | 换/对冲 key |
| 提交后流错误 | 不重试；非重试错误 + 干净终止 |
| 提交后 idle timeout | 中止流；非重试错误 + 关闭 |
| effectiveDeadline | 中止所有候选，504（或全部 limited 时 429） |
| 客户端断开 | 中止所有候选，不重试 |
| 上游 3xx | 502，不跟随 |
| 请求体过大 | 413 |
| 管理请求跨站 | 403 |
| 本地 client key 错误 | 401 |
| 收到占位 client key | 401 + `generate.*` 不支持提示 |

---

## 9. 安全与隐私

- 只绑定 `127.0.0.1`。
- **所有路由**（读和写）执行：
  - `Host` 小写、去末尾 `.` 后 allowlist。
  - `Origin` 存在时必须同源。
  - `Sec-Fetch-Site` 存在时允许 `same-origin` / `none`；`cross-site` / `same-site` 只允许 `GET /` 的顶层导航（`Sec-Fetch-Mode: navigate` + `Sec-Fetch-Dest: document`）。
- 管理写接口额外要求 JSON Content-Type 和 16 KiB body 上限。
- `/admin/config` 返回 clientKey；本机同用户的其他进程可以伪造 Host/Origin 读取它，网关不防本机恶意进程，README 明确说明。API key 比较使用 SHA-256 + `timingSafeEqual`。
- 不设置 CORS；不提供跨域 `OPTIONS` 放行。
- 页面 CSP 严格；无外部资源；标签用 `textContent`/CSSOM。
- 上游 key 只存在数据文件和内存；不通过任何 API 返回完整值。
- 本地 client key：
  - 只通过 `/admin/config` 返回给本机页面。
  - 不放进 provider settings；通过 `http.request` hook 注入。
  - hook 同时校验 origin + path。
- 日志和页面错误统一脱敏；上游错误 body 转发前也脱敏。
- 请求体/提示词不记录。
- 数据文件在用户目录，文档明确提示：含明文密钥，不要提交、不要分享。
- 本地同一用户下的其他进程仍可读取数据文件或访问网关；这是本机工具的固有限制，文档说明。
- 网关不是开放代理：固定上游、固定路径、固定方法；拒绝路径穿越和重定向。
- 页面不拼接用户输入；CSP + `textContent` 防 XSS。
- `Bun.serve` 关闭 development 模式，自定义错误处理不返回堆栈。

---

## 10. 测试计划

### 10.1 单元测试

- 注入 `Clock`/`Timers`，测试用假时钟或 10~50ms 小值，不跑真实 5s/30s/240s/660s/870s。
- `store.test.ts`
  - 首次创建文件、生成 clientKey。
  - 重新加载后 clientKey 不变。
  - 添加/删除/排序。
  - 重复 key 拒绝。
  - 掩码正确。
  - 损坏文件备份并新建。
  - 写入串行化。
  - `~` 展开。
  - 写失败不更新内存。
  - 读失败 `store.available=false`、`clientKey=null`，不生成内存 clientKey。
  - `mtimeMs + size` 同步；同长度内容变化也能重读。
  - 备份文件 `0600`；数据文件超过 1 MiB 拒绝写入；读取时超过 1 MiB 按损坏文件备份并新建，不整包读入。
  - 锁内恢复前重新 stat/re-read；恢复后另一个进程的旧判断不会再次备份有效文件。
  - clientKey 比较走 SHA-256 + `timingSafeEqual`（用测试钩子验证比较路径）。
- `store-lock.test.ts`
  - 同一文件两个 store 实例并发添加，不丢 key；SQLite `BEGIN IMMEDIATE` 串行化 writer。
  - 强制交错：C1 在写事务中暂停（持有 SQLite 写锁），C2 的 `BEGIN IMMEDIATE` 只能等待/503，不能并发写；C1 恢复提交后 C2 才能写。
  - C1 在 rename 前被杀死：SQLite 回滚，数据文件不变；C1 在 rename 后、COMMIT 前被杀死：数据文件变更保留（rename 是实际提交点），C2 读取新文件，不丢 key。
  - 跨进程恢复交错：P1 恢复损坏文件并添加 key 后，P2 带着旧判断拿锁重新读取，必须采用 P1 的有效文件，不再次备份/覆盖。
  - 首启两个实例同时启动：两个都能启动，只生成一个 clientKey 和一个默认数据文件；`recovery.type="created-first"`、`keysLost=false`。
  - 首启在“lock DB 已创建、数据文件未创建”处崩溃：重启后仍 `created-first`、`keysLost=false`。
  - 首启数据文件 `open` 后/写入中崩溃，留下 `.initializing` + 空/半写文件：重启按 `created-first` 处理，不报 `backup-corrupt`/`keysLost=true`。
  - `.initializing` 不存在、`.initialized` 不存在、文件非空但解析失败：按已有损坏处理，`backup-corrupt/keysLost=true`，不能静默当首启。
  - `.initialized` 写入失败：`store.retryable=true`、`available=false`、`clientKey=null`；修复权限/磁盘后 retry 成功并恢复 provider/hook/poller。
  - `.initializing` 写入失败按同样可重试状态处理；删除失败不影响 store；成功读取后清除残留 `.initializing`。
  - 已有 store 后删除数据文件：`created-default`、`keysLost=true`。
  - lock DB + 数据文件同时缺失、但 `.initialized` 存在：`created-default`、`keysLost=true`，不静默当首启。
  - lock DB + 数据文件 + `.initialized` 同时缺失：`created-first`、`keysLost=false`；页面给出中性首次初始化提示。
  - lock DB 缺失且无 side files：自动新建；已有数据文件保留，确保 `.initialized` 存在。
  - lock DB 缺失但 `-journal`/`-wal`/`-shm` 存在：503，不自动新建，提示手动删除 side files。
  - 数据文件缺失：锁内创建文件；`EEXIST` 时重读，不覆盖有效文件；按 `created-first`/`created-default` 设置 `keysLost`。
  - 数据文件损坏/超限：锁内备份 + 新建；`recovery.backupPath` 指向备份、`keysLost=true`。
  - lock DB 损坏（open/PRAGMA/CREATE/BEGIN 任一阶段）：503，`errorCode=corrupt`、`manualDeleteRequired=true`，不自动重建；停止进程删除锁库后重启成功。
  - lock DB busy/权限/io/磁盘满：503，`manualDeleteRequired=false`、`store.retryable=true`；`POST /admin/store/retry` 在锁释放后成功并注册 provider。
  - 写事务中 kill 产生 `-journal`：普通启动让 SQLite 完成 hot journal 恢复，不误判损坏。
  - `-wal`/`-shm` 存在：503，`manualDeleteRequired=true`，提示停止进程删除锁库 side files 后重启。
  - 读取失败：`store.available=false`、`clientKey=null`；retry 后重读并注册 provider。
  - mtime + size 同步；拿不到锁时跳过本轮。
  - README 文本断言包含“运行中禁止删除锁库”和 `.initializing` 重置说明；手工验收清单勾选。
  - 跨进程子进程测试：用 `process.execPath` 或 `Bun.which("bun")`，不要直接 `spawn("bun")`。
- `pool.test.ts`
  - 顺序选择。
  - 跳过 limited / 100%。
  - headroom 只影响新会话。
  - 会话粘性（`x-opencode-session-id` 优先，回退 affinity）。
  - 全部 limited -> 429 信息。
  - 全部 invalid -> 503。
  - 模型级冷却。
  - 删除 key 清理绑定。
- `usage.test.ts`
  - 正常解析。
  - 401/403/429/5xx/网络错误。
  - workspaceID 回退带 `x-opencode-org-id`。
  - 超时/响应大小限制。
  - 删除 key/stop 中止在途请求。
  - 请求成功后 debounce 刷新。
- `aggregate.test.ts`
  - 两把 key 平均值。
  - limited 计入且 percent=100/remaining=0。
  - invalid/no-go 不计入分母。
  - unknown 不计入分母但计入 available，并单列 unknown 数。
  - 示例数字一致。
- `precommit.test.ts`
  - 四种协议：元事件 -> 可见内容 -> 提交。
  - reasoning/thinking -> 错误 -> 可重试（缓冲被丢弃）。
  - reasoning-only -> 干净终止 -> 提交并 flush。
  - 可见内容 -> 错误 -> 不可重试。
  - 提交时清除 attempt/reasoningBudget/effectiveDeadline 定时器；870 秒长流不被截断（假时钟）。
  - reasoning 持续 35/60 秒后出现可见内容 -> 不被 30s attempt 误杀；reasoning 无限输出 -> 90s reasoningBudget 后中止。
  - post-commit idle 只按解析后的 SSE 事件重置，keepalive 注释不重置。
  - 超时/超过 maxBytes。
  - 干净空响应。
  - `[DONE]`、CRLF、注释、多行 data、UTF-8 跨 chunk。
  - 非 SSE JSON / JSON 数组。
- `protocols.test.ts`
  - 四种协议的认证头。
  - refusal/reasoning/tool call/provider-executed tool/termination 表。
  - reasoning 只缓冲、不提交；可见内容才提交。
  - `response.failed` 是错误，`response.incomplete` 是干净终止。
- `hedge.test.ts`
  - 第一把慢、第二把快 -> 第二把提交。
  - 第一把 reasoning 后错误、第二把成功 -> 第二把提交，客户端只看到第二把。
  - 第一把 200+6 秒 error、第二把可用 -> 第二把成功。
  - 第一把 429 -> 立即第二把。
  - 第一把 401 -> 第二把成功；全部 401 -> 503；400/422 不切换。
  - 2xx 流内错误带 401/429/403 时切换并冷却；带 400 时终端返回；带 402 时切下一把。
  - 非流式 200 JSON/JSON 数组错误同样按状态映射：400 终端，401/429/402 切换并冷却。
  - 全部失败 -> 混合结果表；全超时 -> 504；invalid+limited+5xx 混合 -> 503。
  - 默认 `maxInflight=3`、`hedgeDelay=5s`、`attemptTimeout=30s`、`reasoningBudget=90s`：
    - 全程无字节/事件：20 把最坏约 185 秒启动，安全上界 225 秒。
    - 全程只有 reasoning：20 把最坏约 545 秒启动，安全上界 645 秒。
  - `maxInflight=1..5` 与 `globalDeadline` 自动提升：2 把 key + `maxInflight=1` + 90s reasoning 被接受；20 把 key 时 1/2 并发回退 3；添加第 8 把 key 超过 `maxKeysForConfig=7` 返回 400；断言不会在最后一把启动前超时。
  - 含 provider-executed tool 的请求 `concurrency=1`；单候选上限 `floor(655/ N)`（N=20 为 32.75s），串行 20 把都在 660s 内启动；attempt=35/60/100s 也不能静默 504。
  - 提交后清除 attempt/reasoningBudget/effectiveDeadline 定时器；post-commit 流不被截断。
  - 提交后中止其他候选。
- `postcommit.test.ts`
  - 四种协议的错误形状映射为 `InvalidRequest`、`isRetryable=false`。
  - exact-wire 字节断言：OpenAI Chat `data: {...}\n\ndata: [DONE]\n\n`；Anthropic `event: error` + `event: message_stop`；Responses `event: error` 后直接关闭、无 `response.completed`/`[DONE]`；Gemini `data: {"error":...}`。
  - 网关提交后不再发起新候选。
  - 200 头带 `x-should-retry: false`。
  - 真实 OpenCode 2.3.2 e2e（单独脚本）记录请求次数和是否重复。
- `gateway.test.ts`
  - 本地 key 校验（Bearer / x-api-key / x-goog-api-key / query）。
  - 路径/query 转发；`/inference/go/v1/models` 与 `/v1/models` 都重写到 `/inference/go/openai/v1/models`，不原样转发。
  - 认证头替换。
  - 管理接口同源/JSON/Host 校验。
  - 请求体大小限制。
  - 生产 `Bun.serve` 配置下，提交前 11~15 秒无字节、提交后 11~15 秒无 SSE 字节，连接不被 Bun 关闭。
  - `/usage`、`/health`、`/admin/config` 不含完整上游 key。
  - store 未就绪/不可用：`/usage` 返回 503 `store_unavailable`；`/health.initializing` 只在打开中为 true；永久失败（corrupt/legacy）为 false 且 `retryable=false`/`manualDeleteRequired=true`；busy/权限/io/磁盘/marker 写失败为 false 且 `retryable=true`。
  - `/health` 成功响应包含 `initializing:false`、`store.available`/`retryable`/`persisted`；`created-first`/`created-default` 的 `recovery.backupPath=null`，`backup-*` 非 null。
  - 页面资源与 CSP。
  - 占位值 401 + `generate.*` 不支持提示。
- `security.test.ts`
  - DNS rebinding：Host/Origin/Sec-Fetch-Site 对 `/`、`/health`、`/usage`、`/admin/config`、代理全部拒绝。
  - `GET /` 的跨站顶层导航允许；跨站 POST 和跨站静态资源拒绝。
  - 跨站 POST 拒绝。
  - 路径穿越/编码绕过/decode 异常。
  - 上游 3xx 不跟随。
  - 响应头 allowlist。
  - 上游错误 body 脱敏后转发。
  - 日志脱敏哨兵。
- `lifecycle.test.ts`
  - per-port refs/reload 30 秒 grace，45 秒以上在途流不被切断；已提交空闲流在 700s 以上、870s 以内不被 drain 提前切断，超过 `drainMaxMs` 才强制关闭（假时钟）。
  - 首进程 server 已起、store 未就绪时 `/health.clientKeyHash=null`；第二进程等待最多 2 秒，不把 null 当匹配；store 就绪后同 hash 才复用。
  - 端口复用同时校验 clientKeyHash + dataFileHash；同端口不同 dataFile/clientKey 不复用。
  - reuser 复用后 `activeProviderPort=existingPort`、provider 注册、`http.request` hook 注册、watchdog 启动；reuser 不新建 poller，同 storeKey 已有 owner poller 时复用。
  - owner 退出后 reuser watchdog 接管；多个 reuser 抢绑失败后继续 watchdog。
  - watchdog 探测 1 秒超时。
  - 不同端口切换；启动 port A -> 停止 A -> 启动 B，provider baseURL 跟随 B；活跃 port 停止且无其他 port 时 provider 被移除，不指向死端口。
  - A/B 同时存在：transform/hook 各一个；同 `dataFile` 共用一个 store 和一个 poller，不同 `dataFile` 各自 store/poller；A 的 refs=0 过 grace 后，B 仍能注入 clientKey、provider 仍注册。
  - A 停止 B 仍 owner：poller 绑定 B 的共享 store，继续轮询 B 的 keys；A 的 store.stop 不影响 B。
  - store 启动不可用 -> provider.registered=false；`POST /admin/store/retry` 成功后 provider 注册、hook 注入 clientKey、代理请求成功、owner poller 启动。
  - owner 启动 store 不可用 -> 5 秒自动 reopen 成功 -> provider/hook 恢复且 `ensurePoller()` 启动 poller。
  - 自动 reopen 与手动 retry 并发：single-flight，只打开一次；自动 reopen busy 用 250ms 超时并退避 5 秒；自动失败后在途 manual retry 用 2s 预算重试成功。
  - cleanup/reload 后 store 的 5 秒 mtime/自动 reopen 定时器停止；等待 5 秒不再 reopen；grace 内新 setup 到达时 `resume()` 恢复同步。
  - 在途自动 reopen 期间 cleanup：reopen 完成后结果被 `stopped` 丢弃，不注册 transform/hook、不启动 poller。
  - 最后一个 setup cleanup 后，旧页面 `POST /admin/store/retry` 返回 409，不 reopen、不重新注册 transform/hook。
  - cleanup 前已在途的手动 retry 完成在 `store.stop()` 之后：结果被丢弃，不注册；仅新 setup 到达并 `resume()` 后才允许 retry。
  - 旧 store cleanup 后新 setup 打开自己的 store，不受旧 `reopenInFlight` 影响。
  - owner 停止进入 grace：`owner=false`，poller 停止；grace 期间 retry/自动 reopen 不会重启 poller。
  - retry 两次或同一进程两个 Location、同 `dataFile`：该 key 只保留一个 poller。
  - 慢 reopen（busy >3 秒）期间 cleanup：`abortReopen()` 触发回滚，无未处理错误；lock DB 在 reopen 结束后才关闭，不留下 `-journal`/`-wal`/`-shm`。
  - reuser cleanup/reload 后 watchdog 停止；owner 随后退出，旧 watchdog 不再接管。
  - 运行中 store.available 变 false -> provider 被移除；retry 恢复后重新注册并恢复 hook。
  - reuser 本地 store 读失败 -> 5 秒 mtime 同步自动 reopen，恢复后 provider 回来；不依赖 owner 的 `/admin/store/retry`。
  - 运行中另一个 writer 持有锁导致本次管理写 `SQLITE_BUSY`：provider 保留，推理请求仍成功。
  - `.initialized` 写失败 -> retryable；修复后 retry 恢复 provider/hook/poller。
- `provider.test.ts`
  - 从源复制 chat 模型。
  - 每个模型都有本地 baseURL。
  - provider baseURL 缺失/非法 -> fail closed；不会保留源 URL。
  - 模型 baseURL 缺失/非法 -> 跳过。
  - mapBaseURL 拒绝 query/userinfo/http/未知前缀。
  - 会自己拼 URL 的模型包（Bedrock/Azure/Vertex 等）被跳过，不注册。
  - 源 provider/model/variant 的 apiKey/authToken/accessToken/gatewayApiKey/headers/body 哨兵不出现在 clone 结果。
  - provider settings 用 allowlist，不复制 `fetch`/`transport`/`tls`/auth。
  - provider 级 `headerTimeout=690000`/`chunkTimeout=900000` 通过 `ModelResolver` 的运行时合并生效；测试断言 effective timeouts，而不是只断言 clone 对象。
  - model/variant 不添加 timeouts；保留 `reasoningEffort`/`thinking`/`thinkingConfig`/`body.thinking` 等非认证字段。
  - variant 实际行为测试：选择 high/max 后请求体中的推理字段发生变化。
  - 保留 variants/capabilities/limit/cost。
  - 源缺失不注册；先无源、后有源时，下一次 transform 注册。
  - 先注册成功、后源消失或所有模型都不可映射：下一次 transform 必须移除 gateway provider。
  - `store.available=false` 时移除 provider；恢复后下一次 transform 重新注册。
  - 不修改 `opencode-go`。
  - `OPENCODE_DISABLE_FREE_MODELS`。
  - `skippedModels` 状态。
- `client-key.test.ts`
  - provider settings 只有占位值，不含真实 clientKey。
  - `http.request` hook 对三种协议设置正确头。
  - hook 同时校验 origin + path；A 活跃时发往 A 注入；切到 B 后发往 B 注入、发往 A 不注入；activeProviderPort undefined 不注入。
  - hook 原地修改 headers，不替换 Request。
  - `Generate.*`（text/image/decisions/video 各一条）不被覆盖，返回清晰 401。
- `dashboard.test.ts`
  - 标签 HTML 按文本显示。
  - 页面不出现完整上游 key。
  - CSP/资产。
  - store/provider 状态渲染。
  - `store.lockDB.ok=false` 显示“锁库不可用”，即使目录可写也不能显示正常。
  - `store.lockDB.manualDeleteRequired=true`（corrupt/legacy side files）显示停止进程后删除锁库的提示。
  - `store.lockDB.errorCode=busy/permission/io` 只显示重试/检查权限/磁盘，不能显示“删除锁库”。
  - `store.recovery.type="created-first"`、`keysLost=false` 不显示“key 已丢失”，只显示首次初始化。
  - `store.recovery.type="created-default"`、`keysLost=true` 显示“原 key 已丢失、clientKey 已更换”。
  - `store.retryable=true` 显示“重试打开存储”按钮；点击调用 `POST /admin/store/retry`。
  - `store.available=false`、`clientKey=null` 时不显示复制 key 按钮。
  - `provider.registered=false` 显示网关模型不可用提示。
  - `store.ok=false` 显示读取/保存错误；`store.ok=true` 且 `recovery.keysLost=true` 仍显示丢失警告。

- `line-count.test.ts`
  - 读取 `src/**/*.ts`，断言每个文件不超过 600 行。

### 10.2 集成测试

- 用 `Bun.serve` 启动假上游，按 key 返回不同状态/SSE。
- 用固定临时端口启动网关，测试真实 `fetch`；provider 的 baseURL 使用实际 `server.port`，不能是 `0`。
- 生产 `idleTimeout: 0` 配置下，提交前/提交后 11~15 秒无字节连接保持。
- 假 usage 接口返回每把 key 的 meters。
- 模拟慢 SSE、错误事件、连接中断、非 SSE JSON。
- 模拟 401/403/404/429/400/422 与混合结果，验证切换和最终状态。
- 模拟 provider-executed tool 请求，验证串行且无重复副作用。
- 两个网关进程共享同一数据文件。
- 真实 OpenCode 2.3.2 e2e：
  - 安装插件，页面添加 key。
  - OpenCode 选择 `opencode-api-gateway/<model>`，发送消息。
  - 无效 key 在前、真实 key 在后，验证对冲/切换。
  - 提交后杀上游（测试专用 upstream 环境变量），记录请求次数和是否重复。
  - 插件 reload 时在途流不中断。
  - owner 退出后 reuser 接管。

### 10.3 手工验收

- 安装到全局插件目录，重启 Desktop。
- 打开 `http://127.0.0.1:19891`，添加一把真实 key。
- 页面显示掩码、额度和状态。
- OpenCode 选择 `opencode-api-gateway/<model>`，发送一条消息。
- 添加一把故意无效的 key 放在真实 key 前面，确认请求仍成功，日志显示切换。
- 删除 key、排序，确认页面和请求行为变化。
- 重启 Desktop，确认数据文件持久化。
- 确认现有 `opencode-go` 和 `opencode-usage` 不受影响。

### 10.4 检查命令

- 在 `packages/plugins/opencode-api-gateway` 下：
  - `bun test`
  - `bun check --no-script`（或仓库约定的 typecheck）
- 不跑性能基准；本改动不在热路径。

---

## 11. 验收标准

| ID | 验收标准 |
| --- | --- |
| AC1 | 页面可添加、删除、排序 key；刷新/重启后仍在；写失败不显示成功 |
| AC2 | 所有 API/页面/日志不出现完整上游 key；本地 client key 不出现在 `/api/provider` |
| AC3 | 本地 client key 错误返回 401；正确时四种协议都能转发成功 |
| AC4 | `opencode-api-gateway` provider 出现在模型列表；模型数量等于 models.dev `opencode-go` 模板中**可映射、包不会自拼 URL、且启用**的 chat 模型数量；设置 `OPENCODE_DISABLE_FREE_MODELS` 时相应减少 |
| AC5 | 请求默认使用第一把可用 key；第一把 429/401 后同一请求在第二把成功，客户端只看到第二把的流 |
| AC6 | reasoning/元事件后失败，切换/对冲成功；可见内容提交后失败不发起新候选；含 provider-executed tool 的请求串行 |
| AC7 | 所有 key limited 返回 429 + 最早 retry-after（无有效值 60 秒）；所有 key invalid 返回 503；effectiveDeadline 返回 504；混合结果按 R7 表 |
| AC8 | 没有任何 key 时页面可添加第一把；代理返回 503 且提示页面地址 |
| AC9 | `/usage` 显示每把 key 的三个窗口和合并剩余；limited=100、invalid/no-go 不计入、unknown 单列；页面自动刷新 |
| AC10 | 数据文件默认路径正确；损坏时备份并新建；首启创建文件 `keysLost=false`，已有 store 丢失 `keysLost=true`；跨进程并发不丢 key；文件权限符合平台；读失败 `store.available=false`、`clientKey=null`，不生成内存 clientKey |
| AC11 | 所有路由拒绝 DNS rebinding/跨站；仅 `GET /` 顶层导航例外；管理写接口拒绝非 JSON |
| AC12 | 现有 `opencode-go`、Console、OAuth、`opencode-usage` 不受影响 |
| AC13 | `bun test` 全部通过；typecheck 通过；typecheck 使用副本 4 的插件类型 |
| AC14 | 网关只监听 127.0.0.1；端口冲突有明确处理；`/health.clientKeyHash=null` 时不参与复用，store 就绪后同 hash 才复用；reload/owner 退出用优雅 stop 等完 45 秒以上在途流和 postcommit idle（drain ≥ postCommitIdle+30s）；reuser 能接管；provider baseURL 跟随活跃 gateway port，port 停止后不会指向死端口 |
| AC15a | 网关在提交后不再发起新候选，不重复请求；提交后 attempt/reasoningBudget/effectiveDeadline 定时器清除 |
| AC15b | 四种协议提交后失败都使用非重试错误形状；分类器级和协议解析器级 spike 已通过（见 `docs/postcommit-spike.md`）；OpenCode 2.3.2 e2e 只发一次请求、无重复文本/tool call 仍是阶段 4 硬门禁；未通过不发布 |
| AC16 | 路径穿越/重定向/响应头 allowlist/错误 body 脱敏测试通过 |
| AC17 | 模型级 403/404 不误伤整把 key；恢复后可用 |
| AC18 | `ctx.generate.*`（text/image/decisions/video）使用网关 provider 时返回清晰 401，并写入 README 限制 |
| AC19 | 20 把 key、默认 `maxInflight=3` 下：无 reasoning 最晚约 185 秒、全程 reasoning 最晚约 545 秒（安全上界 645 秒），低于 660s 硬上限；20 把 key + 90s reasoning 下 1/2 并发自动回退 3；2 把 key + `maxInflight=1` 被接受；添加超过 `maxKeysForConfig` 的 key 返回 400；副作用串行 20 把也在 660s 内启动；测试用假时钟验证 |
| AC20 | `package.json` exports 明确；全局目录加载 smoke test 通过；安装目录不包含 `node_modules` junction |
| AC21 | 生产 `Bun.serve` 设置 `idleTimeout: 0`；提交前/提交后 11~15 秒无字节不被 Bun 关闭 |
| AC22 | provider fail-closed：不可映射的 baseURL、query/userinfo、源认证字段哨兵都不会进入网关 provider 或 `/api/provider` |
| AC23 | SQLite 互斥：写事务中暂停的 owner 持有 SQLite 写锁，新 writer 只能等待/503；进程死亡回滚的是 SQLite 锁状态；数据文件 rename 是实际提交点，rename 后 kill 的变更保留；两个竞争者只有一个写；不丢 key |
| AC24 | 含 provider-executed tool 的请求强制串行，任意时刻最多一个候选，不会重复触发 web search/文件搜索/网页抓取/code interpreter/MCP；OpenAI `web_search_options`（含 `{}`）/`background`/`store`、Anthropic `mcp_servers`、Gemini `fileSearch`/`retrieval` 等负例都有测试 |
| AC25 | SQLite 互斥：lock DB 缺失且无 side files 自动新建；缺失但有 side files 或损坏/旧 WAL/SHM 返回 503；`lockDB.manualDeleteRequired` 只对损坏/legacy side files 为 true，busy/权限/io/磁盘满只提示重试；损坏时 server 降级运行，页面可达；数据文件首启 `created-first/keysLost=false`，已有数据丢失 `created-default/keysLost=true`，损坏/超限 `backup-*/keysLost=true/backupPath`，`.initializing` 区分首启半写与已有损坏；README 明确“运行中禁止删除锁库” |
| AC26 | `POST /admin/store/retry` 在 busy/权限/io/磁盘/marker 写失败恢复后重新加载 keys、进程级 `ensureRegistrations()`/`ensurePoller()`；cleanup 后旧页面 retry 返回 409 且不重新注册；`store.available=false` 时 provider 移除，恢复后重新注册；`/health` 与 `/usage` 在 store 未就绪时返回定义好的降级字段/503；reuser 设置 active port、注册 provider+hook、不新建 poller，本地 store 通过 5 秒 mtime 自动 reopen；同一进程按 `dataFileHash` 共享 store，A/B 同 dataFile 共用一个 poller、不同 dataFile 各自一个，A 停止 B 活跃时 poller 使用 B 的 store；cleanup 停止 store 定时器、abort 在途 reopen、不重新注册；owner 停止立即 owner=false，grace 期间不重启 poller；运行中 lock DB busy 不移除 provider；两文件同时缺失按 `.initialized` 区分首启/丢失；port A→B 后 hook 注入新 port、不注入旧 port；marker 缺失 + `.initializing` 不存在 + 非空损坏按 `backup-corrupt` |

---

## 12. 风险与限制

1. 同一 workspace 的多把 key 共享额度，合并不增加容量；只有不同 workspace/账号才增加。
2. 内容开始输出后无法保证完全无感切换；只能尽量在提交前切换。
3. 对冲请求可能在慢 key 上产生重复生成/重复计费；只有第一个提交的内容会被使用，其他候选会被中止。默认 `hedgeDelayMs=5000`、`maxInflight=3`，最坏同时 3 个候选、约 3 倍 token 成本；小池可用 `maxInflight=1` 关闭对冲；20 把 key 要用 1 并发时需把 `reasoningBudgetMs` 降到约 30s（最坏约 605 秒）。
4. 不同套餐的百分比不能直接相加；页面显示“按 key 平均”。
5. 额度轮询有延迟；真实 429 仍然是兜底。
6. 多进程共用一个端口时，owner 退出后 reuser 依赖 watchdog 接管；接管有几秒空窗。
7. 数据文件是明文密钥；本机同用户的其他进程可读取。
8. 页面没有用户登录；依赖 127.0.0.1 + 全路由同源校验。
9. 插件跟随 OpenCode server 生命周期；Desktop 关闭则网关停止。
10. Plugin API 是实验性的，锁定 2.3.2；升级后需重新构建/测试。
11. 模型元数据来自 models.dev 的 `opencode-go` 目录项；目录缺失时 provider 不出现。
12. 上游 Go API 的路径、错误格式、限额策略可能变化。
13. `effectiveDeadline` 会按当前 key 数/并发自动提升，硬上限 660 秒；默认参数下 20 把 key 在无 reasoning 时最晚约 185 秒、全程 reasoning 时约 545 秒启动（安全上界 645 秒）。20 把 key + 90s reasoning 下 `maxInflight=1/2` 会被拒绝并回退 3；小池不受这个限制，按实际 key 数计算，添加 key 超过 `maxKeysForConfig` 会被 400 拒绝。
14. `headroom` 是启发式，不能保证请求绝不跨过限额。
15. Windows 下 `chmod` 无效果；依赖用户目录权限。
16. 非流式响应需要完整缓冲，超大响应可能占用内存；有 64 MiB 上限。
17. 提交后失败依赖协议错误形状映射为 `InvalidRequest`；AC15b 必须 e2e 验证。
18. Anthropic/Google 的上游认证头依赖 OpenCode 自身 `opencode-go` 的现有行为；需要用真实 key 验证三种协议。
19. `x-opencode-org-id` 是否需要未最终确认；已设计 workspaceID 回退。
20. provider-executed tool 请求强制串行，已避免多个 key 同时触发副作用；代价是这类请求最坏接近 660 秒，且单把 key 的思考预算被压到约 32.75 秒（20 把时）。
21. `attemptTimeoutMs=30s` 只管“连续无字节/事件”；`reasoningBudgetMs=90s` 管“只输出思考、没有可见内容”。两者分开后，35~60 秒才出可见文本的推理模型不会被 30 秒误杀；但 90 秒仍是一个上限。
22. `ctx.generate.*` 不支持网关 provider；使用该 API 的插件/工具需要换 provider。
23. `Bun.serve` 关闭 idleTimeout（设为 0）后，连接空闲完全由网关自己的定时器管理；如果网关逻辑漏掉某个定时器，连接可能一直挂着。
24. 网关 provider 的 `headerTimeout=690s`、`chunkTimeout=900s` 是为了覆盖最坏 660s 的串行等待；外部客户端不受这个设置保护。
25. SQLite 事务锁在写事务中进程被暂停时，其他 writer 会等到 `busy_timeout` 后返回 503；这是有意的“宁可不写也不并发写”。如果 owner 永久挂起，锁会一直被占用，需要重启/杀掉该进程；不会自动抢占正在写的事务。
26. 外部客户端 header timeout 可能短于 `effectiveDeadline`；README 要求调整客户端超时或降低 deadline。
27. 复用进程 owner 退出后，接管依赖 watchdog 的 5 秒轮询；期间请求可能失败。
28. 锁库只保证本插件正常并发写；运行中手动删除 `<dataFile>.lock.db` 会让两个进程各自持锁，必须先停止所有 gateway 进程。README 明确禁止运行中删除。
29. 锁库损坏不自动修复；必须停止所有进程后手动删除 `<dataFile>.lock.db` 及 `-journal`/`-wal`/`-shm`。数据文件保留。
30. 其他程序绕过插件直接修改数据文件不受 SQLite 锁保护。
31. SQLite 事务只提供互斥，不回滚数据文件 rename；rename 后、COMMIT 前进程死亡时变更保留，这是实际提交点。
32. reuser 没有本地 server，`POST /admin/store/retry` 只重试 owner 的 store；reuser 的本地 store 由 5 秒 mtime 同步自动 reopen，权限未恢复时仍需重启该进程。

---

## 13. 实施计划

### 阶段 0：脚手架

- 创建 `packages/plugins/opencode-api-gateway`。
- `package.json`（明确 `name`/`type`/`exports`/scripts/peerDependencies）、`tsconfig.json`、README 骨架、docs。
- 不新增运行时依赖；不执行 `bun install`。
- 创建 `node_modules/@opencode/plugin` junction 到 `../../../../plugin`（与 figma 包一致），确保 typecheck 使用副本 4 的类型。
- `tsconfig.json` extends `../../../tsconfig.json`，include `src`、`test`。
- 加一个 package exports smoke test：读取 `package.json`，断言 `exports["."]` 指向存在的 `src/index.ts`，并能 `import` 到 default setup。
- 加 `line-count.test.ts` 到测试脚本，阶段 0 就检查 `src/**/*.ts` 每文件 <=600 行；`store-lock.ts` 超限时继续拆 `store-lock-io.ts`。
- 安装到全局目录时必须排除 `node_modules`，不能把开发用 junction 复制过去；依赖由宿主 runtime 提供。

### 阶段 1：Store、配置、真实 key spike

- `config.ts`、`clock.ts`、`store.ts`、`redact.ts`。
- 数据文件、clientKey、CRUD、SQLite 互斥锁（BEGIN IMMEDIATE）、损坏恢复、写失败、读失败内存 key、mtime+size 同步、1 MiB 上限。
- **SQLite spike（先做）**：在副本 4 用目标 Bun 验证 `bun:sqlite` 打开 DB、`journal_mode=DELETE`、两个进程 `BEGIN IMMEDIATE` 互斥、`busy_timeout` 超时、kill 进程后回滚、锁库缺失/损坏 fail closed；结果写入 `docs/sqlite-spike.md`。
- 用一把真实 key 验证 `https://opencode.ai/zen/go/v1/usage` 是否需要 `x-opencode-org-id`；记录结论。
- 单元测试（假时钟/短值）。

### 阶段 2：网关骨架与页面

- `gateway.ts`、`admin.ts`、`proxy.ts` 基础路由、`/health`、`/admin/config`、静态资源。
- `Bun.serve({ idleTimeout: 0 })`；代理请求 `server.timeout(req, 0)`；11~15 秒无字节真实测试。
- 全路由本机请求校验 + `GET /` 顶层导航例外。
- 管理 API + 安全校验。
- `dashboard/` 页面。
- 测试。

### 阶段 3：Key 池与额度

- `pool.ts`、`usage.ts`。
- 轮询、聚合、选择、冷却、会话粘性。
- 测试。

### 阶段 4：代理、对冲、提交后错误 spike

- `upstream.ts`、`precommit.ts`、`protocols.ts`。
- 请求缓冲、四协议认证头、对冲、提交判定、全部失败处理。
- 副作用工具检测（web search/code interpreter/MCP 等）-> 本次请求 `concurrency=1`。
- 提交前 HTTP 状态表（400/401/403/404/408/409/425/429/5xx/3xx/网络）与混合结果表。
- reasoning/thinking 只缓冲；可见内容/副作用才提交。
- **AC15b spike（必须先做）**：
  - 用 AI SDK 协议解析器验证四种非重试错误形状：
    - OpenAI Chat：`error.code=400` + `[DONE]`
    - Anthropic：`invalid_request_error` + `message_stop`
    - Responses：`error` + `status=400` + `error.code=invalid_request_error`
    - Gemini：`error.code=400`
  - 断言 `reason._tag === "InvalidRequest"`、`isRetryable=false`、不是 `Transport`/`incomplete-stream`。
  - 用真实 OpenCode 2.3.2 + 测试 upstream 做 e2e：内容开始后关闭上游，断言只发一次请求、无重复文本/tool call。
  - 结果写入 `docs/postcommit-spike.md`。
  - 如果某个协议找不到非重试形状，回到评审，不直接进入下一步。
- 测试四种协议。

### 阶段 5：Provider 与 client key 注入

- `provider.ts`。
- 逐模型 baseURL 映射、fail closed、清理 provider/model/variant 的认证字段；保留 variant 的 reasoning/thinking 设置和 body 字段。
- `http.request` hook 注入真实 client key（origin + path 校验）。
- `Generate.*` 限制 + 统一 401。
- 负例：源认证字段/不可映射 URL 哨兵不进入 `/api/provider`。
- 测试。

### 阶段 6：集成与打磨

- 全局生命周期、per-port refs、reload grace、优雅 stop + 约 11.6 分钟 drain 上限、端口冲突、跨进程复用 + watchdog。
- 页面细节、日志脱敏、README（含 20 把 key 无 reasoning 185 秒 / 全程 reasoning 545 秒、3 倍成本、副作用工具串行、generate.* 限制）。
- `bun test`、typecheck。
- 手工 E2E。

### 阶段 7：安装

- 复制到 `C:\Users\zeng\.config\opencode\plugins\opencode-api-gateway`，排除 `node_modules`。
- 在全局 `opencode.jsonc` 增加插件条目（需用户确认）。
- 重启 Desktop，按验收标准逐项验证。

---

## 14. Implementation Contract（设计通过后、编码前细化）

| 规则 | 代码位置 | 正例测试 | 负例/篡改测试 | 验收证据 |
| --- | --- | --- | --- | --- |
| C1 上游 key 不出现在 HTTP 响应/日志 | `store.ts`、`gateway.ts`、`redact.ts` | 列表只返回掩码 | 注入哨兵 key，抓取所有 API/日志，断言不出现 | 测试输出 |
| C2 所有路由拒绝 DNS rebinding/跨站；写接口只接受同源 JSON；`GET /` 顶层导航例外 | `gateway.ts` | 同源 JSON 成功；跨站点链接打开 `/` 成功 | 跨站 Origin/Host/非 JSON/跨站静态资源失败 | 测试输出 |
| C3 代理必须校验本地 client key | `gateway.ts` | 正确 key 成功 | 错误/缺失 key 401 | 测试输出 |
| C4 提交后不再发起新候选 | `upstream.ts`、`precommit.ts` | 可见内容后错误不再请求第二把 | reasoning/元事件后错误会启动第二把 | 测试输出 |
| C5 所有候选失败才返回错误（effectiveDeadline 兜底） | `upstream.ts` | 前一把失败、后一把成功；默认 20 把全部启动 | 所有候选失败按混合结果表；全超时 504 | 测试输出 |
| C6 Provider 不依赖现有凭证；真实 clientKey 不进 settings | `provider.ts`、`client-key.test.ts` | `settings.apiKey` 为占位值，hook 注入真实 key | `/api/provider` 无真实 key；hook 不注入非网关 origin | 测试输出 |
| C7 数据文件路径/损坏恢复/跨进程锁 | `config.ts`、`store.ts` | 默认路径、重启持久化、并发添加不丢 key；SQLite 互斥锁 | 损坏文件备份并新建；写事务中暂停的 owner 阻塞新 writer；进程死亡回滚 | 测试输出 |
| C8 不修改 `opencode-go` | `provider.ts` | 源 provider 记录不变 | 对比 transform 前后 | 测试输出 |
| C9 只监听 127.0.0.1 | `gateway.ts` | 健康检查只在本机 | 外部地址不可达（手工） | 手工记录 |
| C10 请求体大小限制 | `gateway.ts` | 正常请求成功 | 超限 413 | 测试输出 |
| C11 页面不拼接用户输入 | `dashboard/` | 标签正常显示 | 标签含 HTML 时按文本显示 | 测试输出 |
| C12 额度聚合口径 | `pool.ts`、`aggregate.test.ts` | 两把 key 平均正确 | limited=100、invalid/no-go/unknown 分母正确 | 测试输出 |
| C13 四协议上游认证头 | `upstream.ts`、`protocols.ts` | OpenAI/Anthropic/Google 各自头正确 | 不发送错误协议的头 | 测试输出 |
| C14 对冲/超时/effectiveDeadline | `upstream.ts`、`hedge.test.ts` | 慢 key 不阻塞，第二个 key 提交；默认 3 并发 20 把无 reasoning 185s、全程 reasoning 545s 启动 | 全部失败/超时/429；1/2 并发在 90s reasoning 下回退 3；串行 20 把 660s 内启动 | 测试输出 |
| C15 提交后失败处理 | `upstream.ts`、`postcommit.test.ts` | 四种错误形状 `InvalidRequest`/非重试 | 真实 OpenCode e2e 只发一次请求 | e2e 记录 |
| C16 usage workspaceID 回退 | `usage.ts` | 不带 header 成功；401/403 带 header 重试 | 无 workspaceID 时提示 | 测试输出 |
| C17 所有读接口 Host/Origin | `gateway.ts` | 同源读取成功；`GET /` 顶层导航成功 | DNS rebinding Host 拒绝；跨站资源拒绝 | 测试输出 |
| C18 路径穿越/重定向/响应头 allowlist | `proxy.ts`、`security.test.ts` | 正常路径转发 | `..`/`%2e`/3xx/危险响应头被拒绝 | 测试输出 |
| C19 reload/server 生命周期/跨进程锁 | `index.ts`、`store.ts`、`lifecycle.test.ts` | reload 不切断 45 秒以上在途流；并发写不丢 key；owner 退出接管 | owner 退出/锁超时；clientKeyHash/dataFileHash 不一致不复用 | 测试输出 |
| C20 clientKey 不在 `/api/provider` | `provider.ts`、`client-key.test.ts` | settings 只有占位值 | hook 注入真实 key，API 无真实 key | 测试输出 |
| C21 聚合示例/口径一致 | `aggregate.test.ts`、`7.2` | 示例数字可复算 | 不一致即失败 | 测试输出 |
| C22 提交判定表完整 | `protocols.ts`、`protocols.test.ts` | 四协议内容/副作用/终止 | 元事件误判/漏判；response.failed vs incomplete | 测试输出 |
| C23 提交后计时器清除 | `precommit.ts`、`precommit.test.ts` | 提交后 870 秒长流不被截断 | attempt/reasoningBudget/effectiveDeadline 定时器不触发；keepalive 不重置 idle | 测试输出 |
| C24 `Generate.*` 限制 | `gateway.ts`、`client-key.test.ts` | 返回清晰 401 | 不误注入 clientKey | 测试输出 |
| C25 package exports/全局加载 | `package.json` | exports 指向 src/index.ts；import 成功 | 缺 exports 即失败 | 测试输出 |
| C26 读失败 store 不可用 | `store.ts`、`store.test.ts` | 读失败 `store.available=false`、`clientKey=null` | 不生成内存 clientKey；retry 后恢复并采用文件 key | 测试输出 |
| C27 SQLite 事务锁 | `store.ts`、`store-lock.test.ts` | `BEGIN IMMEDIATE` 串行化；写事务中暂停的 owner 阻塞新 writer；进程死亡回滚 | 两个竞争者并发只一个写；旧 owner 不写数据；不丢 key | 测试输出 |
| C28 Bun idleTimeout | `gateway.ts`、`gateway.test.ts` | 生产配置 11~15 秒无字节不断开 | 不用默认 10 秒；代理请求 `server.timeout(req,0)` | 测试输出 |
| C29 provider settings allowlist | `provider.ts`、`provider.test.ts` | 只保留安全字段 + mapped baseURL + 占位 key | 源 auth/headers/body/query/userinfo 哨兵不出现 | 测试输出 |
| C30 副作用工具串行 | `upstream.ts`、`hedge.test.ts` | 检到 provider-executed tool 时 `concurrency=1` | 任意时刻最多一个候选；不重复副作用 | 测试输出 |
| C31 提交前状态表 | `upstream.ts`、`hedge.test.ts` | 401/403/404/429/5xx 切换 | 400/422 不切换；3xx 502；混合结果正确 | 测试输出 |
| C32 reasoning 只缓冲 | `protocols.ts`、`precommit.test.ts` | reasoning 后错误可切换；reasoning-only 干净结束会提交 | 不把 reasoning 当可见内容提前提交 | 测试输出 |
| C33 安装排除 node_modules | 安装脚本/README | 全局目录可加载 | 全局目录不出现开发 junction | smoke test |
| C34 不复制会自拼 URL 的包 | `provider.ts`、`provider.test.ts` | 标准 AI SDK 包正常复制 | Bedrock/Azure/Vertex 等包被跳过 | 测试输出 |
| C35 variant 非认证设置保留 | `provider.ts`、`provider.test.ts` | `reasoningEffort`/`thinking`/`thinkingConfig`/body 保留，high/max 请求体变化 | 认证字段哨兵被删除；不添加 variant `name` | 测试输出 |
| C36 reasoning 预算 | `upstream.ts`、`precommit.test.ts` | 35/60s reasoning 后可见内容不被 30s 误杀 | 无限 reasoning 90s 后中止；提交后清 reasoningBudget | 测试输出 |
| C37 串行副作用 deadline | `upstream.ts`、`hedge.test.ts` | 20 把串行在 660s 内全部启动 | attempt=35/60/100s 也不静默 504 | 测试输出 |
| C38 2xx 错误状态映射 | `upstream.ts`、`hedge.test.ts` | SSE/非流式 JSON/JSON 数组的 401/429/403 切换，400 终端 | 不再统一按 400 或“含 error 就重试” | 测试输出 |
| C39 provider 跟随活跃 port | `provider.ts`、`client-key.ts`、`lifecycle.test.ts` | A 停 B 起后 provider baseURL 和 `http.request` hook 都指向 B | 发往旧 A 的请求不注入；无活跃 port、源消失、模型全跳过时都 `editor.remove` | 测试输出 |
| C40 provider 级 timeouts | `provider.ts`、`provider.test.ts` | 运行时 effective headerTimeout=690s/chunkTimeout=900s | model/variant 级不写死配置 | 测试输出 |
| C41 小池并发/最大 key 数 | `config.ts`、`admin.ts`、`pool.test.ts` | 2 把 key + maxInflight=1 被接受；页面显示 effective 配置 | 添加第 8 把 key 返回 400；20 把 key + 1/2 并发回退 3 | 测试输出 |
| C42 SQLite 互斥/存储恢复 | `store.ts`、`store-lock.ts`、`store-lock.test.ts` | 正常 DB 可读写；lock DB 缺失且无 side files 自动创建；`.initialized` 区分首启/已有数据；首启用 `.initializing` + 临时文件+rename 原子创建；数据文件缺失/损坏锁内恢复；`.initializing` 写失败 retryable、删除失败不阻塞、成功读取后清理 | 锁库损坏/旧 WAL/SHM 503 不自动重建；缺失但有 side files 503；两个 writer 串行；rename 前 kill 回滚、rename 后 kill 变更保留；首启半写文件不误报丢失；非空损坏无 initializing 不静默首启；两文件同时缺失但 marker 存在时 keysLost=true | 测试输出 |
| C43 锁内恢复 re-read | `store.ts`、`store-lock.test.ts` | 锁内重新 stat 后采用有效文件 | 两个进程不会连续备份/覆盖有效文件 | 测试输出 |
| C44 锁库状态页面 | `dashboard.ts`、`dashboard.test.ts` | `manualDeleteRequired=true` 显示手动删除提示；busy/权限/io 显示重试/检查；retryable 显示重试按钮 | 目录可写但锁库损坏时不能显示正常；busy/权限不能提示删除锁库 | 测试输出 |
| C45 数据文件恢复状态 | `store.ts`、`admin.ts`、`store.test.ts` | `created-first/keysLost=false`、`created-default/keysLost=true`、`backup-*/backupPath` 正确 | 不覆盖有效文件；不并发写；首启不误报丢失；备份路径可用于恢复 | 测试输出 |
| C46 锁库/数据文件降级契约 | `gateway.ts`、`dashboard.ts`、README、测试 | README 写明运行中禁止删除锁库；启动锁库损坏时 server 降级页面可达 | 缺 README 禁令、busy 误报删除、缺失恢复无状态均失败 | 测试输出 + README 文本断言 |
| C47 启动/健康/重试/provider 契约 | `index.ts`、`gateway.ts`、`provider.ts`、`client-key.ts`、`admin.ts`、`lifecycle.test.ts` | `/health.clientKeyHash=null` 不复用；store 就绪后同 hash 复用；busy 后 retry 恢复并注册 provider+hook+`ensurePoller()`；运行中 store 失效时移除 provider；port A→B 后 hook 跟随 | null 被当匹配、busy 永久降级、首启误报丢失、provider 残留、hook 仍旧 port 均失败 | 测试输出 |
| C48 reuser/retry/hook/busy 契约 | `index.ts`、`admin.ts`、`provider.ts`、`client-key.ts`、`store.ts`、`lifecycle.test.ts` | reuser 设置 active port、注册 provider+hook、不新建 poller；retry 恢复 hook；cleanup 后 retry 409；运行中 busy 不移除 provider；两文件同时缺失按 marker 判断；reuser 本地 mtime reopen；watchdog cleanup；同 dataFile 共享 store、poller 按 storeKey 一个；auto reopen 调 ensurePoller；cleanup 停 store 定时器、abort 在途 reopen；grace 取消时 resume；owner 停止立即 owner=false | reuser 无 provider、retry 缺 hook、busy 误移除、both-missing 静默首启、旧 watchdog 残留、A refs=0 破坏 B、auto reopen 无 poller、cleanup 后僵尸注册、retry 在 cleanup 后复活、poller 轮询旧 store、grace 期间 poller 重启、reload 后 store 未恢复同步均失败 | 测试输出 |

---

## 15. 评审记录

> 第 7-10 轮记录中的 `repairLock`/fence/generation/`.init` 等机制已在 v0.11 删除，只作历史，不代表当前方案。

| 轮次 | 评审人 | 结论 | 主要问题 | 处理 |
| --- | --- | --- | --- | --- |
| 1 | 独立评审子会话 | FAIL | 6 blocker、20 major、10 minor：四协议认证头、precommit 冲突、提交后重试、usage org header、DNS rebinding、baseURL fail-open、clientKey 暴露、reload/跨进程锁、超时、聚合口径、测试/契约不足 | 已修订为 v0.2 |
| 2 | 独立评审子会话 | FAIL | 12 个新问题：提交后定时器未清除、maxInflight/global 无法试完所有 key、Generate.text 不覆盖、hook 未校验 origin、provider baseURL fail-closed 未落地、lockfile TOCTOU、refs 非 per-port、AC15b 未执行、response.failed 语义冲突、测试真实计时器、package.json exports、store 读失败无 clientKey | 已修订为 v0.3：提交后清定时器 + post-commit idle；默认 20 key/5 inflight/3s hedge/30s attempt/180s global；Generate.text 明确不支持；hook 校验 origin+path；逐模型 baseURL fail closed；目录锁 token + 原子 rename；per-port refs + watchdog；四种非重试错误形状 + x-should-retry:false + spike；response.failed/incomplete 分开；假时钟；package.json exports；内存 clientKey；补 C23-C27 |
| 3 | 独立评审子会话 | FAIL | 2 blocker：Bun.serve 默认 10s idleTimeout；provider settings 仍 `...info.settings` 导致 baseURL/auth fail-open。7 major：锁释放 TOCTOU；reload 30s `stop(true)` 切断长流；401/403/404 切换语义未定义；reasoning 首 token 即提交；provider-executed tool 对冲可能重复副作用；`maxInflight=1..3` 与“试完所有 key”冲突；默认 3s/5 并发成本风险。另有 m1-m10 | 已修订为 v0.4：`idleTimeout:0`；provider settings/headers/body 全部 allowlist；目录锁心跳 + 原子 release；优雅 stop + 10 分钟 drain；提交前状态表；reasoning 只缓冲；副作用工具请求强制串行；并发/deadline 自动校验（默认 3 并发/5s hedge/240s deadline，20 把最晚约 185s）；`headerTimeout=690s`/`chunkTimeout=900s`；m1-m10 一并修复 |
| 4 | 独立评审子会话 | FAIL | 2 blocker：目录锁心跳仍可能覆盖新 owner、release 可能搬走别人的锁；Anthropic `mcp_servers`/Gemini `fileSearch`/`retrieval` 等副作用检测缺口。8 major：variant 非认证设置被清空、reasoning 30s 误杀、串行 20 把 deadline 缺口、2xx 流内 401/429 被当 400、402/未列出 4xx/混合结果缺口、provider/model timeout 生效路径说反、postcommit 只测分类器、provider 固定第一个 port | 已修订为 v0.5：目录锁改为单 `owner.json` + per-token 心跳/释放标记，不再 rename/删除锁目录；副作用检测改为保守规则；variant/model 保留非认证 settings/body/headers；拆分 `reasoningBudgetMs=90s`；串行请求按 660s 反推单候选上限；2xx 流内错误重新映射；补 402/未列出 4xx/混合表；provider 级 timeouts；协议解析器级 spike；provider 跟随活跃 port；m11-m17 一并修复 |
| 5 | 独立评审子会话 | FAIL | 2 blocker：lease 选举前身 stale 接管仍 `unlink` 共享 `owner.json`，存在删除新 owner 锁的竞态；OpenAI Chat 顶层 `web_search_options` 未触发串行。4 major：源消失/模型全跳过未移除 provider；非流式 2xx JSON 错误未状态映射；drain 700s < postCommitIdle 870s；`requiredAllKeysMs` 固定 20 把小池无法用 `maxInflight=1`。另有 m1-m9 | 已修订为 v0.6：改为 per-token lease + birthtime 选举，不删除共享锁文件；补 OpenAI 顶层副作用字段；transform 三处 `editor.remove`；非流式 JSON/数组复用状态映射；drain = max(700s, postCommitIdle+30s)；按当前 key 数计算 required 并引入 `maxKeysForConfig`；m1-m9 逐条修复 |
| 6 | 独立评审子会话 | FAIL | 1 blocker：lease 选举不是 fencing，写路径检查后暂停仍可并发 rename 丢 key。3 major：lease 排序 `birthtimeMs` 不是全序；`pid` 假阴性会赶走新鲜心跳 owner；`web_search_options: {}`/未知顶层键漏检。另有 m10-m18 | 已修订为 v0.7：目录锁改为 `bun:sqlite` `BEGIN IMMEDIATE` 事务锁，写数据与心跳在同一事务，暂停/崩溃由 SQLite 写锁/回滚处理；`web_search_options` 存在即串行 + OpenAI 顶层客户端 allowlist；m10-m18 逐条修复 |
| 7 | 独立评审子会话 | FAIL | 1 blocker：lock DB 损坏/删除时自动重建无跨进程互斥，可能双 writer 丢 key。1 major：数据文件损坏/超限恢复在锁外判断，两个进程可能连续备份有效文件。另有 m19-m27 | 已修订为 v0.8：lock DB 改为 `journal_mode=DELETE`，缺失/损坏/旧 WAL 全部 fail closed，不自动重建；新增一次性 `repairLock`；所有恢复路径在 SQLite 锁内重新 stat/re-read；补 configured/effective 示例、2 秒总预算、realpath、sqlite spike、store-lock 拆分、Responses exact-wire 终止、按当前 key 数示例 |
| 8 | 独立评审子会话 | FAIL | 1 blocker：generation 存在会被 release `DELETE` 的 `lock` 行里，repairLock 后第一次释放就丢 generation。3 major：DELETE journal 仍产生 `-journal` 未处理；数据文件缺失时 repairLock 不创建数据文件形成死循环；generation fence 不保护 in-flight 旧事务。另有 m31-m38 | 已修订为 v0.9：generation 移到独立 `meta` 表，release 只删 `lock` 行；DELETE journal 的 `-journal` 由 hot journal 恢复，repairLock 一并移动 `-journal`/`-wal`/`-shm`；repairLock 创建缺失数据文件；健康旧 DB 用 `BEGIN EXCLUSIVE` 预检，损坏 DB 要求手动移走后 repair；补 sqlite spike 附录、store-lock 拆分、lockDB 状态、exact-wire 措辞；m31-m38 逐条修复 |
| 9 | 独立评审子会话 | FAIL | 1 blocker：repair 文件在新 lock DB 之后写入，旧进程下一次写事务可能看不到 fence，重新双 writer。4 major：数据文件缺失两套矛盾规则；损坏 DB 的 confirm 语义自相矛盾；repair side files 仍是复制不是移动；首启非原子，第二个实例会 503/误触发 repair。另有 m43-m49 | 已修订为 v0.10：fence 先原子写、后移动/安装新 DB；每次 repair 生成新 generation，避免旧进程仍匹配；`meta.state='repair'` 要求 fence 必须存在；数据文件缺失统一为 fail closed + repair，运行中不自动创建；损坏 DB 永远手动移走，confirm 只用于缺失/旧 schema；side files 改 rename 移动；首启用 `.init` 互斥并等待；补 meta 行校验、fence 原子写、并发 repair 互斥、journal/repair/双首启测试、dashboard lockDB 用例、spike 唯一 token |
| 10 | 独立评审子会话 | FAIL | 2 blocker + 5 major，全部来自 repairLock/fence/generation/`.init` 恢复机制：一次性 confirm 可被复用、rename 覆盖、stale 接管非原子、失败不清理、查询阶段损坏分类、missing+fence 等 | 不再修这些边角：v0.11 删除 repairLock/fence/generation/`.init`/meta/心跳整套恢复；锁库只做 SQLite 互斥，缺失自动创建、损坏 503 手动删除；数据文件缺失/损坏在锁内创建/备份恢复 |
| 11 | 独立评审子会话 | FAIL | 无 blocker；4 major：README 未写运行中禁止删除锁库；`lockDB` 无法区分损坏/busy/权限；数据文件缺失恢复无状态；C 表缺这些验收。另有 m59-m61 | 已修订为 v0.12：README 写明禁令；`lockDB` 增加 `errorCode`/`manualDeleteRequired`；server 降级页面可达；增加 `store.recovery/keysLost`；明确 rename 是提交点；lock DB 缺失+side files 503；补 C46 和 README 断言 |
| 12 | 独立评审子会话 | FAIL | 1 blocker：server 先起、store 后开，端口复用需要 clientKeyHash 但此时没有；`/health` null 语义未定义。4 major：busy 后无重试；首启误报 keysLost；运行中 store 失效 provider 不注销；C46 未覆盖且 `server.ts` 不存在。另有 m66-m68 | 已修订为 v0.13：两阶段启动 + health null 永不匹配；`/admin/store/retry`；`state.initialized` 区分首启/丢失；provider transform 检查 store.available；补 C47；定义 `/health`/`/usage` 降级字段、backup keysLost、移除内存 clientKey |
| 13 | 独立评审子会话 | FAIL | 1 blocker：reuser 复用后未设置 activeProviderPort，provider 被移除。4 major：retry 未恢复 hook；运行中 busy 的 available 未定义；两文件同时缺失时 state 丢失；C47 覆盖不足。另有 m70-m72 | 已修订为 v0.14：reuser 设置 active port/注册 hook/不启动 poller；retry 幂等恢复 provider+hook；busy 不置 available=false；锁库 state 改为独立 `.initialized` marker；补 C48、health initializing 语义、/usage/retry hook 测试 |
| 14 | 独立评审子会话 | FAIL | 无 blocker；2 major：hook 的 gatewayOrigin 未定义/不跟随 active port；C47/C48 指向不存在的 client-key.ts 且缺 admin/provider。另有 m73-m78 | 已修订为 v0.15：hook 每次用当前 activeProviderPort 计算 origin，补 A→B 正反测试；5.1 增加 client-key.ts，C39/C47/C48 补 admin/provider；首启原子创建；health 永久/可重试分类；ensurePoller 幂等；cleanup 停 watchdog；补 persisted/backupPath；reuser mtime 自动 reopen |
| 15 | 独立评审子会话 | FAIL | 无 blocker；4 major：全局 transform/hook 被 per-port refs=0 dispose；5.3 仍有两套数据创建规则；marker 写失败状态/恢复不完整；auto reopen 不启动 poller。另有 m83-m87 | 已修订为 v0.16：transform/hook/poller 提升为进程级单例；删除旧 open(wx)/统一恢复规则；增加 `.initializing` 标记区分半写与损坏；marker 失败 retryable；auto reopen 调 ensurePoller；补 A/B 单例、single-flight、io、store.ts 合同 |
| 16 | 独立评审子会话 | FAIL | 无 blocker；1 major：cleanup 未停止 store 的 5 秒 mtime/自动 reopen 定时器，旧实例可在 refs=0 后重新注册 transform/hook。另有 m89-m92 | 已修订为 v0.17：store 增加 `stop()`，cleanup 停定时器、等待在途 reopen 并丢弃结果；auto reopen 检查 `stopped`/`registrations.refs`；`.initializing` 写/删失败闭环；补 io、manual retry 2s 重试、owner 立即置 false |
| 17 | 独立评审子会话 | FAIL | 无 blocker；2 major：cleanup 后 `/admin/store/retry` 未检查 stopped/refs，可重新注册全局 hook；进程级 poller 未绑定具体 store，A 停 B 活跃或不同 dataFile 时轮询错 store。另有 m95 | 已修订为 v0.18：retry 增加生命周期门禁（409）并在成功前复查；store 提升为按 `dataFileHash` 进程级共享，poller 按 storeKey 协调/重绑；stop 增加 abortReopen，关闭前等待 settle |
| 18 | 独立评审子会话 | PASS | 无 blocker、无 major；仅 m96-m99（同 port 不同 dataFile、多 setup transform store 归属、`/admin/config` store 来源、检查与 ensure 的同步性） | 可进入编码；m96-m99 写入 `implementation-contract.md` 并在实现/测试中关闭 |

---

## 16. 待确认/待验证

以下不是阻塞项，但必须在对应阶段用真实环境验证并记录：

1. `https://opencode.ai/zen/go/v1/usage` 是否必须带 `x-opencode-org-id`。
   - 现有 `opencode-usage` 插件 README 表示 API key 单用即可；仓库 `usage-limits.ts` 对 OAuth 会带该头。
   - 阶段 1 用真实 key 验证；需要时使用页面可选的 workspaceID。
2. 提交后失败的非重试错误形状。
   - 分类器级和协议解析器级 spike 已完成：四种形状都映射为 `InvalidRequest`/非重试，见 `docs/postcommit-spike.md`。
   - 真实 OpenCode 2.3.2 + 测试 upstream 的 e2e 仍是阶段 4 硬门禁；未通过不发布。
3. 三种上游协议的认证头在真实 key 下的表现。
   - 阶段 4 用真实 key 分别发 OpenAI/Anthropic/Google 请求。
4. `OPENCODE_DISABLE_FREE_MODELS` 的精确行为是否需要在网关 provider 复刻。
   - 阶段 5 对比内置 `opencode-go`。
5. `attemptTimeoutMs=30s`（无事件）和 `reasoningBudgetMs=90s`（纯思考）对用户实际模型的命中率。
   - 阶段 6 用 2~3 个真实模型观察 reasoning 持续时间和首可见内容时间；必要时调整默认值或 README 建议。
