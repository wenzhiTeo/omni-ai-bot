import { Sequelize } from "sequelize";
import config from "../src/config/index.js";
import PromptModel from "./models/prompt.js";
import MessageModel from "./models/message.js";
import ReminderModel from "./models/reminder.js";
import BillModel from "./models/bill.js";
import SettingModel from "./models/setting.js";
import ChannelPersonalityModel from "./models/channelPersonality.js";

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

/** Safely adds a missing column to an existing SQLite table without touching existing data. */
async function ensureColumn(table, column, definition) {
    const [columns] = await sequelize.query(`PRAGMA table_info("${table}")`);
    if (columns.some((col) => col.name === column)) return;
    await sequelize.query(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`);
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
    await ensureColumn("channel_personalities", "ambient_enabled", "TINYINT(1) NOT NULL DEFAULT 1");
    await Prompt.seedDefaults();
    // First start only: copy the .env model settings into the database, editable in /admin from then on
    await Setting.seedDefaults({
        model: config.MODEL_NAME,
        maxOutputTokens: config.MAX_OUTPUT_TOKENS,
        historyLimit: config.HISTORY_LIMIT,
    });
    console.log("✅ Database ready");
}

export { sequelize, Prompt, Message, Reminder, Bill, Setting, ChannelPersonality, initializeDatabase };
