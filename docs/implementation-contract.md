# opencode-api-gateway 实现合同

- 设计基线：`docs/plan.md` v0.18（第 18 轮独立评审 PASS）
- 实现范围：只改 `D:\zeng\code\opencodez\4`
- 总合同：`plan.md` 第 14 节 C1-C48；本文件只补充第 18 轮 minor 的锁定规则（C49-C52）。
- 每条规则都必须有正例和负例测试；报告时按编号给出测试输出。

## C49 同 port grace 复用必须同 storeKey

- 代码位置：`src/index.ts`、`src/lifecycle.ts`、`src/store.ts`
- 规则：grace 内重新 setup 只有在 `port` 相同且 `dataFileHash` 相同才复用 `ServerState`/store；同 port 不同 `dataFileHash` 不复用、不热切换，setup 失败并要求重启进程。
- 正例：同 port 同 dataFile 重载后 refs 恢复、store 继续同步。
- 负例：同 port 不同 dataFile 时不得使用旧 store；测试断言 setup 失败且旧 store 未被新配置读取。
- 证据：`lifecycle.test.ts` 输出。

## C50 transform/hook 使用 activeStoreKey

- 代码位置：`src/provider.ts`、`src/client-key.ts`、`src/index.ts`
- 规则：进程级 `activeStoreKey` 是 transform/hook 取 store 的唯一来源；active port 变化、owner 接管、reuser 探测成功时同步更新。active port 在本进程时取该 ServerState 的 storeKey；复用其他进程时取本 setup 的 storeKey。
- 正例：多 setup + reuser + 不同 dataFile 时，hook 注入 activeStoreKey 对应 store 的 clientKey，transform 检查同一 store。
- 负例：activeStoreKey 未更新或指向已停止 store 时，不得注入旧 clientKey/注册 provider。
- 证据：`provider.test.ts`、`client-key.test.ts`、`lifecycle.test.ts` 输出。

## C51 /admin/config 字段来源一致

- 代码位置：`src/admin.ts`、`src/dashboard.ts`
- 规则：`/admin/config` 的 `port`/`baseURLs`/`dataFile`/`dataFileHash`/`clientKey`/`store`/`keys` 全部来自 **serving server** 的 ServerState/store，不混用 active port 的 store。
- 正例：A/B 不同 dataFile 时，A 页面返回 A 的 dataFile/clientKey/store，B 页面返回 B 的。
- 负例：config 中 `port` 与 `dataFile`/`clientKey` 来源不一致即失败。
- 证据：`gateway.test.ts`、`dashboard.test.ts` 输出。

## C52 生命周期检查与 ensure 同同步段

- 代码位置：`src/admin.ts`、`src/store.ts`、`src/lifecycle.ts`
- 规则：retry/auto reopen 成功后的 `store.stopped`/`storeRefs>0`/`registrations.refs>0` 检查与 `ensureRegistrations()`/`ensurePoller()`/`ctx.provider.reload()` 调度必须在同一个同步段完成，中间不得 `await`；需要异步的部分放在检查之前。
- 正例：检查通过后立即 ensure，cleanup 无法插入。
- 负例：检查后 `await` 再 ensure 视为失败；补“检查后 cleanup 插入”测试。
- 证据：`lifecycle.test.ts` 输出。

## C53 Route 单一来源

- 代码位置：`src/routing.ts`、`src/gateway.ts`、`src/proxy.ts`、`src/upstream.ts`、`src/security.ts`、`src/client-key.ts`
- 规则：本地路径只能由 `routeFor(localPath, search)` 解析成 `Route`。Gateway 解析一次并传给 proxy；proxy 和 `buildUpstreamRequest` 只消费 `Route`，不得再次解析或重写。`client-key` 是唯一例外，它调用同一个 `routeFor`，不得另写路由表。`protocolFor` 只是 `routeFor(...)?.protocol ?? "unknown"` 的只读包装。
- 正例：cc openai / cc anthropic 路径得到正确 upstream、protocol、上游路径。
- 负例：未知路径、跨协议配对、`/inference/cc/*` 非白名单路径必须 404；不得回退到 Go。
- 证据：`routing.test.ts`、`security.test.ts`、`proxy.test.ts` 输出。

## C54 按上游隔离 key 池

