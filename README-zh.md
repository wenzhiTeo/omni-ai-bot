<div align="center">

# Omni AI Bot

**多平台 AI 助手（Discord & WhatsApp），采用可插拔大模型后端架构（当前内置 Google Gemini）** —— 支持频道独立人设、图片/PDF 多模态分析、水电费分摊、周期定时提醒、群友印象簿，以及零依赖内置 Web 管理后台。

[English](README.md) · [中文文档](README-zh.md)

[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square&logo=node.js&logoColor=white)](#准备工作)
[![Platforms](https://img.shields.io/badge/Platforms-Discord%20%7C%20WhatsApp-5865F2?style=flat-square)](#核心功能)
[![Storage](https://img.shields.io/badge/Storage-SQLite%20%2B%20Sequelize-003B57?style=flat-square&logo=sqlite&logoColor=white)](#架构设计)
[![Admin UI](https://img.shields.io/badge/Web%20Console-Zero%20Build-2563eb?style=flat-square)](#界面预览)
[![License](https://img.shields.io/github/license/wenzhiTeo/omni-ai-bot?style=flat-square)](LICENSE)

</div>

---

## 核心功能

- **多平台适配器 + 可插拔 AI 服务层**：平台无关核心路由（`src/core/router.js`），现已内置 **Discord**（`discord.js`）与 **WhatsApp**（`Baileys`）双适配器，AI 调用层解耦便于后续扩展接入更多大模型后端（当前默认对接 Google Gemini）。
- **频道独立人设与默认拒绝被动监听**：所有 Discord 群聊默认仅 `@机器人` 触发；通过 `/personality` 定制频道专属灵魂，再由管理员使用 `/listen on` 或在 `/admin` 开白开启免 `@` 自然旁听，并配备全局一键急刹总开关。
- **丰富的 Discord 群聊玩法与效率命令**：除日常对话外，内置群友印象簿与群内黑话（`/memo`）、人设爬楼吃瓜总结（`/tldr`）、群友锐评/成分鉴定/彩虹屁（`/roast`）以及水电费纯文本分摊模版（`/bill`）。
- **图片与 PDF 多模态分析**：直接发送图片或 PDF 让 AI 解析，支持短时间相册连发多图自动防抖合并。
- **水电费分摊（WhatsApp / Discord / Web）**：支持文字、账单照片或 PDF 自动读数并由确定性代码完成精确分摊计算；也可通过 Discord `/bill` 或内置 `/bill` 网页端一键生成纯文本复制模版。
- **一次性与周期提醒**：基于 SQLite + `node-cron`，支持一次性以及每天 / 每周 / 每月指定日期的周期提醒，重启不丢失。
- **零依赖内置 Web 控制台**（纯原生单文件 HTML，无需构建）：
  - `/admin`：在线切换模型与参数、实时拉取可用模型列表、频道白名单与真实频道名展示、群友印象簿、WhatsApp 快捷重连与手机配对码、历史对话管理、定时提醒、API 调用用量统计，以及一键下载一致的 SQLite 快照备份（`VACUUM INTO`）。
  - `/status`：实时健康面板，一目了然查看各平台连接、报错次数、服务器内存/Swap/磁盘/负载、进程内存与数据库规模。
  - `/bill`：轻量级水电费分摊模版生成器，自动带入固定项，填完即复制。

---

## 界面预览

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/admin-channels.png" alt="Web 管理后台 — 频道白名单与被动监听" width="460" /><br/>
      <sub><b>管理后台（`/admin#channels`）</b> — 全局被动监听总开关、单频道人设与真实 Discord 频道名展示</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/admin-settings.png" alt="Web 管理后台 — 模型参数与备份设置" width="460" /><br/>
      <sub><b>管理后台（`/admin#settings`）</b> — 实时调整模型参数、拉取可用模型、水电费默认项与数据库备份</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/status-dashboard.png" alt="实时状态监控页" width="460" /><br/>
      <sub><b>状态监控页（`/status`）</b> — 平台连接、模型状态、内存/Swap/磁盘/负载仪表与数据统计</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/bill-generator.png" alt="水电费分摊模版生成器" width="320" /><br/>
      <sub><b>水电费模版页（`/bill`）</b> — 自动带入默认固定项，实时生成纯净复制模版</sub>
    </td>
  </tr>
</table>

---

## 架构设计

```mermaid
flowchart LR
    DC["Discord 适配器<br/>(discord.js)"] --> R["核心路由<br/>(src/core/router.js)"]
    WA["WhatsApp 适配器<br/>(Baileys)"] --> R
    R --> SK["前置技能<br/>(水电费 / WA 快捷口令)"]
    R --> CS["会话存储<br/>(SQLite + Sequelize)"]
    R --> AI["可插拔 AI 服务<br/>(src/services/gemini.js)"]
    R --> SVC["业务服务<br/>(人设 / 印象簿 / 提醒 / 用量)"]
    WEB["Express Web 控制台<br/>(/admin · /status · /bill · /health)"] <--> CS
    WEB <--> SVC
    CRON["定时调度 (node-cron)"] --> DC
    CRON --> WA
```

适配器将不同平台的原生事件统一转换为 `IncomingMessage`（`platform`、`conversationId`、`userId`、`text`、`images`、`reply()`）后交给 `router.handle()`。接入新平台只需在 `src/adapters/` 下实现 `name`、`start(onMessage)`、`send(conversationId, text)`、`mention(userId)` 并注册，`core/` 与 `services/` 无需修改。

```text
index.js                        组装入口：数据库、AI 服务、路由、适配器、定时任务、Web 服务
src/adapters/discord/           Discord 客户端与斜杠命令（/personality, /listen, /memo, /roast, /tldr, /bill 等）
src/adapters/whatsapp/          WhatsApp Web（Baileys）自聊适配器与快捷重连/配对管理
src/skills/                     AI 对话前拦截执行的确定性技能（水电费、WhatsApp 快捷口令）
src/core/                       router.js 与 conversationStore.js（与平台无关的核心逻辑）
src/services/                   gemini.js, geminiUsage.js, personality.js, memo.js, reminder.js, status.js, alert.js, backup.js
src/server.js & adminRoutes.js  Express 服务（/health, /status, /bill, /admin）与防爆破 Basic Auth 守卫
src/web/                        零依赖单文件页面：admin.html, status.html, bill.html
database/models/                Setting, Prompt, ChannelPersonality, ChannelMemo, Message, Reminder, Bill, GeminiCall, GeminiUsageDaily
test/                           Node 内置测试套件（`npm test`）
```

---

## 快速开始

### 准备工作

- **Node.js 20+**
- **Google Gemini API Key**：[Google AI Studio](https://aistudio.google.com/apikey)
- **Discord 机器人令牌**（可选，配置后才启动 Discord）：[Discord 开发者平台](https://discord.com/developers/applications)

### 安装与运行

```bash
git clone https://github.com/wenzhiTeo/omni-ai-bot.git
cd omni-ai-bot
npm install
cp .env.example .env
```

编辑 `.env` 填入凭据：

```env
GEMINI_API_KEY=你的Gemini_API密钥
DISCORD_TOKEN=你的Discord机器人令牌
INIT_CHANNEL_ID=启动通知频道ID（可选）
BLACKLISTED_CHANNEL_IDS=忽略的频道ID，逗号分隔（可选）
```

Discord 开发者后台需勾选权限：**发送消息、读取消息历史、使用斜杠命令、提及所有人、附加文件**，并开启 **Message Content Intent** 与 **Guild Members Intent**。

```bash
npm start        # 正式启动
npm run dev      # 开发热重载
npm test         # 运行单元测试
```

**内置网页地址**（未设置 `ADMIN_PASSWORD` 时默认仅允许本机直连）：

- 管理后台：`http://localhost:3000/admin`
- 状态监控页：`http://localhost:3000/status`
- 水电费模版页：`http://localhost:3000/bill`
- 健康检查：`http://localhost:3000/health`

---

## 使用说明

### Discord 斜杠命令

| 命令 | 说明 |
| :--- | :--- |
| `/help` | 查看所有可用命令与用法 |
| `/ping` | 检查机器人延迟与在线状态 |
| `/personality` | 挑选预设或自定义本频道 AI 人设（默认仍不开启被动监听） |
| `/listen on\|off\|status` | 管理员开白（`on`）、任何人急刹暂停（`off`）或查看本频道被动监听状态 |
| `/memo` | 添加/查看/删除本频道的群友印象标签与群内黑话梗 |
| `/roast` | 结合近期真实发言与印象簿进行趣味锐评、成分鉴定或夸夸彩虹屁 |
| `/tldr` | 用当前频道人设爬楼总结最近 10~100 条群聊重点与名场面 |
| `/bill` | 一键生成水电费分摊纯文本模版（仅自己可见，不落库） |
| `/remind` / `/reminders` / `/clear-reminders` | 设置（`HHMM`）、查看或清空个人提醒 |
| `/reset` | 清空本频道对话记忆 |
| `/status` | 手机端精简健康检查卡片（默认仅服务器管理员可见） |

### WhatsApp 自聊与水电费

以关联设备方式登录你自己的 WhatsApp（基于 [Baileys](https://github.com/WhiskeySockets/Baileys)），**仅监听「给自己发消息」聊天**，绝不回复他人消息；回复统一以 `🤖` 开头。

- 发送文字（如 `水电费 9月 wifi 100 水 6.50 电 25.6`）或配文 `水电费` 的账单照片/PDF，AI 提取金额、代码精确计算分摊草稿。
- 草稿 6 小时内可修改（`电 25.60`）、删除（`删 电`）、追加多张账单图（自动合并）、确认发送给 `BILL_RECIPIENT`（`确认`）或放弃（`取消`）。
- 快捷口令：`帮助` / `/help`、`状态` / `/status`、`重置` / `/reset`、`提醒 1430 拿快递` / `提醒 每月5号 2000 算水电费`、`提醒列表`、`清空提醒`、`最近账单` / `/bills`。

> [!WARNING]
> Baileys 属于非官方 WhatsApp Web 客户端，违反 WhatsApp 服务条款存在封号风险，请仅用于个人低频场景。账单照片会发送至已配置的 AI 模型服务用于金额识别。

---

## 环境变量说明

| 变量名 | 说明 | 必需 | 示例 |
| :--- | :--- | :---: | :--- |
| `GEMINI_API_KEY` | Google Gemini API 密钥 | 是 | `AIzaSyC...` |
| `DISCORD_TOKEN` | Discord 机器人令牌（设置后启动 Discord） | 否 | `MTIzNDU2Nzg5...` |
| `MODEL_NAME` | 首次启动初始模型名 ¹ | 否 | `gemini-2.5-flash` |
| `MAX_OUTPUT_TOKENS` | 单条回复最大 token 数 ¹ | 否 | `4096` |
| `HISTORY_LIMIT` | 每个会话发给模型的历史条数 ¹ | 否 | `20` |
| `HISTORY_RETENTION_DAYS` | 对话历史保留天数（`0` 为永久，默认 `30`） | 否 | `30` |
| `WHATSAPP_PHONE` | 你的 WhatsApp 号码（含国家码纯数字，设置后启动 WhatsApp） | 否 | `60123456789` |
| `BILL_RECIPIENT` | 水电费确认后的收件人号码（含国家码纯数字） | 否 | `60198765432` |
| `BILL_SPLIT` | 默认分摊人数（默认 `2`） | 否 | `2` |
| `ADMIN_PASSWORD` | `/admin` 与 `/status` 访问密码（留空则仅允许本机访问） | 否 | `strong-secret` |
| `TZ` | 定时提醒时区 | 否 | `Asia/Singapore` |

¹ 仅首次启动时写入数据库 `Settings` 表，之后请在 `/admin` 后台直接热更新，无需重启。完整列表见 `.env.example`。

---

## 服务器部署

基于 PM2 的分步生产部署指南见：[docs/deploy-pm2-zh.md](docs/deploy-pm2-zh.md)。

---

## 开源协议

[MIT](LICENSE)
