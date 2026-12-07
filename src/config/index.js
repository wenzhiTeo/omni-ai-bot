import dotenv from "dotenv";
dotenv.config();

const int = (value, fallback) => parseInt(value, 10) || fallback;
const nonNegInt = (value, fallback) => {
    const parsed = parseInt(value, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};
const list = (value) => value?.split(",").map((item) => item.trim()).filter(Boolean) ?? [];
// "name=key,name=key" or plain "key" -> [{ name, key }]; names only appear in logs
const parseKeys = (value) => list(value).map((entry, index) => {
    const at = entry.indexOf("=");
    return at > 0
        ? { name: entry.slice(0, at).trim(), key: entry.slice(at + 1).trim() }
        : { name: `key${index + 1}`, key: entry };
}).filter(({ key }) => key);

const config = {
    // Gemini
    // One key, or several as "name=key,name=key". For every model the keys are tried
    // in this order; the next model is used only when all of them are rate-limited.
    GEMINI_API_KEYS: parseKeys(process.env.GEMINI_API_KEY),
    // Default (simple) model. Only read on the first start, then edited in /admin.
    MODEL_NAME: process.env.MODEL_NAME || "gemini-3.5-flash-lite",
    // First model for hard requests (code, 八字, long or analytical questions)
    HARD_MODEL_NAME: process.env.HARD_MODEL_NAME || "gemini-4-hydrogen",
    // minimal | low | medium | high (the hard model defaults to high, which is slow)
    HARD_THINKING_LEVEL: process.env.HARD_THINKING_LEVEL || "low",
    // Tried in order after the first model of either tier, when every key is rate-limited
    MODEL_FALLBACKS: process.env.MODEL_FALLBACKS !== undefined
        ? list(process.env.MODEL_FALLBACKS)
        : ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite", "gemma-4-31b-it", "gemma-4-26b-a4b-it"],
    MAX_OUTPUT_TOKENS: int(process.env.MAX_OUTPUT_TOKENS, 4096),
    // How many past messages of a conversation are sent to the model
    HISTORY_LIMIT: int(process.env.HISTORY_LIMIT, 20),
    // Stored messages older than this are deleted once a day (0 = keep forever)
    HISTORY_RETENTION_DAYS: process.env.HISTORY_RETENTION_DAYS === "0"
        ? 0
        : int(process.env.HISTORY_RETENTION_DAYS, 30),

    // Discord (the adapter is enabled when DISCORD_TOKEN is set)
    DISCORD_TOKEN: process.env.DISCORD_TOKEN,
    INIT_CHANNEL_ID: process.env.INIT_CHANNEL_ID,
    // Optional Discord channel for operational alerts (e.g. WhatsApp disconnect/recovery; also editable in /admin)
    DISCORD_ALERT_CHANNEL_ID: process.env.DISCORD_ALERT_CHANNEL_ID,
    WHATSAPP_ALERT_GRACE_MS: nonNegInt(process.env.WHATSAPP_ALERT_GRACE_MS, 5 * 60 * 1000),
    BLACKLISTED_CHANNEL_IDS: list(process.env.BLACKLISTED_CHANNEL_IDS),
    IS_MENTION_ONLY: process.env.IS_MENTION_ONLY !== "false",
    MAX_MESSAGE_LENGTH: int(process.env.MAX_MESSAGE_LENGTH, 2000),
    // Passive group listening timing knobs (channel whitelist & global switch live in SQLite /admin)
    DISCORD_DEBOUNCE_MS: nonNegInt(process.env.DISCORD_DEBOUNCE_MS, 4000),
    DISCORD_ACTIVE_WINDOW_MS: nonNegInt(process.env.DISCORD_ACTIVE_WINDOW_MS, 120_000),
    DISCORD_AMBIENT_COOLDOWN_MS: nonNegInt(process.env.DISCORD_AMBIENT_COOLDOWN_MS, 90_000),

    // WhatsApp (the adapter is enabled when WHATSAPP_PHONE is set).
    // The bot links to this number as a device and only listens to its "Message yourself" chat.
    WHATSAPP_PHONE: process.env.WHATSAPP_PHONE,
    // Login session. Anyone with these files can use your WhatsApp: keep it private.
    WHATSAPP_AUTH_DIR: process.env.WHATSAPP_AUTH_DIR || "whatsapp-auth",
    // Merge multi-photo gallery bursts sent within this window (ms)
    WHATSAPP_DEBOUNCE_MS: nonNegInt(process.env.WHATSAPP_DEBOUNCE_MS, 2500),

    // Utility bills
    // WhatsApp: who receives confirmed bills (phone number with country code, e.g. 60123456789)
    BILL_RECIPIENT: process.env.BILL_RECIPIENT,
    // Discord (optional): channel ID to post confirmed bills (defaults to current channel)
    DISCORD_BILL_CHANNEL_ID: process.env.DISCORD_BILL_CHANNEL_ID,
    // Discord (optional): comma-separated user IDs allowed to use the bill skill (empty = anyone)
    DISCORD_BILL_USER_IDS: list(process.env.DISCORD_BILL_USER_IDS),
    // How many people share the bills
    BILL_SPLIT: Math.max(1, int(process.env.BILL_SPLIT, 2)),
    // Optional fixed monthly items merged into every bill template, e.g. "Wi-Fi 100"
    BILL_DEFAULTS: (process.env.BILL_DEFAULTS ?? "").trim(),

    // Web server / admin panel
    ADMIN_PORT: int(process.env.ADMIN_PORT, 3000),
    // When ADMIN_PASSWORD is set, /admin asks for it (HTTP Basic auth).
    // When it is not set, /admin only answers requests from this machine.
    ADMIN_USER: process.env.ADMIN_USER || "admin",
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
    // Set true to protect / and /status with the same guard as /admin (default: public read-only)
    STATUS_REQUIRE_AUTH: process.env.STATUS_REQUIRE_AUTH === "true",

    // Gemini usage log shown in /admin. Per-call rows are kept this many days and
    // capped at GEMINI_LOG_MAX_ROWS (oldest deleted first); daily totals are tiny and kept longer.
    GEMINI_LOG_RETENTION_DAYS: nonNegInt(process.env.GEMINI_LOG_RETENTION_DAYS, 14),
    GEMINI_LOG_MAX_ROWS: nonNegInt(process.env.GEMINI_LOG_MAX_ROWS, 50_000),
    GEMINI_USAGE_RETENTION_DAYS: nonNegInt(process.env.GEMINI_USAGE_RETENTION_DAYS, 365),
    // Attempts are written to SQLite in one batch this often (ms)
    GEMINI_LOG_FLUSH_MS: nonNegInt(process.env.GEMINI_LOG_FLUSH_MS, 30_000),

    // Storage & backups
    DATABASE_PATH: process.env.DATABASE_PATH || "database.sqlite",
    BACKUP_DIR: process.env.BACKUP_DIR || "backups",
    BACKUP_RETENTION_DAYS: process.env.BACKUP_RETENTION_DAYS === "0"
        ? 0
        : int(process.env.BACKUP_RETENTION_DAYS, 7),

    // Image / PDF processing
    IMAGE_DOWNLOAD_TIMEOUT: int(process.env.IMAGE_DOWNLOAD_TIMEOUT, 15000),
    IMAGE_DOWNLOAD_RETRIES: int(process.env.IMAGE_DOWNLOAD_RETRIES, 3),
    MAX_ATTACHMENT_BYTES: int(process.env.MAX_ATTACHMENT_BYTES, 15 * 1024 * 1024),

    ENABLE_DEBUG_LOGS: process.env.ENABLE_DEBUG_LOGS === "true",
};

if (config.GEMINI_API_KEYS.length === 0) {
    console.error("❌ Missing required environment variable: GEMINI_API_KEY");
    process.exit(1);
}

export default config;