- 代码位置：`src/store.ts`、`src/pool.ts`、`src/proxy.ts`、`src/admin.ts`、`src/lifecycle.ts`、`src/usage.ts`
- 规则：生产代码只能把 `store.keysFor(upstream)` 交给对应 `Pool.sync` 和 `UsagePoller`；`store.keys` 只用于测试和总数展示。Admin 的 `/usage`、添加、删除、排序只同步所属上游；proxy 提交后只有 Go 触发 usage 刷新。
- 正例：Go 请求只使用 Go key，cc 请求只使用 cc key；cc key 增删排序不影响 Go pool。
- 负例：Go usage fetcher 收到 cc key、cc 上游出现 Go key、`/usage` 两个区块串池，均视为失败。
- 证据：`store.test.ts`、`proxy.test.ts`、`gateway.test.ts`、`lifecycle.test.ts` 输出。

## C55 DataFile v2 迁移 fail-closed

- 代码位置：`src/store-file.ts`、`src/store.ts`、`src/store-recovery.ts`
- 规则：v1 读取时补 `upstream: "go"`，只读打开不改写；v2 缺失/未知 `upstream` 按损坏处理；读取阶段不执行 20 把上限；重复 key id 按损坏处理；cc 记录的 `workspaceID` 丢弃；`emptyData()` 写 v2；不支持降级。
- 正例：v1 的 id/label/key/workspaceID/created 原样保留，下次写入变 v2。
- 负例：v2 缺 `upstream` 不得被静默归入 go；21 把 v1 文件不得被判损坏。
- 证据：`store.test.ts` 输出。

## C56 认证、会话头、org 头按上游

- 代码位置：`src/routing.ts`、`src/upstream.ts`、`src/client-key.ts`、`src/proxy.ts`
- 规则：go openai/anthropic/google 分别用 Bearer/x-api-key/x-goog-api-key；cc openai/anthropic 都用 Bearer。`x-opencode-session` 只对 go 注入；`x-opencode-org-id` 只在 go 且 key 有 workspaceID 的 401/403 重试中携带。注入前删除客户端认证头。
- 正例：五种组合的头完全正确；cc `/messages` 是 Bearer。
- 负例：cc 请求出现 `x-api-key`、`x-opencode-session`、`x-opencode-org-id`，或 Go 请求出现 cc key，均失败。
- 证据：`client-key.test.ts`、`proxy.test.ts`、`routing.test.ts` 输出。

## C57 Command Code 端点白名单

- 代码位置：`src/routing.ts`、`src/security.ts`
- 规则：cc 只允许四个本地端点：openai `/chat/completions`、openai `/models`、anthropic `/messages`、anthropic `/models`；不做 `*` 通配，不允许跨协议配对。
- 正例：四个端点分别映射到上游 `/provider/v1/{chat/completions,models,messages}`。
- 负例：`/inference/cc/openai/v1/anything`、`/inference/cc/anthropic/v1/chat/completions` 必须 404。
- 证据：`routing.test.ts`、`security.test.ts` 输出。

## C58 Provider overlay 下放与 cc 模型合成

- 代码位置：`src/provider.ts`
- 规则：Go provider 级 `compatibility`/`headers`/`body`/`compaction`/`cache` 必须递归/大小写不敏感地下放到每个 Go 模型后再清空 provider 级，保证 Go 有效值等价、cc 不继承。cc 模型必须补齐 `Model.Info` 必填字段；本地 id 由上游 id 稳定派生，冲突跳过，`#` 跳过；`OPENCODE_DISABLE_FREE_MODELS` 只过滤 Go；无 Go source 但 cc 目录非空仍注册。
- 正例：provider cache `{warming}` + model cache `{ttl}` 合并后两者都在；cc 模型无 Go overlay。
- 负例：cc 模型带 Go header/body、无 source 时不注册、id 冲突静默覆盖，均失败。
- 证据：`provider.test.ts` 输出。

## C59 cc 目录生命周期

- 代码位置：`src/catalog.ts`、`src/lifecycle.ts`
- 规则：目录进程级一份，启动即刷新，之后每 1 小时刷新；单飞；失败保留旧缓存；`stop` abort 在途请求；刷新完成回调必须通过 `registrations.refs > 0`、`store.available`、`canRetryStore` 门禁才允许 `reloadProvider`。请求固定 origin、`redirect: "manual"`、10 秒超时、1 MiB 上限、不带认证头。
- 正例：fake clock 推进 1 小时触发刷新；失败后旧模型仍可用。
- 负例：cleanup 后完成的刷新重新注册 provider，视为失败。
- 证据：`catalog.test.ts`、`lifecycle.test.ts` 输出。

