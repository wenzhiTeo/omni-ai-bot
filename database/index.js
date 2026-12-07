import { Sequelize } from "sequelize";
import config from "../src/config/index.js";
import PromptModel from "./models/prompt.js";
import MessageModel from "./models/message.js";
import ReminderModel from "./models/reminder.js";
import BillModel from "./models/bill.js";
import SettingModel from "./models/setting.js";
import ChannelPersonalityModel from "./models/channelPersonality.js";
import ChannelMemoModel from "./models/channelMemo.js";
import GeminiCallModel from "./models/geminiCall.js";
import GeminiUsageDailyModel from "./models/geminiUsageDaily.js";

const sequelize = new Sequelize({
    dialect: "sqlite",
    storage: config.DATABASE_PATH,
    logging: config.ENABLE_DEBUG_LOGS ? console.log : false
});

const Prompt = PromptModel(sequelize);
const Message = MessageModel(sequelize);
const Reminder = ReminderModel(sequelize);
const Bill = BillModel(sequelize);
const Setting = SettingModel(sequelize);
const ChannelPersonality = ChannelPersonalityModel(sequelize);
const ChannelMemo = ChannelMemoModel(sequelize);
const GeminiCall = GeminiCallModel(sequelize);
const GeminiUsageDaily = GeminiUsageDailyModel(sequelize);

/** Safely adds a missing column to an existing SQLite table without touching existing data. */
async function ensureColumn(table, column, definition) {
    const [columns] = await sequelize.query(`PRAGMA table_info("${table}")`);
    if (columns.some((col) => col.name === column)) return false;
    await sequelize.query(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`);
    return true;
}

async function initializeDatabase() {
    await sequelize.authenticate();
    // WAL + busy_timeout prevent SQLITE_BUSY under concurrent Discord/WhatsApp/web/cron access
    await sequelize.query("PRAGMA journal_mode = WAL;");
    await sequelize.query("PRAGMA busy_timeout = 5000;");
    // Creates missing tables; never drops or alters existing ones
    await sequelize.sync();
    // Safe additive migrations for existing database.sqlite files
    await ensureColumn("settings", "ambient_listening_enabled", "TINYINT(1) NOT NULL DEFAULT 1");
    const addedBillSplit = await ensureColumn("settings", "bill_split", "INTEGER NOT NULL DEFAULT 2");
    const addedBillRecipient = await ensureColumn("settings", "bill_recipient", "VARCHAR(255)");
    const addedBillDefaults = await ensureColumn("settings", "bill_defaults", "VARCHAR(255)");
    const addedAlertChannel = await ensureColumn("settings", "alert_channel_id", "VARCHAR(255)");
    await ensureColumn("channel_personalities", "ambient_enabled", "TINYINT(1) NOT NULL DEFAULT 0");
    await ensureColumn("reminders", "recurrence", "VARCHAR(32)");
    await Prompt.seedDefaults();
    // First start only: copy the .env settings into the database, editable in /admin from then on
    await Setting.seedDefaults({
        model: config.MODEL_NAME,
        maxOutputTokens: config.MAX_OUTPUT_TOKENS,
        historyLimit: config.HISTORY_LIMIT,
        billSplit: config.BILL_SPLIT,
        billRecipient: config.BILL_RECIPIENT || null,
        billDefaults: config.BILL_DEFAULTS || null,
        alertChannelId: config.DISCORD_ALERT_CHANNEL_ID || null,
    });
    // One-time backfill when upgrading an existing database with newly added settings columns
    if (addedBillSplit || addedBillRecipient || addedBillDefaults || addedAlertChannel) {
        const row = await Setting.findByPk(1);
        if (row) {
            const patch = {};
            if (addedBillSplit) patch.bill_split = config.BILL_SPLIT;
            if (addedBillRecipient && config.BILL_RECIPIENT) patch.bill_recipient = config.BILL_RECIPIENT;
            if (addedBillDefaults && config.BILL_DEFAULTS) patch.bill_defaults = config.BILL_DEFAULTS;
            if (addedAlertChannel && config.DISCORD_ALERT_CHANNEL_ID) patch.alert_channel_id = config.DISCORD_ALERT_CHANNEL_ID;
            if (Object.keys(patch).length > 0) await row.update(patch);
        }
    }
    console.log("✅ Database ready");
}

export { sequelize, Prompt, Message, Reminder, Bill, Setting, ChannelPersonality, ChannelMemo, GeminiCall, GeminiUsageDaily, initializeDatabase };
