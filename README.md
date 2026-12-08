# Discord AI Bot

A Discord bot powered by Google Gemini AI with intelligent conversation, scheduled reminders, and web-based admin panel.

## 🎯 Key Features

- **🤖 Fun Discord Group Companion**: Custom per-channel souls (`/personality`), whitelisted ambient participation (`/listen`), **reply-quote context awareness**, and **live Emoji Reactions (`[REACT:😂]`)**
- **📒 Member Impressions & Group Fun Commands**: `/memo` inside-joke & member impression book, `/tldr` in-character channel catch-up summaries, and `/roast` playful member roasts / profiles / praise
- **💸 Stateless Copy-Paste Bill Templates**: Zero DB, zero AI tokens — enter amounts (`水电费 6.5 25.6` with optional monthly fixed defaults like `Wi-Fi 100`) and get a clean, unprefixed template ready to copy; also available via Discord `/bill` and the `/bill` web calculator
- **📱 Silent-by-Default WhatsApp Toolkit**: Protects your "Message yourself" memo chat from unsolicited chatter and token burn; wake AI on demand with `.` or `ai `
- **⏰ Natural & Recurring Reminders**: Countdown (`20分钟后`), daily, weekly-by-weekday (`每周三`), and monthly reminders with single-item deletion
- **🛠️ Lightweight Web Admin**: Zero-dependency built-in panel (model/failover usage stats, bill defaults, channel whitelist, channel memos, WhatsApp quick reconnect & pairing, one-click SQLite backup export)

## 🚀 Quick Start

