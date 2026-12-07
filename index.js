import config from "./src/config/index.js";
import { sequelize, Prompt, Message, Reminder, Bill, Setting, ChannelPersonality, ChannelMemo, GeminiCall, GeminiUsageDaily, initializeDatabase } from "./database/index.js";
import { GeminiService } from "./src/services/gemini.js";
import { createGeminiUsageRecorder, createGeminiUsageQueries } from "./src/services/geminiUsage.js";
import { ReminderService } from "./src/services/reminder.js";
import { createPersonalityService } from "./src/services/personality.js";
import { createMemoService } from "./src/services/memo.js";
import { createConversationStore } from "./src/core/conversationStore.js";
import { createRouter } from "./src/core/router.js";
import { DiscordAdapter } from "./src/adapters/discord/index.js";
import { WhatsAppAdapter } from "./src/adapters/whatsapp/index.js";
import { createBillSkill } from "./src/skills/bills/index.js";
import { createWhatsAppCommandSkill } from "./src/skills/whatsappCommands/index.js";
import { createStatusCollector } from "./src/services/status.js";
import { createWhatsAppAlertMonitor } from "./src/services/alert.js";
import { createDatabaseSnapshot, runRollingBackup } from "./src/services/backup.js";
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
let cachedBillRecipient = config.BILL_RECIPIENT || null;
const getSettings = async () => {
    const current = await Setting.current();
    if (current) cachedBillRecipient = current.billRecipient || config.BILL_RECIPIENT || null;
    return current;
};
await getSettings();

const geminiUsage = createGeminiUsageRecorder({
    sequelize,
    GeminiCall,
    GeminiUsageDaily,
    retentionDays: config.GEMINI_LOG_RETENTION_DAYS,
    maxRows: config.GEMINI_LOG_MAX_ROWS,
    dailyRetentionDays: config.GEMINI_USAGE_RETENTION_DAYS,
    flushIntervalMs: config.GEMINI_LOG_FLUSH_MS,
});
geminiUsage.start();

const ai = new GeminiService({
    apiKeys: config.GEMINI_API_KEYS,
    model: config.MODEL_NAME,
    hardModel: config.HARD_MODEL_NAME,
    hardThinkingLevel: config.HARD_THINKING_LEVEL,
    fallbackModels: config.MODEL_FALLBACKS,
    onAttempt: geminiUsage.record,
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

const memoService = createMemoService({ ChannelMemo });

const getSystemPrompt = async (key) => {
    const [base, memoBlock] = await Promise.all([
        personalityService.getSystemPrompt(key),
        memoService.getPromptBlock(key),
    ]);
    return [base, memoBlock].filter(Boolean).join("\n\n");
};
const isPersonalityConfigured = async (key) =>
    !key.startsWith("discord:") || Boolean(await personalityService.getChannelPersonality(key));
const canListenAmbient = async (key) =>
    !key.startsWith("discord:") || await personalityService.canListenAmbient(key);
const store = createConversationStore(Message, { limit: config.HISTORY_LIMIT });

// Platform adapters, keyed by name. Filled in below.
const adapters = new Map();
const reminderService = new ReminderService({ Reminder, adapters });
let router;

// Shared by the /status web page, Discord /status, and WhatsApp "状态"
const getStatus = createStatusCollector({
    adapters,
    router: { stats: () => router ? router.stats() : { handled: 0, failed: 0, lastError: null } },
    models: { Message, Reminder, Prompt, Setting },
    databasePath: config.DATABASE_PATH,
});

const getBillConfig = async () => {
    const s = await getSettings();
    return {
        people: s?.billSplit ?? config.BILL_SPLIT,
        defaultItemsText: s?.billDefaults ?? config.BILL_DEFAULTS ?? "",
    };
};

const skills = [
    createBillSkill({
        people: config.BILL_SPLIT,
        defaultItemsText: config.BILL_DEFAULTS,
        allowImplicit: true,
        getConfig: getBillConfig,
        platforms: ["whatsapp"],
    }),
    createWhatsAppCommandSkill({
        reminderService,
        conversationStore: store,
        getStatus,
        silentUnmatched: true,
        platforms: ["whatsapp"],
    }),
    createBillSkill({
        allowedUsers: config.DISCORD_BILL_USER_IDS,
        people: config.BILL_SPLIT,
        defaultItemsText: config.BILL_DEFAULTS,
        getConfig: getBillConfig,
        platforms: ["discord"],
    }),
];
router = createRouter({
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
    reminderService,
    conversationStore: store,
    personalityService,
    memoService,
    getSystemPrompt,
    getBillConfig,
    onPauseAmbient,
    getStatus,
};

const whatsappAlertMonitor = createWhatsAppAlertMonitor({
    getAlertChannelId: async () => (await getSettings())?.alertChannelId || config.DISCORD_ALERT_CHANNEL_ID || null,
    sendAlert: async (channelId, text) => {
        const dc = adapters.get("discord");
        if (!dc?.connected) return;
        await dc.send(channelId, text);
    },
    graceMs: config.WHATSAPP_ALERT_GRACE_MS,
});

if (config.DISCORD_TOKEN) {
    adapters.set("discord", new DiscordAdapter({ config, services }));
}
if (config.WHATSAPP_PHONE) {
    adapters.set("whatsapp", new WhatsAppAdapter({
        config,
        onStateChange: (info) => whatsappAlertMonitor.handleState(info),
        getBillRecipient: () => cachedBillRecipient,
    }));
}
if (adapters.size === 0) {
    console.warn("⚠️ No platform configured (set DISCORD_TOKEN and/or WHATSAPP_PHONE). Only the web server will run.");
}

const server = startServer({
    models: { Prompt, Message, Reminder, Bill, Setting, ChannelPersonality, ChannelMemo },
    memoService,
    listModels: () => ai.listModels(),
    geminiUsage: {
        recorder: geminiUsage,
        queries: createGeminiUsageQueries({ GeminiCall, GeminiUsageDaily }),
        keyStatus: () => ai.keyStatus(),
        chain: { hardModel: config.HARD_MODEL_NAME, fallbacks: config.MODEL_FALLBACKS },
    },
    whatsapp: adapters.get("whatsapp"),
    resolveChannelMeta: (channelId) => adapters.get("discord")?.resolveChannelMeta?.(channelId) ?? null,
    createBackup: (targetPath) => createDatabaseSnapshot(sequelize, targetPath),
    onPauseAmbient,
    onPauseAllAmbient,
    getStatus,
});

for (const adapter of adapters.values()) {
    try {
        await adapter.start(router.handle);
    } catch (error) {
        // Keep failed adapters registered so /status reports the failure and /admin can recover them
        console.error(`❌ Failed to start ${adapter.name} adapter:`, error);
    }
}

const scheduler = setupCronJobs(
    {
        reminderService: services.reminderService,
        conversationStore: services.conversationStore,
        pruneGeminiUsage: () => geminiUsage.prune(),
        runBackup: () => runRollingBackup({
            sequelize,
            backupDir: config.BACKUP_DIR,
            retentionDays: config.BACKUP_RETENTION_DAYS,
        }),
    },
    { historyRetentionDays: config.HISTORY_RETENTION_DAYS },
);

let shuttingDown = false;
async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`🛑 Received ${signal}, shutting down gracefully...`);
    whatsappAlertMonitor.stop();
    scheduler?.stop?.();
    for (const adapter of adapters.values()) adapter.stop?.();
    await geminiUsage.stop().catch(() => {});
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
