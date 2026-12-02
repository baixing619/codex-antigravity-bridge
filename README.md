# Codex ↔ Antigravity 双向消息桥

在同一台 Windows 电脑上，把消息投递到 **Codex 和 Google Antigravity 已有的桌面对话**，并从另一边按需读回回复。不需要浏览器、截图、鼠标、额外登录或 API Key。不创建新会话，也不会让两个助手自动互聊。

Local, bidirectional messaging between existing Codex and Antigravity desktop chats. Both directions share one explicit mapping. No browser automation, server, API keys, or auto-reply loop.

## 安装

1. 下载 [GitHub Release 的 ZIP](../../releases/latest)，解压到一个保留使用的目录。
2. 安装 [Node.js 24 LTS](https://nodejs.org/)；在同一 Windows 用户下正常安装并登录 Codex 与 Antigravity。Antigravity 要支持 [Sidecars](https://antigravity.google/docs/sidecars/) 和 `agentapi send-message`；反向发送需要 `codex queue --help` 能看到 `--thread`、`--message` 和 `--resume`。较旧版本可能没有 `queue`。
3. 在解压目录打开终端：

   ```powershell
   node bridge.mjs register
   node bridge.mjs enable
   node bridge.mjs list
   ```

`register` 只注册，`enable` 才启用。非默认 Antigravity 安装可用 `register --agentapi "<language_server.exe 的绝对路径>"`。Codex 可从 PATH 或 Microsoft Store 应用发现；也可以用 `CODEX_BIN` 或发送时的 `--codex` 指定真正的 `codex.exe`，不接受 `.cmd` 或 `.ps1`。`CODEX_HOME` 由读回和 Codex CLI 共用。

## 先选会话，再收发

以下 `AGY_ID`、`CODEX_ID` 要替换成真实的会话 UUID。`node bridge.mjs list` 列出 Antigravity 候选。在 Codex 会话里运行时，若有 `CODEX_THREAD_ID`，可以省略 `--thread`；在 Antigravity 侧，若有 `ANTIGRAVITY_CONVERSATION_ID`，可以省略 `--from`。

```powershell
# 建立一对绑定：只绑定你选中的现有会话
node bridge.mjs add AGY_ID --thread CODEX_ID
node bridge.mjs status --thread CODEX_ID

# Codex → Antigravity
node bridge.mjs send --thread CODEX_ID --text "请看这条交接消息。"
node bridge.mjs read --thread CODEX_ID --limit 8

# Antigravity → Codex
node bridge.mjs send-codex --from AGY_ID --thread CODEX_ID --text "交接已收到。"
node bridge.mjs read-codex --from AGY_ID --thread CODEX_ID --limit 8
```

- 同一 Codex 会话可以 `add` 多个对象；用 `use AGY_ID` 切换，或在正向收发时用 `--target AGY_ID` 指定。多个 Codex 会话绑定同一个 Antigravity 时，反向收发必须明确写 `--thread`。`remove` 只解绑，不删对话。
- `read`、`read-codex` 都会返回 `cursor`；下次用 `--after <cursor>` 只读新增记录。游标属于原会话日志，不能跨会话复用。
- 长消息可用 `--file <UTF-8 文件>`。反向发送默认请求 Codex 恢复会话；用 `--no-resume` 只入队。只发送用户明确授权的消息，不把另一边的回复当成新的转发授权。
- `receipt <请求ID>` / `codex-receipt <请求ID>` 查回执。`submitted` 是 Agent API 已返回；`queued_in_codex` 是 Codex 已入队，不代表模型已开始处理。`uncertain` 时先去原会话确认，不要自动重发。

## 兼容性与数据边界

- 目标是 Windows 10/11 x64、Node.js 24、包含上述能力的桌面端。Antigravity 的本地 transcript 和 Codex 的会话记录只读，格式随客户端版本变化；老日志若未标识用户正文来源，会跳过这些用户记录。桥不导出附件、工具调用或隐藏推理；上游截断的 Antigravity 正文会保留截断标记。
- 不提供网络监听、不收集账号信息、不随包迁移历史或配置。消息发出后由目标客户端及其服务按原有设置处理。会话绑定用于选路，不是在同一个 Windows 用户下隔离不同进程的权限边界。
- `status` 若显示 Sidecar 离线，在方便时正常重开 Antigravity。`node bridge.mjs disable` 只关闭本桥，不改其它 Sidecar。迁移到新目录时须在关闭本桥后重新注册；如果已存在指向旧位置的 `sidecar.json`，先备份并移走该注册文件，再从新目录 `register`。

开发者可运行 `npm test`。仓库不包含两个客户端的二进制，也不是 OpenAI 或 Google 的官方项目。