### Prerequisites
- Node.js (version 20 or higher)
- Discord Bot Token: [Get one here](https://discord.com/developers/applications)
- Google Gemini API Key: [Get one here](https://aistudio.google.com/apikey)

### Installation

1. **Clone and Install**
   ```bash
   git clone https://github.com/wenzhiTeo/gemini-omni-bot.git
   cd gemini-omni-bot
   npm install
   ```

2. **Environment Setup**
   Create `.env` file:
   ```env
   DISCORD_TOKEN=your_discord_bot_token
   GEMINI_API_KEY=your_gemini_api_key
   INIT_CHANNEL_ID=startup_notification_channel_id_optional
   BLACKLISTED_CHANNEL_IDS=channel1,channel2,channel3_optional
   ```

3. **Discord Bot Permissions**
   
   In Discord Developer Portal, ensure your bot has:
   - Send Messages
   - Read Message History
   - Use Slash Commands
   - Mention Everyone
   - Attach Files
   
   Enable these intents:
   - Message Content Intent
   - Guild Members Intent

4. **Start the Bot**
   ```bash
   npm start
   ```
   
   **Available URLs:**
   - Admin panel: `http://localhost:3000/admin` (local-only until `ADMIN_PASSWORD` is set)
   - Bill template calculator: `http://localhost:3000/bill`
   - Status page: `http://localhost:3000/status`
   - Health check: `http://localhost:3000/health`

## 📖 Usage

### Basic Discord UseCase

#### 💬 Chat with AI
```
@YourBot Hello! How are you today?
@YourBot [upload image] What do you see in this picture?
```

#### 🔧 Slash Commands
```
/help                    # Show all available commands and features
/personality             # Pick Top 3 presets or craft a custom AI soul for this channel
/listen on|off|status    # Whitelist (`on`, managers only), pause (`off`), or check (`status`) passive group listening
/memo add|list|remove    # Manage channel member impressions and inside jokes
/tldr [count]            # Summarize the last 10-100 channel messages in character
/roast user [mode]       # Playfully roast, profile, or praise a member based on recent chatter & memos
/bill                    # Privately generate a clean copy-paste utility bill template
/remind                  # Set a one-off or recurring reminder
/reminders               # List all your active reminders
/clear-reminders         # Clear all your active reminders
/reset                   # Clear the bot's memory of this channel
/ping                    # Check bot latency and status
/status                  # Bot & server status, only you see it (server managers only)
```

#### ⏰ Set Reminders
Use the `/remind` command with time in HHMM format:
```
/remind time:1430 message:Team meeting reminder
/remind time:0900 message:Take medication
/remind time:2000 message:Call mom
```

### WhatsApp: Stateless Bill Template & Silent Toolkit

The bot links to your own WhatsApp number as a device and only listens to your **"Message yourself"** chat. Ordinary notes, links, and photos stay **completely silent** (zero token usage).

Type your utility amounts and get a **clean, unprefixed message** ready to copy-paste (zero DB writes, zero AI calls):

```
水电费 9月 wifi 100 水 6.50 电 25.6
```

With fixed monthly items configured in `/admin` (e.g. `Wi-Fi 100`), just enter Water + Electricity:

```
水电费 6.5 25.6
```

Returns the exact ready-to-copy block:

```
水电费
2026 年 9 月
Wi-Fi = 100.00 / 2 = 50.00
水费 = 6.50 / 2 = 3.25
电费 = 25.60 / 2 = 12.80
总计 RM66.05
```

#### 💡 WhatsApp Quick Commands (in "Message yourself")
- `帮助` / `?`: Show the concise toolkit cheatsheet
- `水电费 6.5 25.6` / `水 6.5 电 25.6`: Generate a clean copy-paste bill template immediately
- `提醒 20分钟后 关火` / `提醒 每周三 2000 倒垃圾` / `提醒 每月5号 2000 算水电费`: Local reminders (`提醒列表`, `删提醒 1`, `清空提醒`)
- `. <question>` / `ai <question>`: Wake Gemini AI on demand
- `状态` / `重置`: Server health summary or clear AI chat memory

> Uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial WhatsApp Web client; keep usage personal and low-volume, or use `/bill` on the web or Discord anytime.

### Admin Panel

Visit `http://localhost:3000/admin` (zero-dependency built-in panel, protected by the same local-only / `ADMIN_PASSWORD` guard as `/status`) to:

- **🎛️ Model Settings & Master Switch**: Change the Gemini model (with an on-demand **Fetch available models** button querying the Gemini API), temperature, reply length, history limit, and the global passive-listening emergency brake
- **📢 Channels & Listening**: Default-deny passive listening; add new Discord channels to the whitelist directly, edit channel personas, or toggle passive listening per channel with one click
- **📝 Prompts**: Create, edit, and activate global default prompts (used by WhatsApp)
- **🔄 Live Updates**: Every setting, listening toggle, and prompt edit applies on the next message, no restart
- **💬 History, Reminders & Bills**: Filter/clear conversation history and manage reminders and bills

### Status Page

`http://localhost:3000/status` shows at a glance whether everything is fine: platform
connections, current model and personality, failed replies since start (with the last
error message), server memory / swap / disk / load, the bot's own memory, and stored data.
Problems are listed at the top. It refreshes every 30 seconds and is protected like `/admin`.

On your phone, use the Discord `/status` command instead: the same checks in a compact
embed, visible only to you. By default only members who can manage the server see the
command (change it under Server Settings → Integrations).


## ⚙️ Configuration

### Environment Variables

| Variable                  | Description                                             | Required | Example              |
| ------------------------- | ------------------------------------------------------- | -------- | -------------------- |
| `GEMINI_API_KEY`          | Google Gemini API key                                   | ✅        | `AIzaSyC...`         |
| `DISCORD_TOKEN`           | Discord bot token (Discord starts only when set)        | ❌        | `MTIzNDU2Nzg5...`    |
| `MODEL_NAME`              | Gemini model ¹                                          | ❌        | `gemini-2.5-flash`   |
| `MAX_OUTPUT_TOKENS`       | Longest reply, in tokens ¹                              | ❌        | `4096`               |
| `HISTORY_LIMIT`           | Past messages sent to the model per conversation ¹      | ❌        | `20`                 |
| `HISTORY_RETENTION_DAYS`  | Days to keep stored history (`0` = forever, default 30) | ❌        | `30`                 |
| `INIT_CHANNEL_ID`         | Startup notification channel                            | ❌        | `123456789012345678` |
| `BLACKLISTED_CHANNEL_IDS` | Ignored channels (comma-separated)                      | ❌        | `123,456,789`        |
| `WHATSAPP_PHONE`          | Your WhatsApp number (digits, with country code). WhatsApp starts only when set | ❌ | `60123456789` |
| `BILL_RECIPIENT`          | Who receives confirmed bills (digits, with country code) | ❌        | `60198765432`        |
| `BILL_SPLIT`              | How many people share the bills (default 2)             | ❌        | `2`                  |
| `ADMIN_PASSWORD`          | Password for `/admin`. Unset = local access only        | ❌        |                      |
| `TZ`                      | Timezone for `/remind` times                            | ❌        | `Asia/Singapore`     |

¹ Only read on the first start, to fill the *Settings* table. After that, change them in the admin panel (*Settings*); editing `.env` has no effect.

See `.env.example` for the full list.


## 🧱 Architecture

```
index.js                     wiring: database, AI, router, adapters, scheduler, web server
src/adapters/<platform>/     everything platform-specific (discord, whatsapp)
src/skills/                  features that run before AI chat (bills)
src/core/router.js           platform-independent message handling
src/core/conversationStore.js  chat history per conversation, stored in SQLite
src/services/                gemini.js (stateless AI client), personality.js (channel souls), reminder.js (DB-backed reminders)
src/server.js                Express: /health, /status, /admin, platform webhooks
src/adminRoutes.js           lightweight /admin JSON API
src/web/                     status.html, admin.html (zero-dependency pages, no build step)
database/models/             Prompt, ChannelPersonality, Message, Reminder, Bill, Setting
test/                        `npm test`
```

An adapter turns a platform event into a plain `IncomingMessage`
(`platform`, `conversationId`, `userId`, `text`, `images`, `reply()`) and passes it to
`router.handle()`. To add a platform, add a folder under `src/adapters/` that implements
`name`, `start(onMessage)`, `send(conversationId, text)` and `mention(userId)`, then register
it in `index.js`. Nothing in `core/` or `services/` needs to change.

Each conversation (one Discord channel, one WhatsApp chat) has its own history; the last
`history_limit` messages (admin panel → *Settings*) are sent to the model. Reminders are stored in the database and
survive restarts.

## 🚢 Deployment

Step-by-step pm2 guide (Chinese): [docs/deploy-pm2-zh.md](docs/deploy-pm2-zh.md)

## 🛠️ Tech Stack

| Category      | Technology         | Purpose                     |
| ------------- | ------------------ | --------------------------- |
| **Bot**       | Discord.js         | Discord API integration     |
| **AI**        | Google Gemini  | Natural language processing |
| **Database**  | SQLite + Sequelize | Data storage                |
| **Admin**     | Built-in HTML + Express | Zero-dependency lightweight admin UI |
| **Scheduler** | node-cron          | Reminder system             |
| **Server**    | Express.js         | Web service                 |


## 🌐 Language Support

- **English**: README.md (this file)
- **中文**: [README-zh.md](README-zh.md)
