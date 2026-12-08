<div align="center">

# Omni AI Bot

**Multi-platform AI assistant for Discord & WhatsApp with pluggable LLM backends (currently Google Gemini)** — featuring per-channel personas, multimodal image & PDF analysis, utility bill splitting, scheduled reminders, channel memos, and a zero-dependency built-in web console.

[English](README.md) · [中文文档](README-zh.md)

[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square&logo=node.js&logoColor=white)](#prerequisites)
[![Platforms](https://img.shields.io/badge/Platforms-Discord%20%7C%20WhatsApp-5865F2?style=flat-square)](#key-features)
[![Storage](https://img.shields.io/badge/Storage-SQLite%20%2B%20Sequelize-003B57?style=flat-square&logo=sqlite&logoColor=white)](#architecture)
[![Admin UI](https://img.shields.io/badge/Web%20Console-Zero%20Build-2563eb?style=flat-square)](#screenshots)
[![License](https://img.shields.io/github/license/wenzhiTeo/omni-ai-bot?style=flat-square)](LICENSE)

</div>

---

## Key Features

- **Multi-Platform Adapter Architecture**: Platform-independent router (`src/core/router.js`) with clean adapters for **Discord** (`discord.js`) and **WhatsApp** (`Baileys`) and a decoupled AI service layer designed for pluggable LLM backends (currently wired to Google Gemini).
- **Per-Channel Personas & Default-Deny Passive Listening**: Every group channel defaults to `@mention`-only; configure channel-specific personas via `/personality` and explicitly whitelist channels for natural ambient participation via `/listen on` or the web admin panel (with a global one-click emergency pause switch).
- **Rich Discord Social & Utility Commands**: Beyond normal chat, includes channel member memos (`/memo`), in-character thread summaries (`/tldr`), playful member roast / cyber-profile / praise (`/roast`), and instant copy-paste bill split templates (`/bill`).
- **Multimodal Image & PDF Analysis**: Upload images or PDFs for AI understanding, with automatic burst multi-photo coalescing for albums.
- **Utility Bill Splitting (WhatsApp, Discord & Web)**: Split monthly utility bills from text, receipt photos, or PDFs — or generate clean copy-paste templates via Discord `/bill` and the built-in `/bill` web generator.
- **One-Off & Recurring Reminders**: SQLite-backed `node-cron` scheduler supporting one-time, daily, weekly, and monthly (by day-of-month) reminders that survive restarts.
- **Zero-Dependency Built-In Web Console**: Single-file HTML pages with zero frontend build step:
  - `/admin`: Live model & parameter tuning, on-demand model fetcher, channel whitelist & persona editor, member memos, WhatsApp quick reconnect & pairing code, conversation history, reminders, API usage analytics, and one-click consistent SQLite backup (`VACUUM INTO`).
  - `/status`: Live health dashboard tracking platform connections, error counts, Linux memory/swap/disk/load, process RSS/heap, and database stats.
  - `/bill`: Lightweight standalone utility bill split calculator & copy-paste template generator.

---

## Screenshots

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/admin-channels.png" alt="Web Admin Panel — Channels & Whitelist Listening" width="460" /><br/>
      <sub><b>Admin Panel (`/admin#channels`)</b> — Global passive-listening brake, per-channel personas &amp; resolved Discord channel names</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/admin-settings.png" alt="Web Admin Panel — Model, Bill & Backup Settings" width="460" /><br/>
      <sub><b>Admin Panel (`/admin#settings`)</b> — Live LLM parameters, on-demand model fetcher, bill defaults &amp; SQLite snapshot backup</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/status-dashboard.png" alt="Live Status Dashboard" width="460" /><br/>
      <sub><b>Status Dashboard (`/status`)</b> — Platform health, model status, memory/swap/disk/load meters &amp; database metrics</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/bill-generator.png" alt="Utility Bill Split Template Generator" width="320" /><br/>
      <sub><b>Bill Split Tool (`/bill`)</b> — Instant copy-paste utility bill template generator with saved defaults</sub>
    </td>
  </tr>
</table>

---

## Architecture

```mermaid
flowchart LR
    DC["Discord Adapter<br/>(discord.js)"] --> R["Core Router<br/>(src/core/router.js)"]
    WA["WhatsApp Adapter<br/>(Baileys)"] --> R
    R --> SK["Pre-Chat Skills<br/>(Bills / WA Commands)"]
    R --> CS["Conversation Store<br/>(SQLite + Sequelize)"]
    R --> AI["Pluggable AI Service<br/>(src/services/gemini.js)"]
    R --> SVC["Services<br/>(Personality / Memo / Reminder / Usage)"]
    WEB["Express Web Console<br/>(/admin · /status · /bill · /health)"] <--> CS
    WEB <--> SVC
    CRON["Scheduler (node-cron)"] --> DC
    CRON --> WA
```

Every platform adapter translates native events into a unified `IncomingMessage` (`platform`, `conversationId`, `userId`, `text`, `images`, `reply()`) and hands it to `router.handle()`. Adding a new messaging platform only requires creating an adapter under `src/adapters/` implementing `name`, `start(onMessage)`, `send(conversationId, text)`, and `mention(userId)` — `core/` and `services/` stay untouched.

```text
index.js                        App wiring: database, AI service, router, adapters, scheduler, web server
src/adapters/discord/           Discord client, slash commands (/personality, /listen, /memo, /roast, /tldr, /bill, ...)
src/adapters/whatsapp/          WhatsApp Web (Baileys) self-chat adapter + reconnect/pairing manager
src/skills/                     Pre-LLM deterministic workflows (utility bills, WhatsApp quick commands)
src/core/                       router.js & conversationStore.js (platform-independent logic)
src/services/                   gemini.js, geminiUsage.js, personality.js, memo.js, reminder.js, status.js, alert.js, backup.js
src/server.js & adminRoutes.js  Express server (/health, /status, /bill, /admin) with rate-limited Basic Auth guard
src/web/                        Zero-dependency single-file pages: admin.html, status.html, bill.html
database/models/                Setting, Prompt, ChannelPersonality, ChannelMemo, Message, Reminder, Bill, GeminiCall, GeminiUsageDaily
test/                           Node built-in test runner (`npm test`)
```

---

## Quick Start

### Prerequisites

- **Node.js 20+**
- **Google Gemini API Key**: [Google AI Studio](https://aistudio.google.com/apikey)
- **Discord Bot Token** *(optional — Discord starts only when set)*: [Discord Developer Portal](https://discord.com/developers/applications)

### Installation

```bash
git clone https://github.com/wenzhiTeo/omni-ai-bot.git
cd omni-ai-bot
npm install
cp .env.example .env
```

Edit `.env` with your credentials:

```env
GEMINI_API_KEY=your_gemini_api_key
DISCORD_TOKEN=your_discord_bot_token
INIT_CHANNEL_ID=optional_startup_notification_channel_id
BLACKLISTED_CHANNEL_IDS=optional_comma_separated_channel_ids
```

For Discord, ensure your bot has **Send Messages**, **Read Message History**, **Use Slash Commands**, **Mention Everyone**, and **Attach Files** permissions, and enable **Message Content Intent** + **Guild Members Intent** in the Discord Developer Portal.

### Run

```bash
npm start        # Production mode
npm run dev      # Watch mode
npm test         # Run unit tests
```

**Built-in Web Endpoints** (localhost-only until `ADMIN_PASSWORD` is configured):

- Admin console: `http://localhost:3000/admin`
- Status dashboard: `http://localhost:3000/status`
- Utility bill generator: `http://localhost:3000/bill`
- Health check: `http://localhost:3000/health`

---

## Usage

### Discord Slash Commands

| Command | Description |
| :--- | :--- |
| `/help` | Show available commands and quick usage tips |
| `/ping` | Check bot latency and responsiveness |
| `/personality` | Pick from presets or craft a custom AI persona for the current channel |
| `/listen on\|off\|status` | Whitelist (`on`, server managers), pause (`off`), or inspect passive group listening |
| `/memo` | Manage per-channel member impressions and group inside jokes (`add` / list / remove) |
| `/roast` | Playfully roast, generate a cyber-profile, or praise a member using recent messages & memos |
| `/tldr` | Summarize the last 10–100 channel messages in the channel's active persona |
| `/bill` | Generate a clean copy-paste utility bill split template (ephemeral, no DB write) |
| `/remind` / `/reminders` / `/clear-reminders` | Schedule (`HHMM`), list, or clear personal reminders |
| `/reset` | Clear conversation memory for the current channel |
| `/status` | Compact ephemeral health check embed (server managers only) |

### WhatsApp Self-Chat & Utility Bills

Links to your own WhatsApp number as a companion device (via [Baileys](https://github.com/WhiskeySockets/Baileys)) and **strictly listens only to your "Message yourself" chat**. Replies start with `🤖`.

- Send text (`水电费 9月 wifi 100 水 6.50 电 25.6`) or bill photos/PDFs captioned `水电费`: the AI extracts amounts and deterministic code computes the split draft.
- While a draft is open (6-hour TTL): adjust lines (`电 25.60`), remove lines (`删 电`), send extra photos (auto-coalesced), confirm (`确认` sends to `BILL_RECIPIENT` and archives to SQLite), or cancel (`取消`).
- Quick commands: `帮助` / `/help`, `状态` / `/status`, `重置` / `/reset`, `提醒 1430 拿快递` / `提醒 每月5号 2000 算水电费`, `提醒列表`, `清空提醒`, `最近账单` / `/bills`.

> [!WARNING]
> Baileys is an unofficial WhatsApp Web client and violates WhatsApp's Terms of Service. Keep usage personal and low-volume; bill photos are sent to the configured AI provider for OCR extraction.

---

## Configuration

| Variable | Description | Required | Example |
| :--- | :--- | :---: | :--- |
| `GEMINI_API_KEY` | Google Gemini API key | Yes | `AIzaSyC...` |
| `DISCORD_TOKEN` | Discord bot token (enables Discord adapter) | No | `MTIzNDU2Nzg5...` |
| `MODEL_NAME` | Initial LLM model name ¹ | No | `gemini-2.5-flash` |
| `MAX_OUTPUT_TOKENS` | Max output tokens per reply ¹ | No | `4096` |
| `HISTORY_LIMIT` | Recent messages sent as context per conversation ¹ | No | `20` |
| `HISTORY_RETENTION_DAYS` | Retention window in days (`0` = keep forever, default `30`) | No | `30` |
| `WHATSAPP_PHONE` | Your WhatsApp number with country code (enables WhatsApp adapter) | No | `60123456789` |
| `BILL_RECIPIENT` | Confirmed bill recipient number with country code | No | `60198765432` |
| `BILL_SPLIT` | Default number of people splitting bills (default `2`) | No | `2` |
| `ADMIN_PASSWORD` | Basic Auth password for `/admin` & `/status` (unset = localhost-only) | No | `strong-secret` |
| `TZ` | Timezone for scheduled reminders | No | `Asia/Singapore` |

¹ Read on first launch to seed the `Settings` table; afterwards update live in `/admin` without restarting. See `.env.example` for all options.

---

## Deployment

Step-by-step PM2 production deployment guide (Chinese): [docs/deploy-pm2-zh.md](docs/deploy-pm2-zh.md).

---

## License

[MIT](LICENSE)