## C60 错误脱敏

- 代码位置：`src/redact.ts`、`src/proxy.ts`
- 规则：terminal 错误 body 和日志返回前必须脱敏；secrets 包括当前 key、当前池全部 key、client key；并做 `oc_sk_*`、`Bearer *`、`sk-*` 正则兜底和 JSON 递归替换。
- 正例：上游错误 body 回显 key 时，客户端只看到 `[redacted]`。
- 负例：任一处日志或响应出现完整 key 即失败。
- 证据：`proxy.test.ts`、`redact.test.ts` 输出。

## C61 对外统一 URL，由模型名决定上游

- 代码位置：`src/routing.ts`、`src/provider.ts`、`src/proxy.ts`
- 规则：公开 URL 固定为 `/v1`、`/anthropic/v1`、`/google/v1beta`；`cc-*` 模型走 cc，其余走 go。cc 模型在 `/v1` 只允许 `/chat/completions`，在 `/anthropic/v1` 只允许 `/messages` 与 `/models`，Gemini 基座不接 cc。网关必须把 `cc-*` 还原成上游原始 id 再转发。
- 正例：`/v1/chat/completions` + `cc-deepseek-deepseek-v4.1-flash` 发往 `api.commandcode.ai/provider/v1/chat/completions`，body model 为 `deepseek/deepseek-v4.1-flash`。
- 负例：`/google/v1beta` 上的 cc 模型、`/v1/responses` 上的 cc 模型必须 400，不得回退到 Go。
- 证据：`routing.test.ts`、`proxy.test.ts`、`provider.test.ts` 输出。

## C62 单一 key 列表与平台字段

- 代码位置：`src/admin.ts`、`src/dashboard/*`
- 规则：`/usage` 返回单个 `keys[]`，每项必须带 `upstream`；`combined.{go,cc}` 只做汇总。页面不得再按上游拆成两套列表或两套 URL；新增 key 用一个表单并通过平台字段区分，排序仍只作用于同一上游内部。
- 正例：Go 与 cc 各一把 key 时，页面列表两项、平台标签正确，`combined.cc.rolling` 为 null。
- 负例：页面出现两套 key 列表、两套 base URL，或 cc key 被当成 go 排序/使用，均失败。
- 证据：`gateway.test.ts`、页面渲染检查输出。

## C63 热重载与多 location 重新注册 provider transform

- 代码位置：`src/lifecycle.ts`
- 规则：OpenCode 按 location 分别加载插件并各自持有 `Context`。注册必须按 location 分开保存，每个 location 的 transform/hook 独立；任何 key、store、catalog、active port 变化必须重载全部 location，不能只重载最后一个。同一 location 热重载时旧注册必须 dispose 后重新注册；并发 setup 必须串行；cleanup 只能释放与自身 `Context` 匹配的注册。
- 正例：两个 location 各有 provider；增删 key 后两个 location 的模型列表都变化；同一 location 连续两次 setup 后注册数仍为 1。
- 负例：热重载后 provider 消失、只刷新最后一个 location、旧 cleanup 清空新注册，均失败。
- 证据：`lifecycle.test.ts` 输出。

## C64 Command Code 额度读取

- 代码位置：`src/cc-usage.ts`、`src/usage.ts`、`src/admin.ts`、`src/dashboard/*`
- 规则：额度只来自官方 CLI 使用的 `/alpha/*` 账号接口，`Authorization: Bearer <cc key>`；固定 origin、`redirect: "manual"`、10 秒超时、1 MiB 上限、不带其它头。5 小时窗口与每周窗口按 `used/cap` 计算；月度窗口只能用 `usage/summary.totalCost` 与该月剩余金额合成，缺少周期起点时该窗口必须为 `null`。读取失败只写显示错误并让该 key 退避 10 分钟，**不得**改变 key 的 invalid/no-go/limited 状态。
- 正例：`used 2 / cap 20` 显示 10%；`used 5` 加剩余 `$17` 显示约 22.7%；同账号第二把 key 复用同一份快照，不再重复请求。
- 负例：无窗口数据时伪造 0%、把 401 当成 key 失效、用量失败让 key 停止被选中、错误信息回显 key，均失败。
- 证据：`cc-usage.test.ts` 输出。

