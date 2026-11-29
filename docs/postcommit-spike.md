# AC15b 提交后失败 spike

- 日期：2026-11-28
- 环境：Windows 11 x64、Bun 1.4.4、OpenCode 2.3.2（仓库副本 4）
- 被测模型：`opencode-api-gateway/deepseek-v4.1-flash`
- 上游：本地假服务，经测试专用开关
  `OPENCODE_API_GATEWAY_TEST=1` + `OPENCODE_API_GATEWAY_TEST_UPSTREAM=http://127.0.0.1:<port>`
  生效。普通安装不设置这两个变量时始终使用 `https://opencode.ai`。
- 脚本：`script/e2e-postcommit.ts`，从本包目录执行 `bun script/e2e-postcommit.ts`。

## 方法

脚本为每个场景建立独立的临时 `XDG_*` 目录，写入两把假 Go key，然后用真实的
`opencode serve` + `opencode run --server` 跑一次真实会话。假上游只记录和响应主请求，
标题生成请求用 `Here is the first message of the conversation` 标记排除在断言之外。

`OPENCODE_API_GATEWAY_TEST_UPSTREAM` 只替换协议主机，不替换路径；请求仍然经过
`provider transform -> http.request hook -> gateway -> fake upstream` 的完整链路。

## 结果

### 1. 正常完成（success）

```text
PASS success: 1 main request(s) ["/inference/go/openai/v1/chat/completions oc_sk_test_a"]
```

- `opencode run` 退出码 0，输出 `hello from fake upstream` 一次。
- 主请求只发 1 次，使用真实 key `oc_sk_test_a`（不是占位值）。
- 标题生成请求另走 `/responses`，不影响主请求断言。

### 2. 提交前失败自动切换（failover）

```text
PASS failover: 2 main request(s) ["...chat/completions oc_sk_test_a","...chat/completions oc_sk_test_b"]
```

- 第一把 key 返回 500，网关在同一请求内切换到第二把 key。
- `opencode run` 退出码 0，输出只有一份 `hello from fake upstream`。
- 客户端看不到第一把 key 的错误内容。

### 3. 提交后失败（postcommit）

```text
PASS postcommit: 1 main request(s) ["/inference/go/openai/v1/chat/completions oc_sk_test_a"]
```

- 假上游先发可见文本 `hello before error`，100ms 后发可重试的 500 错误。
- 网关立即提交可见文本，之后用非重试错误事件替换上游错误。
- `opencode run` 退出码 1，可见文本只输出一次；stderr 显示
  `upstream error after commit`，不包含上游原文 `post commit boom`。
- 会话消息记录：
  - `outcome: failed`
  - `error.type: provider.invalid-request`
  - `error.response.body` 含 `"type":"invalid_request_error","code":400`
- 主请求数始终为 1（等待 1.5 秒后复查），没有重复文本或工具调用。

## 其余协议的精确线格式与 AI SDK 解析

`test/postcommit.test.ts` 断言四种错误形状的精确字节；`test/postcommit-aisdk.test.ts`
把同一批字节直接交给真实的 AI SDK 分类器
（`classifyProviderFailure` / `OpenResponses.providerFailure`），断言
`reason._tag === "InvalidRequest"` 且 `isRetryable === false`。

| 协议 | 提交后错误形状 | AI SDK 分类 |
| --- | --- | --- |
| OpenAI Chat | `data: {"error":{...,"type":"invalid_request_error","code":400}}` + `data: [DONE]` | `InvalidRequest`，不可重试 |
| Anthropic | `event: error` + `event: message_stop` | `InvalidRequest`，不可重试 |
| Responses | `event: error`，`status: 400`，`error.code: invalid_request_error`，不发 `response.completed`/`[DONE]` | `InvalidRequest`，不可重试 |
| Gemini | `data: {"error":{"code":400,...}}` | `InvalidRequest`，不可重试 |

真实 OpenCode e2e 覆盖的是 `opencode-go` 当前主力路由（OpenAI-compatible chat）。
Anthropic/Responses/Gemini 的路由由 models.dev 的模型 `package` 决定，测试配置无法强制
主请求走这些路由；它们因此用精确线格式 + 真实 AI SDK 分类器验证，未再跑第二条 OpenCode e2e。

## 尚未完成

- 真实 Go key 的 usage 和三种上游认证头已由 `docs/real-key-spike.md` 验证；带 workspace 的
  `x-opencode-org-id` 重试路径仍未验证。
- 安装到 `~/.config/opencode/plugins` 后，真实 Desktop 会话里的长流、工具调用和提交后错误
  仍需最终人工验收。
