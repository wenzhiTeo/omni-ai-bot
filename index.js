import config from "./src/config/index.js";
import { sequelize, Prompt, Message, Reminder, Bill, Setting, ChannelPersonality, initializeDatabase } from "./database/index.js";
import { GeminiService } from "./src/services/gemini.js";
import { ReminderService } from "./src/services/reminder.js";
import { createPersonalityService } from "./src/services/personality.js";
import { createConversationStore } from "./src/core/conversationStore.js";
import { createRouter } from "./src/core/router.js";
import { DiscordAdapter } from "./src/adapters/discord/index.js";
import { WhatsAppAdapter } from "./src/adapters/whatsapp/index.js";
import { createBillSkill } from "./src/skills/bills/index.js";
import { createStatusCollector } from "./src/services/status.js";
import { setupCronJobs } from "./src/scheduler.js";
import startServer from "./src/server.js";

const DEFAULT_PROMPT = "你是一个聊天机器人，友好、有帮助且富有创造力。";

process.on("unhandledRejection", (error) => {
    console.error("❌ Unhandled rejection:", error);
});

try {
    await initializeDatabase();
} catch (error) {
    console.error("❌ Database failed:", error);
    process.exit(1);
}

// Settings are read on every message, so edits in the admin panel apply immediately
const getSettings = () => Setting.current();

const ai = new GeminiService({
    apiKey: config.GEMINI_API_KEY,
    model: config.MODEL_NAME,
    maxOutputTokens: config.MAX_OUTPUT_TOKENS,
    getSettings,
});
const personalityService = createPersonalityService({
    ai,
    Prompt,
    ChannelPersonality,
    Setting,
    defaultPrompt: DEFAULT_PROMPT,
});
await personalityService.hydrate();

const getSystemPrompt = (key) => personalityService.getSystemPrompt(key);
const isPersonalityConfigured = async (key) =>
    !key.startsWith("discord:") || Boolean(await personalityService.getChannelPersonality(key));
const canListenAmbient = async (key) =>
    !key.startsWith("discord:") || await personalityService.canListenAmbient(key);
const store = createConversationStore(Message, { limit: config.HISTORY_LIMIT });

// Platform adapters, keyed by name. Filled in below.
const adapters = new Map();

const skills = [
    createBillSkill({
        ai,
        Bill,
        adapters,
        recipient: config.BILL_RECIPIENT,
        people: config.BILL_SPLIT,
        // Sending to a WhatsApp contact must only be triggered from your own WhatsApp
        platforms: ["whatsapp"],
    }),
    createBillSkill({
        ai,
        Bill,
        adapters,
        recipient: config.DISCORD_BILL_CHANNEL_ID,
        fallbackToCurrentChannel: true,
        allowedUsers: config.DISCORD_BILL_USER_IDS,
        people: config.BILL_SPLIT,
        platforms: ["discord"],
    }),
];
const router = createRouter({
    ai,
    store,
    getSystemPrompt,
    isPersonalityConfigured,
    canListenAmbient,
    getSettings,
    skills,
    ambient: {
        activeWindowMs: config.DISCORD_ACTIVE_WINDOW_MS,
        cooldownMs: config.DISCORD_AMBIENT_COOLDOWN_MS,
    },
});
// Shared by the /status web page and the Discord /status command
const getStatus = createStatusCollector({
    adapters,
    router,
    models: { Message, Reminder, Prompt, Setting },
    databasePath: config.DATABASE_PATH,
});
const onPauseAmbient = (channelId) => {
    adapters.get("discord")?.cancelPending(channelId);
    router.clearAmbientBuffer(`discord:${channelId}`);
};
const onPauseAllAmbient = () => {
    adapters.get("discord")?.cancelAllPending();
    router.clearAllAmbientBuffers();
};

const services = {
    ai,
    reminderService: new ReminderService({ Reminder, adapters }),
    conversationStore: store,
    personalityService,
    onPauseAmbient,
    getStatus,
};

if (config.DISCORD_TOKEN) {
    adapters.set("discord", new DiscordAdapter({ config, services }));
}
if (config.WHATSAPP_PHONE) {
    adapters.set("whatsapp", new WhatsAppAdapter({ config }));
}
if (adapters.size === 0) {
    console.warn("⚠️ No platform configured (set DISCORD_TOKEN and/or WHATSAPP_PHONE). Only the web server will run.");
}

const server = startServer({
    models: { Prompt, Message, Reminder, Bill, Setting, ChannelPersonality },
    listModels: () => ai.listModels(),
    whatsapp: adapters.get("whatsapp"),
    onPauseAmbient,
    onPauseAllAmbient,
    getStatus,
});

for (const adapter of adapters.values()) {
    try {
        await adapter.start(router.handle);
    } catch (error) {
        console.error(`❌ Failed to start ${adapter.name} adapter:`, error);
        adapters.delete(adapter.name);
    }
}

const scheduler = setupCronJobs(services, { historyRetentionDays: config.HISTORY_RETENTION_DAYS });

let shuttingDown = false;
async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`🛑 Received ${signal}, shutting down gracefully...`);
    scheduler?.stop?.();
    for (const adapter of adapters.values()) adapter.stop?.();
    await Promise.allSettled([
        new Promise((resolve) => server.close(resolve)),
        sequelize.close(),
    ]);
    process.exit(0);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// Optional startup announcement or first-time personality onboarding on Discord
const discord = adapters.get("discord");
if (discord && config.INIT_CHANNEL_ID) {
    const initKey = `discord:${config.INIT_CHANNEL_ID}`;
    try {
        if (personalityService.isConfiguredSync(initKey)) {
            const intro = await ai.generate({
                system: await getSystemPrompt(initKey),
                text: "简单介绍一下你自己，用一段话",
            });
            await discord.send(config.INIT_CHANNEL_ID, `@everyone 🤖 AI assistant is now ONLINE!\n${intro}`);
        } else {
            await discord.sendOnboarding(config.INIT_CHANNEL_ID);
        }
    } catch (error) {
        console.error("❌ Failed to send startup message:", error.message);
    }
}