## C65 三级模型 × 三档强度

- 代码位置：`src/tiers.ts`、`src/provider.ts`、`src/tier-route.ts`、`src/proxy.ts`
- 规则：对外只注册 `opus`/`sonnet`/`haiku` 三个模型，每个带 `low`/`medium`/`high` 三个 variant。
  九宫格每格存 `{ go: { id, effort }, cc: { id, effort } }`：
  **每格都必须同时能选模型和思考强度**，因为模型各自支持的强度集合不同
  （实测有 13 种组合，还有模型完全不支持强度）。
  页面只提供该模型真正接受的强度值；没有强度的模型只给一个 "none"。
  variant 携带的 `reasoningEffort` 只用来告诉网关用户选了哪一档；
  真正发出的强度来自该格存储的 effort；该格 effort 为 null 时从 body 里删除 `reasoning_effort`。
  旧版本把 model id 直接存成字符串，读取时必须升级为 `{id, effort}` 而不是判为损坏。
- 正例：模型支持 `low/high/max` 时页面只给这三个；选 `high` variant 后上游收到该格存的 effort。
- 负例：每格只能选模型不能选强度、给不支持强度的模型写 effort、把旧字符串映射判为损坏，
  均失败。
- 证据：`provider.test.ts`（每模型 efforts、旧格式升级）、`tier-route.test.ts`、
  `dashboard.test.ts`（四个下拉、none 选项）输出。
- 本条替代 C58 中「复制 Go/cc 模型清单」的模型形态，以及 C61 中 `cc-*` 本地 id 规则。

## C66 Go 优先、按格回退、开关

- 代码位置：`src/tier-route.ts`、`src/proxy.ts`、`src/config.ts`、`src/lifecycle.ts`、`src/store-file.ts`
- 规则：一格先走 Go 池；仅当该格 Go 池没有可用 key（全被限流/失效/未配置）时才回退到
  该格映射的 CC 模型，并且必须用 cc 自己的路由（origin、`/provider/v1` 路径、Bearer）。
  没有配 CC 映射就只走 Go，绝不借用其它格的映射。两格都不可用才返回 503。
  **真正的开关是插件配置 `options.enabled`**（OpenCode 官方插件选项，默认 true）：
  为 false 时 `setupPlugin` 立即返回空 cleanup，不建 store、不监听端口、不注册模型、
  不发起任何上游请求。页面里不再有自己的开关按钮，因为页面只有在网关运行时才存在。
  数据文件 v3 只保留 `enabled` 字段兼容旧文件，真正的启停以配置为准。
  `tiers` 缺失时用出货默认九格。
- 正例：Go 返回 429 后请求落到 `api.commandcode.ai`；`"enabled": false` 后端口无监听、模型列表为空。
- 负例：Go 有可用 key 却走 CC、CC 映射为空却落到 CC、`enabled: false` 仍打开端口或注册模型，均失败。
- 证据：`tier-route.test.ts`、`store.test.ts`、`proxy.test.ts`、`gateway.test.ts` 输出。

## C67 一处额度：逐 key 平均

- 代码位置：`src/admin.ts`
- 规则：`/usage` 只对外给 `combined.{rolling,weekly,monthly}` 三个数；每个窗口独立对所有
  key（两个平台一视同仁）的**原始** meter 求平均，再四舍五入到一位小数。没有该窗口数据的 key
  不计入该窗口，绝不当作 0。不得先按平台各自取整再平均两个数（会产生 0.1 的二次舍入误差）。
- 正例：两把 key 的月度值为 `67` 与 `0.884`，结果必须是 `33.9`。
- 负例：先按平台取整再平均得到 `34`、把无数据当成 0、只统计一个平台，均失败。
- 证据：`combined-usage.test.ts`、`gateway.test.ts` 输出。
- 本条替代 C62 中 `combined.{go,cc}` 的形状。

## 验收顺序

1. `bun typecheck`（包目录）
2. `bun test`（包目录）
3. 与 `plan.md` AC1-AC26 和 `upstreams-v2.md` AC1-AC28 对照，逐条记录证据
4. 阶段 4 e2e（真实 OpenCode 2.3.2 + 测试 upstream）仍是发布硬门禁
5. 真实 Command Code key 的人工验收单独记录，不作为自动测试的替代
