import { Sequelize } from "sequelize";
import MessageModel from "../database/models/message.js";
import ReminderModel from "../database/models/reminder.js";
import BillModel from "../database/models/bill.js";
import SettingModel from "../database/models/setting.js";
import PromptModel from "../database/models/prompt.js";
import ChannelPersonalityModel from "../database/models/channelPersonality.js";
import ChannelMemoModel from "../database/models/channelMemo.js";
import GeminiCallModel from "../database/models/geminiCall.js";
import GeminiUsageDailyModel from "../database/models/geminiUsageDaily.js";

/** Fresh in-memory database with the real models. */
export async function createTestDb() {
    const sequelize = new Sequelize({ dialect: "sqlite", storage: ":memory:", logging: false });
    const Message = MessageModel(sequelize);
    const Reminder = ReminderModel(sequelize);
    const Bill = BillModel(sequelize);
    const Setting = SettingModel(sequelize);
    const Prompt = PromptModel(sequelize);
    const ChannelPersonality = ChannelPersonalityModel(sequelize);
    const ChannelMemo = ChannelMemoModel(sequelize);
    const GeminiCall = GeminiCallModel(sequelize);
    const GeminiUsageDaily = GeminiUsageDailyModel(sequelize);
    await sequelize.sync();
    return { sequelize, Message, Reminder, Bill, Setting, Prompt, ChannelPersonality, ChannelMemo, GeminiCall, GeminiUsageDaily };
}

export const silentLogger = { error() {}, warn() {}, log() {} };
