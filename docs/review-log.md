# opencode-api-gateway 评审记录

本文件记录独立评审的轮次、结论、问题与处理。评审人只读方案与代码，不修改文件。

> 历史说明：第 7-10 轮出现的 `repairLock`/fence/generation/`.init` 等自动恢复机制已在 v0.11 整体删除；这些记录只作历史，不代表当前方案。

## 评审规则

- 每轮基于最新方案与仓库最新状态。
- 评审人一次给出全部问题，标注严重级别：blocker / major / minor。
- 只有没有 blocker 和 major 时才判定 PASS。
- 修改后再次独立评审，直到 PASS。

## 轮次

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

## Minor 明细

> 以下 m31/m38/m43-m49 涉及的 `repairLock`/fence/meta/`repairRequired` 已在 v0.11 删除，只作历史。

### 第 4 轮

| 编号 | 问题 | 处理 |
| --- | --- | --- |
| m11 | variant 没有 `name` 字段 | 已删除 variant `name`，只保留 `id`/settings/headers/body |
| m12 | clone 未明确保留 model 元数据 | 已改为 `{...model, providerID, canonical, settings, headers, body, variants}`，保留 modelID/name/type/family/compatibility/capabilities/limit/cost/time/status/enabled |
| m13 | 端口 0 测试与 mapBaseURL 实际端口 | 已改为固定临时端口/`server.port`，禁止把 `0` 写进 provider baseURL |
| m14 | generate.decisions/video 未测 | 已要求 text/image/decisions/video 各一条 401 |
| m15 | 风险编号/3xx 不可达行 | 已重排 1..27；删除“全部 3xx”不可达行 |
| m16 | transform 顺序无保证 | 已加 setup 后 1s 有界重试（最多 3 次，cleanup 取消） |
| m17 | spike 不可复现 | `postcommit-spike.md` 附录保留完整测试代码和命令 |

### 第 5 轮

| 编号 | 问题 | 处理 |
| --- | --- | --- |
| m1 | lastUsedAt/lastStatus/usageError 更新规则缺失 | 已在 5.4 写死更新/清除规则 |
| m2 | reasoningBudget 与 attemptTimeout 语义重叠 | 已规定 reasoningBudget 从候选启动计时、必须 >= attemptTimeout，不足自动提升 |
| m3 | spike 未测完整线形 | 已说明 data 帧与命名事件对解析器等价；exact-wire 字节断言留到阶段 4 `postcommit.test.ts` |
| m4 | 示例固定 19891 | 已在 /health、/admin/config 说明返回实际 server.port/active port |
| m5 | typecheck 脚本可疑 | 已注明与 figma 包一致，阶段 0 实际执行验证，不行改用 `bun run typecheck` |
| m6 | providerStatus 全局 vs per-port | 已明确 /admin/config 返回 active port 状态，状态仍按 port 保存 |
| m7 | 半截 JSON 测试时序 | 已明确“刚写入不删、超过 90 秒且无心跳才回收” |
| m8 | 读取无 1MiB 上限 | 已加 stat 预检，超限按损坏文件备份并新建 |
| m9 | /inference/go/v1/models 可能 404 | 已改为本地重写到 /inference/go/openai/v1/models，不原样转发 |

### 第 6 轮

| 编号 | 问题 | 处理 |
| --- | --- | --- |
| m10 | “永远不删除 lock 目录”与 `rmdir` 矛盾 | 已改用 SQLite 锁 DB，不再有目录/`rmdir` |
| m11 | exact-wire 测试计划没条目 | 已在 `postcommit.test.ts` 清单加入四种协议字节级断言 |
| m12 | `near` 与模型级 403/404 状态不完整 | 已补 `near` 规则；403/404 不写整把 key 状态，页面单列 modelCooldowns |
| m13 | 源消失未清 `status.error`/`skippedModels` | `!source` 分支已清空并写明确错误 |
| m14 | postCommitIdle=0 时 drain 仍 700s | 已改为 idle=0 时 drain=1 小时 |
| m15 | R3 仍写“mkdir 锁” | 已改为 SQLite 事务锁 |
| m16 | `/admin/config` 的 requiredAllKeysMs 会过期 | 已改为每次读取/增删 key 时重算 |
| m17 | 5 秒宽限用进程 `createdAt` | SQLite 方案已删除 lease/createdAt |
| m18 | 20 把 key 回退 3 并发只写日志 | `/admin/config` 返回 configured/effective maxInflight，页面提示已回退 |

