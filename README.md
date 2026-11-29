# Magpie 扣子直连插件

在 Magpie 中使用扣子中国站账号登录，并读取当前账号、当前编程项目实际可用的官方模型。模型目录在每次执行 Magpie 的“重新获取模型”时重新读取，扣子以后新增且账号可用的模型会自动出现。

## 使用

1. 在 Magpie 的 **扣子直连** 供应商中选择 **扣子账号（浏览器登录）**。
2. 在扣子官方页面确认 Coze CLI 授权。Magpie 会保存并刷新 OAuth 登录。
3. 点击“重新获取模型”。目录来自扣子官方项目模型接口，会自动过滤无权限、已下线或待下线模型。

当前示例账号会返回类似以下模型：

- `coze-home/glm-5.3-flash`
- `coze-home/glm5.1`
- `coze-home/kimi-k2.7-code`
- `coze-home/deepseek-v4.1-flash-1017`
- `coze-home/deepseek-v4-pro-0813`
- `coze-home/deepseek-v4-flash-0731`
- `coze-home/seed-2.1-pro`
- `coze-home/seed-2.1-turbo-paid`
- `coze-home/ali_qwen3.7_plus`
- `coze-home/openai_qwen3.7-max`
- `coze-home/minimax-m3`

目录还会合并旧的低开销直连模型，例如 `doubao-seed-2-0-pro-260215`。模型 ID、显示名称和权限均以扣子实时返回为准，不是写死的固定表。

终端也可以重新登录或刷新模型：

```powershell
& "$env:LOCALAPPDATA\Programs\magpie\magpie.com" plugin login coze-home
& "$env:LOCALAPPDATA\Programs\magpie\magpie.com" provider models coze-home
```

## 不写入首页对话

扩展模型通过扣子编程项目中的一次性 Ask 会话调用，不调用扣子首页的 `/api/coze_claw/message/chat`：

1. 为本次请求创建一个临时 Ask 会话。
2. 通过官方项目历史接口取得该会话的上下文 ID。
3. 将临时会话模型切换到 Magpie 中选中的官方模型。
4. 读取完整 SSE 回复。
5. 无论成功、失败还是取消，都删除临时会话。

该过程不会读取、修改或追加首页主对话。编程项目里的临时会话只在请求期间存在。

旧版 Doubao Integration 模型仍走低开销直连通道，支持完整的 OpenAI 消息历史以及文本、图片和文件输入。通过一次性 Ask 会话提供的扩展模型目前接收文本聊天记录，不启用客户端函数调用。

## 网关调用

```powershell
$body = @{
    model = 'coze-home/glm-5.3-flash'
    messages = @(
        @{ role = 'system'; content = '用中文回答' }
        @{ role = 'user'; content = '你好' }
    )
    stream = $false
} | ConvertTo-Json -Depth 8

$reply = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3425/v1/chat/completions' `
    -ContentType 'application/json; charset=utf-8' `
    -Body ([Text.Encoding]::UTF8.GetBytes($body))
$reply.choices[0].message.content
```

如果启用了 Magpie 网关密钥，请按 Magpie 设置添加 `Authorization: Bearer <网关密钥>`。

## 项目范围

插件默认选择当前账号最近更新的扣子编程项目，不会新建项目。也可以指定项目：

```powershell
$env:COZE_PROJECT_ID = '<你的扣子编程项目 ID>'
```

扣子账号必须至少拥有一个编程项目。模型列表与推理都只使用该项目的授权范围和扣子当前账号的权限。

## 支持范围

- 官方 Coze CLI device OAuth 登录与 refresh token 轮换。
- 每次刷新实时读取账号可用的官方模型。
- 流式与非流式 OpenAI Chat Completions。
- 完整对话历史随每轮请求发送。
- 扩展模型的思考内容映射为 `reasoning_content`。
- 成功、失败和取消后自动清理临时项目会话。

## 从源码安装

需要 Node.js 22.13 或更新版本。

```powershell
git clone https://github.com/<你的用户名>/magpie-coze-home.git
Set-Location -LiteralPath magpie-coze-home
npm.cmd ci --ignore-scripts
npm.cmd test
& "$env:LOCALAPPDATA\Programs\magpie\magpie.com" plugin add (Get-Location).Path
```
