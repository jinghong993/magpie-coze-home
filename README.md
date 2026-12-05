# Magpie 扣子直连插件

在 Magpie 里用扣子中国站账号登录，读取该账号当前实际可用的官方模型，并通过 Magpie 的 OpenAI 兼容网关调用它们。模型目录每次刷新都重新读取扣子接口，扣子以后新增且账号可用的模型会自动出现，不需要改插件。

推理走扣子编程项目里的一次性会话，不在扣子首页新建对话。

## 安装

需要 Magpie 桌面版和 Node.js 22.13 或更新版本。在 PowerShell 中执行

```powershell
& "$env:LOCALAPPDATA\Programs\magpie\magpie.com" plugin add github:jinghong993/magpie-coze-home
```

重启 Magpie 后，在供应商列表里看到 **扣子直连**。

安装时可能出现一行 `Blocked 1 postinstall`，指向 `@coze/cli`。这是 bun 默认不执行依赖包的安装脚本。该脚本只打印一段官方 CLI 的使用提示，插件不使用它，忽略即可。

不要直接下载 GitHub 的 ZIP 压缩包：那样得不到 `node_modules`，插件无法启动官方 CLI，也就无法登录和刷新模型。请用上面的 `plugin add` 命令，或按「从源码运行」安装依赖。

## 登录

1. 在 Magpie 的 **扣子直连** 中选择 **扣子账号（浏览器登录）**。
2. Magpie 打开扣子官方授权页，用你自己的扣子账号确认授权。
3. 授权完成后 Magpie 自动保存登录状态，并在 token 到期前用官方 refresh token 续期。

登录凭据只保存在你本机的 Magpie 配置目录，插件不上传任何信息。

## 获取模型

点击 **重新获取模型**。目录来自扣子官方的项目模型接口，插件会过滤无权限、已下线和待下线的模型，并保留旧的低开销直连模型。返回的模型 ID、显示名称和权限都以扣子实时结果为准，不是写死的清单。

终端也可以完成同样的事情

```powershell
& "$env:LOCALAPPDATA\Programs\magpie\magpie.com" plugin login coze-home
& "$env:LOCALAPPDATA\Programs\magpie\magpie.com" provider models coze-home
```

账号可用模型取决于扣子当前给你的权限，不同账号看到的列表不同。

## 模型分层

插件把模型分成两类通道，模型选择器里的说明会直接标出所属通道。

- **原生工具调用通道**：`integration` 接口中与编程项目同 ID 或同名的 Doubao 模型，例如 `doubao-seed-2-0-pro/lite/mini-260215`、`seed-2.1-turbo-paid`（上游真实 ID 为 `doubao-seed-2-1-turbo-260628`）。它们支持原生 `tool_calls`，单次 3～6 秒级响应，适合 Codex / DSH / Claude Code 等多工具 Agent。
- **云端桥接通道（支持工具调用，部分模型多工具可能受云端限制）**：GLM / Kimi / DeepSeek 等扩展模型。它们受限于扣子编程项目的 Ask 接口，没有原生工具通道，插件用带随机标签的协议桥接工具调用。适合日常对话与轻量工具调用；插件已加入 SSE 心跳、首字宽限和工具提示词压缩，降低长提示词下的超时概率。

## 客户端函数调用

插件支持外部客户端的函数调用（Tool Calling），Magpie 会把工具声明传给模型，模型返回工具调用时再交回客户端执行。

- 原生工具调用通道把 `tools`、`tool_choice` 和 `parallel_tool_calls` 原样透传给扣子，返回标准的 `tool_calls` 与 `finish_reason: "tool_calls"`。
- 云端桥接通道走一次性扣子编程项目会话，插件用带随机标签的协议桥接：模型按约定输出标签，插件解析后还原成标准的 `tool_calls`。
- 多轮工具对话可用：模型返回工具调用后，客户端执行工具并以 `role: "tool"` 回传结果，插件会把它接回对话继续推理。
- 云端桥接通道的工具调用目前只支持纯文本对话。

桥接通道的提示词采用低对抗的结构化协议，并在对话末尾重复一次本轮标签、接口名和调用要求，长上下文下模型也不容易忘记工具。若模型自己写错了标签的随机后缀，插件会按同前缀兜底解析成标准 `tool_calls`；对话里出现过的标签会被列为禁用，绝不会执行。

云端代理误触平台内置工具时，插件会在 12 秒内主动取消该轮并返回 502，不再空等 1～3 分钟。

## 需要扣子编程项目

模型目录和推理都以一个扣子编程项目作为授权范围。插件默认使用你账号里最近更新的编程项目，不会改动已有项目内容。

如果账号下没有编程项目，插件会提示而不自动新建，因为创建项目可能消耗你账号里的资源。任选一种方式解决