### 第 7 轮

| 编号 | 问题 | 处理 |
| --- | --- | --- |
| m19 | `/admin/config` 示例缺 `configured` | 已补 `gateway.configured.maxInflight`，示例改为 2 把 key + maxInflight=1 |
| m20 | 获取/忙重试无总时限 | 已明确获取/写入共享 2 秒总预算，超时 503 |
| m21 | SQLite/BEGIN IMMEDIATE/WAL 未 spike | 已完成 `docs/sqlite-spike.md`：Bun 1.4.4 下 A 持锁 B busy、A 提交后 B 获取、C 被 kill 后 D 获取；`journal_mode=DELETE` 无 WAL/SHM |
| m22 | lock DB 路径未规范化 | 已要求父目录 realpath/Windows 大小写统一，无法规范化 fail closed |
| m23 | WAL/SHM 备份与权限 | 已改用 `journal_mode=DELETE`，旧 WAL/SHM 存在时 fail closed |
| m24 | idle=0 时 drain=1 小时仍截断 | 已在 README/AC 明确 1 小时上限 |
| m25 | store.ts 可能超过 600 行 | 已拆出 `store-lock.ts` |
| m26 | Responses exact-wire 尾部终止未定义 | 已定义 `event: error` 后直接关闭，不发 `response.completed`/`[DONE]` |
| m27 | 示例 requiredAllKeysMs 静态 20 把 | 已改成 2 把 key + maxInflight=1 的 185000 示例 |

### 第 8 轮

| 编号 | 问题 | 处理 |
| --- | --- | --- |
| m31 | repairLock 选项不会自动清除 | 仅在需要修复时生效；健康/首启忽略并提示移除，不重复重建 |
| m32 | 旧 schema/空 DB 未分类 | 校验 `user_version=2`、meta 表且恰好一行；不匹配 fail closed/repair |
| m33 | 只 realpath 父目录 | 改为 realpath dataFile 本身；不存在时父目录 + 文件名 |
| m34 | sqlite spike 无脚本 | 已补父子进程完整脚本和命令 |
| m35 | Responses exact-wire 仍写尾部终止 | 已改为 `event: error` 后直接关闭，无 `response.completed`/`[DONE]` |
| m36 | README 未覆盖 journal/数据缺失/repair | 已补排障说明 |
| m37 | store/store-lock 行数未验证 | 阶段 0 加 line-count 测试，超限继续拆 |
| m38 | lock DB 状态下页面语义不清 | `/admin/config` 增加 `store.lockDB.{ok,error,repairRequired}` |

### 第 9 轮

| 编号 | 问题 | 处理 |
| --- | --- | --- |
| m43 | meta 表存在但无行未分类 | 启动校验 `meta` 恰好一行；缺行/多行一律 503 repair |
| m44 | repair 文件无原子写/权限 | 已要求同目录临时文件 + flush + rename + `0600`；写失败不安装新 DB |
| m45 | sqlite spike 的 kill 回滚证据不充分 | 已用唯一 token `killed`/`killed-generation` 重跑：kill 后 `lock.token` 仍是 `committed`、`meta` 为 null；写事务期间和 kill 后均有 `-journal` |
| m46 | 测试缺 journal/repair 关键用例 | 已补 hot journal 恢复、repair 移动 journal/wal/shm、数据文件缺失、损坏+confirm 仍 503、fence 写入失败/kill、双首启等用例 |
| m47 | dashboard 没有断言 lockDB | 已加 `lockDB.ok=false` 与 `repairRequired=true` 两个明确用例 |
| m48 | 并发 repairLock 无互斥 | repair 与首启共用 `.init` 原子互斥；并发 repair 只有一个 winner |
| m49 | 首启与 repairLock 优先级未定义 | 两个文件都不存在时走 bootstrap，忽略 repairLock；只有需要修复时才进入 repair |

