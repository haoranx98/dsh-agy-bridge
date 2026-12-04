# dsh-agy-bridge

[![CI](https://github.com/haoranx98/dsh-agy-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/haoranx98/dsh-agy-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

零外部依赖的 **DeepSeek Harness (DSH) 统一本地 Agent 会话接管插件** —— 同时支持接管本机 **Antigravity (`agy acp`)** 与 **ChatGPT App / Codex (`codex app-server`)** 的**已有会话**，支持查看历史记录、持久绑定续聊，并将权限审批与交互式提问原生桥接到 DSH（配合 `@xmanrui/dsh-im` 即可在飞书/微信/Telegram 手机端双向控制与远程审批）。

> A zero-dependency unified DeepSeek Harness (DSH) plugin for taking over existing local **Antigravity (`agy acp`)** and **ChatGPT App / Codex (`codex app-server`)** sessions — with history inspection, persistent session attach/resume, and native DSH approval & question cards for bidirectional IM (Feishu, etc.) control.

---

## 核心差异与特性 / Why This Plugin?

大多数 DSH 模型插件只把外部 CLI 当作“纯模型 Provider”使用，每次只能从头开新会话。本插件专为**「在手机 IM / DSH 里直接列出、查看历史并接管电脑上已有的本地 Agent 会话」**设计：

- **双后端统一接管**：一个插件同时支持 **Antigravity (`agy acp --stdio`)** 与 **ChatGPT App / Codex (`codex app-server --stdio`)**。
- **列出 + 查历史 + 按 ID 接入**：
  - `/agy list` / `/agy history [轮数]` / `/agy attach <序号或ID>`
  - `/codex list` / `/codex history [轮数]` / `/codex attach <序号或ID>`
- **Provider 模式 + 工具模式双轨并行**：
  - 切到 `agy-bridge` 或 `codex-bridge` 模型后，每条普通消息直接续接已绑定的本地会话；
  - 即使当前会话停留在 DeepSeek 或其他模型上，也能通过 8 个原生工具按需指挥 AGY 或 Codex。
- **原生审批与问答双向回传**：
  - AGY 的 `session/request_permission`（工具权限 + `interaction_*` 选择题）和 Codex 的 `item/commandExecution/requestApproval` / `item/fileChange/requestApproval` / `item/tool/requestUserInput` 全部桥接到 DSH 原生 `ctx.approval.request()` 与 `userQuestions.ask()`；
  - 配合 `@xmanrui/dsh-im` 在飞书等 IM 端自动弹出交互卡片，点击批准/拒绝或选择选项即刻回传本机进程。
- **零外部 npm 依赖 & 不锁 DSH 小版本**：纯 Node.js ESM 内置模块实现，自带 `node:test` 自动化测试与 GitHub Actions CI。

---

## 安装 / Installation

### 本地链接安装（推荐）

```bash
git clone https://github.com/haoranx98/dsh-agy-bridge.git
dsh plugin --profile web add "link:$(pwd)/dsh-agy-bridge"
```

### 直接从 Git 安装

```bash
dsh plugin --profile web add "git+https://github.com/haoranx98/dsh-agy-bridge.git"
```

安装后重启 `dsh web`（或在插件管理页重载）即可生效。

---

## 使用指南 / Usage

### 1. 斜杠命令（DSH Web & 飞书 IM 通用）

| 命令 | 说明 |
| :--- | :--- |
| `/agy list [关键词]` / `/codex list [关键词]` | 列出或搜索本机已有的 AGY / Codex 会话 |
| `/agy attach <序号或ID>` / `/codex attach <序号或ID>` | 将当前 DSH / 飞书会话绑定并接管指定会话 |
| `/agy history [轮数]` / `/codex history [轮数]` | 查看当前已接入（或指定 ID）会话的最近对话记录 |
| `/agy new` / `/codex new` | 为当前会话新建并绑定一个全新的 AGY / Codex 会话 |
| `/agy status` / `/codex status` | 查看二进制路径、后台进程状态与当前绑定信息 |
| `/agy detach` / `/codex detach` | 解除当前会话绑定 |

### 2. 原生工具（任意模型下均可调用）

- **Antigravity**：`agy_list_sessions`、`agy_attach_session`、`agy_read_history`、`agy_send_turn`
- **ChatGPT / Codex**：`codex_list_threads`、`codex_attach_thread`、`codex_read_history`、`codex_send_turn`

### 3. 配合飞书（`@xmanrui/dsh-im`）远程接管与审批

1. 飞书私聊发 `/agy list` 或 `/codex list` 查看电脑上已有的会话；
2. 发 `/agy history 1`（或 `/codex history 1`）确认上下文，再发 `/agy attach 1`（或 `/codex attach 1`）接管；
3. 发 `/model` 切到 `agy-bridge` 或 `codex-bridge` 模型，发 `/permission` 设为「工作区内修改」或「自动审查」；
4. 后续在手机飞书发的每条消息都会在原会话持续执行，涉及命令或改文件时飞书自动弹出审批卡片。

---

## 配置 / Configuration

插件默认自动探测 `PATH` 及常见安装路径（`~/.local/bin/agy`、`/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`、`/opt/homebrew/bin/*`）。如需显式覆盖，可在 Profile 的 `cordis.patch.yml` 中配置：

```yaml
- id: agy-bridge
  name: dsh-agy-bridge
  config:
    agyBin: "/path/to/agy"
    codexBin: "/path/to/codex"
```

也支持环境变量 `DSH_AGY_BIN` 和 `DSH_CODEX_BIN`。

---

## 开发与测试 / Development & Testing

```bash
npm run check
npm test
```

---

## License

[MIT](./LICENSE)
