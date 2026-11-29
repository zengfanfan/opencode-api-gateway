# 真实 Go key spike

- 日期：2026-11-28
- 环境：Windows 11 x64、Bun 1.4.4、OpenCode 2.3.2、网关 `http://127.0.0.1:19891`
- key：用户在网关页面自行填入，未写入仓库、未出现在命令输出中
- 目的：验证真实 usage 接口、是否必须 `x-opencode-org-id`、三种上游认证头、会话头要求

## usage

`GET /usage` 返回了真实的 rolling / weekly / monthly 百分比，key 状态为 `ok`。该 key 没有
workspace ID，`x-opencode-org-id` 没有被发送，usage 仍然成功。

结论：usage 端点在本例中不需要 org header；带 workspace 的 key 仍保留 401/403 后重试带
`x-opencode-org-id` 的逻辑。

## 三种上游认证头

用网关页面提供的 client key 发起只读/1-token 请求：

| 协议 | 请求 | 结果 |
| --- | --- | --- |
| OpenAI | `GET /inference/go/openai/v1/models`，`Authorization: Bearer` | 200，返回真实模型列表 |
| Anthropic | `GET /inference/go/anthropic/v1/models`，`x-api-key` | 200，返回真实模型列表 |
| OpenAI chat | 1-token `chat/completions` | 200，带真实 usage / billing 字段 |
| Anthropic Messages | 1-token `messages` | 200 |
| Gemini | 1-token `generateContent`，`x-goog-api-key` | 200 |

结论：三种上游认证头都正确，网关到 `opencode.ai` 的真实请求可用。

## 真实上游要求 `x-opencode-session`

不带 `x-opencode-session` 时，上游对三种协议都返回：

```json
{"type":"error","error":{"type":"MissingSessionID","message":"Request is missing x-opencode-session and cannot be routed efficiently."}}
```

OpenCode 自己会在 `model-request` 里发送 `x-opencode-session`，所以 Desktop 主路径正常。
为了让外部客户端也能用，网关现在：

1. 优先转发客户端自己的 `x-opencode-session`；
2. 否则把 `x-opencode-session-id` / `x-session-id` 映射为 `x-opencode-session`；
3. 两者都没有时生成一个随机 id（请求可用，但缓存亲和性会降低）。

## 其他发现

- Google 的 `/v1beta/models` 不适合作为探测端点（真实上游返回 4xx，网关可能返回 503）；
  用 `generateContent` 验证认证头是可靠的。
- 一个未知模型的 404 不再把 `unknown` 模型冷却写进所有 key；只有真实模型 id 才记录
  403/404 的模型冷却，避免一次错误的 `/models` 探测阻塞后续请求。

## 仍未验证

- 带 workspace ID 的真实 key 的 401/403 `x-opencode-org-id` 重试路径；当前 key 没有 workspace。
- 20 把真实 key 的额度合并与自动切换；当前只有一把真实 key。
- 真实 Desktop 会话里长流、工具调用、提交后错误的最终人工验收。
