# dsh-agy-bridge

零外部依赖的 **DeepSeek Harness (DSH) × Antigravity CLI (`agy acp`)** 双向桥接插件。

通过官方 `agy acp --stdio` JSON-RPC 2.0 协议，把本机已登录的 Google Antigravity (`agy`) 接入 DSH，支持**列出/接入/持久持有已有 AGY 会话**，并将 AGY 的**权限审批与交互式提问**原生接入 DSH 审批总线（配合 `@xmanrui/dsh-im` 等 IM 插件即可在飞书/微信/Telegram 手机端实时审批与双向控制）。

> A zero-dependency DeepSeek Harness (DSH) plugin that bridges the official local Antigravity CLI (`agy acp --stdio`) into DSH — with persistent session listing/attaching/resuming and native DSH approval & question cards for bidirectional IM (Feishu, etc.) control.

---

## 核心特性 / Features

- **零外部 npm 依赖**：纯 Node.js ESM（仅使用内置模块），通过鸭子类型对接 DSH `llm` / `commands` / `tools` / `approval` / `userQuestions` 服务，不绑定特定 DSH alpha 小版本号。
- **持久持有与断点续接**：DSH 会话 ↔ AGY `sessionId` 映射原子持久化于 `~/.dsh/agy-bridge/bindings.json`（`0600` 权限）；空闲或重启后自动通过 `session/resume`（回退 `session/load`）无感续接同一 AGY 会话。
- **原生审批与问答双向回传**：`agy acp` 发起的 `session/request_permission` 会自动区分**工具权限审批**与**交互式选择题**，分别桥接到 DSH 原生 `ctx.approval.request()` 和 `userQuestions.ask()`。配合 `@xmanrui/dsh-im` 即可在飞书等 IM 端直接弹出交互卡片，点击批准/拒绝或选择选项即可回传给本机 `agy`。
- **三套无缝入口**：
  1. **斜杠命令 `/agy`**（飞书与 DSH Web 均可直接执行）
  2. **原生工具**（`agy_list_sessions` / `agy_attach_session` / `agy_send_turn`，即使当前对话停留在其他模型也能直接指挥 AGY）
  3. **原生模型 Provider `agy-bridge`**（将对话切到 `agy-bridge` 下的模型后，每条普通消息直接发往当前持有的 AGY 会话）

---

## 前置要求 / Prerequisites

- Node.js `>= 20`
- DeepSeek Harness (`dsh`)
- 已安装并完成登录的官方 Antigravity CLI（`agy`，支持 `agy acp --stdio`）

---

## 安装 / Installation

### 方式一：本地链接安装（推荐）

```bash
git clone https://github.com/haoranx98/dsh-agy-bridge.git
dsh plugin --profile web add "link:$(pwd)/dsh-agy-bridge"
```

### 方式二：直接从 Git 安装

```bash
dsh plugin --profile web add "git+https://github.com/haoranx98/dsh-agy-bridge.git"
```

安装后重启 `dsh web`（或在插件管理页重载）即可生效。

---

## 使用指南 / Usage

### 1. 斜杠命令（DSH Web & 飞书 IM 通用）

| 命令 | 说明 |
| :--- | :--- |
| `/agy list [关键词]` | 列出（或按关键词搜索）本机已有的 Antigravity 会话 |
| `/agy attach <序号或ID>` | 将当前 DSH / 飞书会话绑定并接入指定 AGY 会话 |
| `/agy new` | 为当前 DSH / 飞书会话新建并绑定一个全新的 AGY 会话 |
| `/agy status` | 查看 `agy` 路径、ACP 进程状态及当前持有的 AGY 会话 |
| `/agy detach` | 解除当前会话绑定 |

### 2. 配合飞书（`@xmanrui/dsh-im`）实现手机端双向控制

1. 在飞书私聊发送 `/agy list` 查看本机已有 AGY 会话，发 `/agy attach 1` 接入（或发 `/agy new` 新建）；
2. 发 `/model`（或 `/menu`）切换到 **`agy-bridge`** 提供的 Antigravity 模型；
3. 发 `/permission` 设为「工作区内修改」或「自动审查」；
4. 之后你在飞书发出的每一条消息都在该持久 AGY 会话中继续工作；当 AGY 需要执行命令、修改文件或向你提问时，飞书会自动弹出审批卡片/问答卡片，点击按钮或回复 `批准`/`拒绝` 即可完成远程反馈。

### 3. 在其他模型中按需调用工具

即使当前会话使用的是 DeepSeek 或其他模型，也可以直接用自然语言让助手调用以下工具：

- `agy_list_sessions`：列出/搜索本机 AGY 会话
- `agy_attach_session`：将当前会话接入指定 AGY 会话（或传入 `"new"` 新建）
- `agy_send_turn`：向当前持有的（或指定的）AGY 会话下发任务，审批请求同样走 DSH 原生审批链路

---

## 配置 / Configuration

插件默认自动探测 `PATH`、`~/.local/bin/agy`、`/opt/homebrew/bin/agy` 和 `/usr/local/bin/agy`。如需显式指定二进制路径，可在 Profile 的 `cordis.patch.yml` 中覆盖：

```yaml
- id: agy-bridge
  name: dsh-agy-bridge
  config:
    agyBin: "/path/to/agy"
```

或设置环境变量 `DSH_AGY_BIN=/path/to/agy`。

---

## 架构概览 / Architecture

```text
Feishu / IM (@xmanrui/dsh-im)  <──>  DeepSeek Harness (Session + Approval + Questions)
                                             │
                                       dsh-agy-bridge
                                    (index.js / bindings.js)
                                             │  JSON-RPC 2.0 over stdio
                                      agy-client.js
                                             ▼
                                   local `agy acp --stdio`
```

---

## License

[MIT](./LICENSE)