### 第 10 轮

v0.10 的 B11、B12、M50-M54 都由 `repairLock`/fence/generation/`.init` 恢复机制产生。按用户要求不再修复这些边角：v0.11 整体删除这些机制，锁库只做 SQLite 互斥；缺失自动创建，损坏返回 503 并提示停止所有进程后手动删除锁库；数据文件缺失/损坏在锁内创建或备份恢复。第 11 轮评审 v0.11。

### 第 11 轮

| 编号 | 问题 | 处理 |
| --- | --- | --- |
| m59 | SQLite 事务不能回滚数据文件 rename | 已明确 rename 是实际提交点；补 rename 前/后 kill 测试；AC23 区分锁回滚与数据变更 |
| m60 | lock DB 缺失但 side files 存在时优先级未定义 | 已改为 503，手动删除 side files 后再启动 |
| m61 | 历史记录仍出现旧机制 | plan 第 15 节和 review-log 已加“历史，已删除”说明 |

### 第 12 轮

| 编号 | 问题 | 处理 |
| --- | --- | --- |
| m66 | `/health`/`/usage` 在 store 未就绪时字段未定义 | 已补 health 降级字段和 `clientKeyHash:null` 永不匹配；`/usage` 返回 503 store_unavailable |
| m67 | backup 恢复的 keysLost/backupPath 未定义 | 已明确 `backup-corrupt`/`backup-oversize` 为 `keysLost=true`，`recovery.backupPath` 指向备份；删除重复的顶层 `backupPath` |
| m68 | clientKey:null 与内存 clientKey 冲突 | 已删除内存 clientKey；读失败时 `clientKey=null`、`clientKeySource=null`、`store.available=false` |

### 第 13 轮

| 编号 | 问题 | 处理 |
| --- | --- | --- |
| m70 | health.initializing 对永久损坏语义含糊 | 已区分 initializing true（打开中）与 false（永久失败）；端口探测按状态等待/立即失败 |
| m71 | state 值/结构异常未分类 | 已删除锁库 `state` 表，改用独立 `<dataFile>.initialized` marker；不再有 state 值异常 |
| m72 | /usage 降级和 retry hook 测试不足 | 已补 `/usage` 503 测试、retry 后 hook 注入/代理成功测试、reuser active port/no poller 测试 |

### 第 14 轮

| 编号 | 问题 | 处理 |
| --- | --- | --- |
| m73 | 首启数据文件非原子，空/半写文件误报丢失 | 首启用临时文件 + flush + rename；marker 不存在且文件为空/半写时按首启未完成处理，`keysLost=false`；marker 写失败 fail closed |
| m74 | health 把权限/磁盘归为不重试，busy 状态未定义 | 区分永久失败（corrupt/legacy，retryable=false）与可重试失败（busy/权限/io，retryable=true）；运行中 busy 不改 available/retryable/lockDB 状态 |
| m75 | retry/多 Location poller 不幂等 | 增加 `ensurePoller()`，startup/retry/watchdog 接管都调用；补重复 retry/两个 Location 测试 |
| m76 | reuser watchdog cleanup 未停止 | cleanup/refs=0 停止并置空 watchdog；补 reload/cleanup 后不再接管测试 |
| m77 | health 示例缺 initializing；backupPath/persisted 未定义 | 补 `initializing:false`；定义 `backupPath` 可空、`persisted` 语义 |
| m78 | reuser 本地 store 读失败无法 retry | 5 秒 mtime 同步对 retryable store 自动 reopen；README 说明 owner retry 不影响 reuser |

### 第 15 轮