- 在扣子网页新建一个编程项目。
- 指定现有项目 ID。

```powershell
$env:COZE_PROJECT_ID = "<你的扣子编程项目 ID>"
```

- 允许插件代建一个 `general` 类型的项目。

```powershell
$env:COZE_AUTO_CREATE_PROJECT = "1"
```

设置环境变量后需要重启 Magpie。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `COZE_CHAT_MODE` | 项目桥接通道的会话模式，默认 `auto`；取值与默认策略见下方「会话模式」。 |
| `COZE_ORG_ID` / `COZE_SPACE_ID` | 指定企业组织或空间 ID；不设置时，个人空间没有项目也会自动扫描企业空间。 |
| `COZE_CLOUD_TOOL_GRACE_MS` | 云端误触发内置工具后的取消止损等待毫秒数，默认 `12000`，设为 `0` 关闭。 |
| `COZE_NATIVE_ONLY` | 设为 `1` 时隐藏云端桥接模型，并在推理入口拒绝这类模型的请求。 |
| `COZE_DEBUG` | 设为 `1` 时输出单行脱敏 JSON 阶段诊断（不含 Token、提示词或项目 ID）。 |

### 会话模式

- `auto`（默认）：带客户端工具的请求自动使用 `dangerous_confirm` (2)，纯文本聊天使用 `ask` (1)。
- `dangerous_confirm` (2)：允许模型请求写文件、执行命令等客户端工具，同时避免扣子静默自执行云端沙箱；Codex / DSH 的桥接通道推荐此模式。
- `ask` (1)：纯只读问答模式，适合纯聊天；自然语言写文件可能被模型以“只读”为由拒绝。
- `agent` (0) / `plan` (4)：按需手动指定。

也可以写数字 `0` / `1` / `2` / `4`。注意：在扣子网页端切换项目模式不会影响插件的临时会话，请通过 `COZE_CHAT_MODE` 控制；多工具重度 Agent 仍优先推荐原生 Doubao 工具调用通道。

## 网关调用

```powershell
$body = @{
    model = "coze-home/glm-5.3-flash"
    messages = @(
        @{ role = "system"; content = "用中文回答" }
        @{ role = "user"; content = "你好" }
    )
    stream = $false
} | ConvertTo-Json -Depth 8

$reply = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:3425/v1/chat/completions" `
    -ContentType "application/json; charset=utf-8" `
    -Body ([Text.Encoding]::UTF8.GetBytes($body))
$reply.choices[0].message.content
```

启用 Magpie 网关密钥时，按 Magpie 设置添加 `Authorization: Bearer <网关密钥>`。

## 不写入首页对话

扣子首页的模型走首页会话，会留下记录。本插件改用扣子编程项目的 Ask 通道，请求期间临时建一个会话，用完立刻删除

1. 在编程项目里创建一个临时会话。
2. 通过项目历史接口取得该会话的上下文 ID。
3. 把临时会话的模型切换成你在 Magpie 里选中的模型。
4. 读取完整回复，支持流式与非流式。
5. 成功、失败或取消都会删除临时会话。

首页主对话不会被读取、修改或追加。编程项目里的临时会话只在一次请求期间存在，失败请求同样会被清理。

通过临时会话提供的扩展模型接收纯文本对话，函数调用由插件的协议桥接补齐。直连模型支持完整消息历史、多模态输入（文本、图片和文件）以及原生函数调用。

## 常见问题

模型列表只有一两个。你的账号在扣子编程项目里只开放了这些模型，或者登录状态已过期。先重新登录，再点一次 **重新获取模型**。

提示模型额度不足。扣子把账号级失败放在 HTTP 200 的响应里返回，插件会把它翻译成 429 并显示扣子原始原因。这表示当前扣子账号没有可用积分或权益，需要在扣子充值或换用有额度的账号，与 Magpie 和本机网络无关。

提示登录状态已失效。在 Magpie 的扣子直连里重新登录。

请求超时或连接失败。确认本机可以访问 `www.coze.cn`、`code.coze.cn` 和 `integration.coze.cn`。插件会把这几个域名加入 `NO_PROXY`，避免失效的本地代理在请求到达扣子之前拦截它们。

## 从源码运行

```powershell
git clone https://github.com/jinghong993/magpie-coze-home.git
Set-Location -LiteralPath magpie-coze-home
npm.cmd ci --ignore-scripts
npm.cmd test
& "$env:LOCALAPPDATA\Programs\magpie\magpie.com" plugin add (Get-Location).Path
```

## 说明

本插件通过扣子公开网页接口和官方 `@coze/cli` 调用你自己的扣子账号，仅供个人使用。请遵守扣子服务条款，合理控制请求频率。模型接口、权限和计费规则由扣子决定，随时可能变化。

## 许可

MIT