| 编号 | 问题 | 处理 |
| --- | --- | --- |
| m83 | marker 缺失时任何解析失败都按首启，可能掩盖损坏 | 增加 `.initializing` 临时标记；只有 `.initializing` 存在且 marker 缺失才按首启未完成；其他非空损坏仍 `backup-corrupt/keysLost=true` |
| m84 | poller 是 per port，A/B 各一个 | 改为进程级 `ensurePoller()`，A/B 只保留一个 |
| m85 | C42/C48 代码位置缺 store.ts | C42/C48 补 store.ts |
| m86 | 6.1/5.11/health/错误表措辞与 io 不一致 | 统一永久/可重试措辞，`io` 加入 retryable 列表 |
| m87 | 自动 reopen 与手动 retry 无 single-flight/backoff | 增加进程级 `reopenInFlight`；自动 reopen 250ms busy timeout、失败退避 5 秒；手动 retry 共享 single-flight |

### 第 16 轮

| 编号 | 问题 | 处理 |
| --- | --- | --- |
| m89 | `.initializing` 写/删失败与成功读取清理未闭环 | `.initializing` 写失败按 retryable；删除失败不阻塞、成功读取后清理；README/sqlite-spike 补重置说明；补测试 |
| m90 | 6.1/store-lock 测试仍漏 io | 6.1 与 store-lock 测试加入 `io`，补 io 启动失败 retryable 测试 |
| m91 | 手动 retry “优先”与等待自动 reopen 语义冲突 | 手动 retry 等待在途自动 reopen 最多 250ms，失败/超时后立即用 2s 预算重试，不继承自动失败 |
| m92 | owner 停止 grace 期间 owner 状态未定义 | owner 停止立即置 `ServerState.owner=false`；grace 只保留 server 引用；补 grace 期间不重启 poller 测试 |

### 第 17 轮

| 编号 | 问题 | 处理 |
| --- | --- | --- |
| m95 | `store.stop()` 只等 3 秒就关 lock DB，慢 reopen 可能用到已关闭连接 | `store.stop()` 增加 `abortReopen()`；reopen 在事务前后检查并 ROLLBACK；`disposeStore` 等 reopen settle 后再关，不强制中途关闭；补慢 reopen 测试 |

### 第 18 轮

| 编号 | 问题 | 处理 |
| --- | --- | --- |
| m96 | 同一 port 在 grace 内以不同 dataFile 重新 setup 会复用旧 store | 合同 C49：只有同一 port 且同一 storeKey 才复用；不同 storeKey 时拒绝热切换，要求重启进程 |
| m97 | 多 setup + reuser + 不同 dataFile 时 transform/hook 的 store 归属歧义 | 合同 C50：新增全局 `activeStoreKey`，在 active port 变化/接管时同步更新；transform/hook 只读它 |
| m98 | A/B 不同 dataFile 时 `/admin/config` 的 store 来源未明确 | 合同 C51：`/admin/config` 全部字段使用 serving server 的 store，不混用 active port 的 store |
| m99 | 检查与 ensure 之间存在异步间隙 | 合同 C52：生命周期检查与 `ensureRegistrations()`/`ensurePoller()` 在同一个同步段完成，中间不 `await` |

## v0.20 多上游追加评审（`docs/upstreams-v2.md`）

- 第 1 轮：FAIL。B1-B16，覆盖 Go usage poller 泄漏 cc key、Route 数据流冲突、
  `authHeaders` 缺少 upstream 维度、session/org 头未按上游隔离、无 source 时 provider
  不可构造、端点选择自相矛盾、免费模型过滤误伤 cc、取代表缺失、接口形状不完整、
  迁移边界未定义、catalog 生命周期、端点白名单、错误脱敏、模型 id 碰撞、状态过期。
- 第 2 轮：FAIL。B6/B7/B9-B12/B14-B16 闭合；残留 admin 按池同步、client-key 的 Route 来源、
  overlay 深合并、取代表 R4/N4、cc `/models` 前缀不一致。
- 第 3 轮：FAIL。5 项修复闭合；新发现 2xx 流内错误映射被错误删除、`protocolFor` 缺可选链。
- 第 4 轮：PASS。确认 2xx 流内错误仍按 R7/C38 映射，`protocolFor` 返回 `unknown` 不抛错。

实现合同新增 C53-C60，对应当前代码与测试。

