import test from "node:test";
import assert from "node:assert/strict";
import { createPersonalityService } from "../src/services/personality.js";
import {
    buildOnboardingPayload,
    buildDraftPayload,
    findOnboardingChannel,
    handlePersonalityInteraction,
} from "../src/adapters/discord/personalityFlow.js";
import { personalityCommand } from "../src/adapters/discord/commands/personality.js";
import { listenCommand } from "../src/adapters/discord/commands/listen.js";
import { commandMap } from "../src/adapters/discord/commands/index.js";
import { createRouter } from "../src/core/router.js";
import { createConversationStore } from "../src/core/conversationStore.js";
import { createTestDb, silentLogger } from "./helpers.js";

async function setup({ extractImpl } = {}) {
    const db = await createTestDb();
    await db.Prompt.seedDefaults();
    const extractCalls = [];
    const ai = {
        async extractJson(input) {
            extractCalls.push(input);
            if (extractImpl) return extractImpl(input, extractCalls.length);
            return {
                title: "傲娇黑猫阿煤",
                summary: "- 表面高冷毒舌，其实非常关心群友\n- 说话简短爱接梗\n- 正经问题会认真帮忙",
                greeting: "哼，既然你们诚心邀请，本喵就勉为其难留下来陪聊吧。",
                systemPrompt: "你是一只傲娇但贴心的黑猫阿煤，在群聊里用简短口语自然交流。",
            };
        },
        async generate({ system, text }) {
            return `[${system.slice(0, 10)}] ${text}`;
        },
    };
    const service = createPersonalityService({
        ai,
        Prompt: db.Prompt,
        ChannelPersonality: db.ChannelPersonality,
        Setting: db.Setting,
        defaultPrompt: "NEUTRAL_DEFAULT",
    });
    await db.Setting.seedDefaults({ model: "gemini-test", maxOutputTokens: 100, historyLimit: 10 });
    await service.hydrate();
    return { db, ai, service, extractCalls };
}

test("seedDefaults creates 3 presets and topPresets ranks by usage_count", async () => {
    const { db, service } = await setup();
    const presets = await service.getTopPresets(3);
    assert.equal(presets.length, 3);
    assert.equal(presets[0].title, "小云雀来海 个性");

    await presets[2].incrementUsage();
    await presets[2].incrementUsage();
    const ranked = await service.getTopPresets(3);
    assert.equal(ranked[0].id, presets[2].id);

    const payload = buildOnboardingPayload({ presets: ranked });
    assert.equal(payload.components[0].components.length, 3);
    assert.equal(payload.components[1].components[0].data.custom_id, "persona:custom");
});

test("unconfigured Discord channel blocks ambient listening, while @mention uses neutral default + tip and WhatsApp stays untouched", async () => {
    process.env.GEMINI_API_KEY ||= "test-key";
    const { DiscordAdapter } = await import("../src/adapters/discord/index.js");
    const { db, service } = await setup();

    // WhatsApp keeps using the global active Prompt ("小云雀来海 个性")
    const waPrompt = await service.getSystemPrompt("whatsapp:60123456789");
    assert.match(waPrompt, /小云雀来海/);

    // Discord channel is unconfigured -> ambient listening is OFF
    assert.equal(service.isConfiguredSync("discord:c1"), false);
    const adapter = new DiscordAdapter({
        config: {
            BLACKLISTED_CHANNEL_IDS: [],
            IS_MENTION_ONLY: true,
            DISCORD_AMBIENT_MODE: true,
            DISCORD_AMBIENT_CHANNEL_IDS: ["c1"],
            DISCORD_DEBOUNCE_MS: 0,
        },
        services: { personalityService: service },
    });
    const botUser = { id: "bot-1" };
    adapter.client.destroy();
    adapter.client = { user: botUser };

    const unmentioned = {
        author: { bot: false, id: "u1", username: "Han" },
        member: { displayName: "Han" },
        system: false,
        channel: { id: "c1", sendTyping: async () => {} },
        mentions: { has: () => false, users: new Map() },
        content: "大家好啊",
        inGuild: () => true,
        attachments: new Map(),
    };
    assert.equal(adapter.normalize(unmentioned), null, "unconfigured channel must not listen to unmentioned chatter");

    const mentioned = { ...unmentioned, mentions: { has: (u) => u === botUser, users: new Map() }, content: "<@bot-1> 你好" };
    const incoming = adapter.normalize(mentioned);
    assert.equal(incoming.direct, true);

    // Router answers @mention with neutral default + setup tip, and ignores any ambient message
    const aiCalls = [];
    const router = createRouter({
        ai: { async generate(input) { aiCalls.push(input); return "你好，有什么可以帮你？"; } },
        store: createConversationStore(db.Message),
        getSystemPrompt: (key) => service.getSystemPrompt(key),
        isPersonalityConfigured: (key) => !key.startsWith("discord:") || service.isConfiguredSync(key),
        logger: silentLogger,
    });

    const replies = [];
    await router.handle({
        platform: "discord", conversationId: "c1", userId: "u1", userName: "Han", isGroup: true, direct: true, text: "你好",
        reply: async (r) => { replies.push(r); },
    });
    assert.equal(aiCalls[0].system, "NEUTRAL_DEFAULT");
    assert.match(replies[0], /你好，有什么可以帮你？/);
    assert.match(replies[0], /\/personality/);

    // Stored assistant history stays clean (does not include the setup tip)
    const savedReply = await db.Message.findOne({ where: { role: "model" } });
    assert.equal(savedReply.text, "你好，有什么可以帮你？");

    // Defense-in-depth in router: unconfigured ambient message does not invoke AI
    const ambientReplies = [];
    await router.handle({
        platform: "discord", conversationId: "c1", userId: "u1", userName: "Han", isGroup: true, direct: false, text: "随便聊聊",
        reply: async (r) => { ambientReplies.push(r); },
    });
    assert.equal(aiCalls.length, 1);
    assert.deepEqual(ambientReplies, []);
});

test("custom soul flow: modal explore -> tweak -> confirm saves to prompts, enables listening, and preserves WhatsApp prompt", async () => {
    const { db, ai, service, extractCalls } = await setup({
        extractImpl: (input, n) => n === 1
            ? {
                title: "傲娇黑猫阿煤",
                summary: "初版摘要：高冷毒舌黑猫",
                greeting: "哼，本喵来了。",
                systemPrompt: "初版系统提示词",
            }
            : {
                title: "温柔黑猫阿煤",
                summary: "调整后摘要：更温柔的粘人黑猫",
                greeting: "喵～我来陪你们聊天啦！",
                systemPrompt: "调整后系统提示词：温柔黑猫",
            },
    });
    const services = { personalityService: service, ai };

    // 1. Clicking Custom opens modal
    const shownModals = [];
    await handlePersonalityInteraction({
        customId: "persona:custom",
        channelId: "chan-9",
        isButton: () => true,
        showModal: async (m) => { shownModals.push(m); },
    }, services);
    assert.equal(shownModals.length, 1);
    assert.equal(shownModals[0].toJSON().custom_id, "persona:modal:create");

    // 2. Submitting modal explores soul and shows summary; ambient is STILL off before confirm
    const edits = [];
    await handlePersonalityInteraction({
        customId: "persona:modal:create",
        channelId: "chan-9",
        isModalSubmit: () => true,
        fields: { getTextInputValue: () => "一只毒舌黑猫" },
        deferReply: async () => {},
        editReply: async (p) => { edits.push(p); },
    }, services);
    assert.equal(extractCalls.length, 1);
    assert.equal(service.isConfiguredSync("discord:chan-9"), false, "must stay unconfigured until confirmed");
    assert.match(edits[0].embeds[0].toJSON().title, /傲娇黑猫阿煤/);

    // 3. Tweaking refines the existing draft
    await handlePersonalityInteraction({
        customId: "persona:modal:tweak",
        channelId: "chan-9",
        isModalSubmit: () => true,
        fields: { getTextInputValue: () => "再温柔一点" },
        deferReply: async () => {},
        editReply: async (p) => { edits.push(p); },
    }, services);
    assert.equal(extractCalls.length, 2);
    assert.match(extractCalls[1].text, /再温柔一点/);
    assert.equal(service.isConfiguredSync("discord:chan-9"), false);

    // 4. Confirming saves to `prompts` (is_active: false), binds channel, enables ambient listening, and greets
    const confirmEdits = [];
    const followUps = [];
    await handlePersonalityInteraction({
        customId: "persona:confirm",
        channelId: "chan-9",
        isButton: () => true,
        deferUpdate: async () => {},
        editReply: async (p) => { confirmEdits.push(p); },
        followUp: async (p) => { followUps.push(p); },
    }, services);

    assert.equal(service.isConfiguredSync("discord:chan-9"), true);
    assert.equal(await service.getSystemPrompt("discord:chan-9"), "调整后系统提示词：温柔黑猫");
    assert.equal(followUps[0].content, "喵～我来陪你们聊天啦！");
    assert.deepEqual(confirmEdits[0].components, []);

    // Saved to prompts table for /admin editing without changing WhatsApp's global active prompt
    const savedPrompt = await db.Prompt.getByTitle("温柔黑猫阿煤");
    assert.ok(savedPrompt);
    assert.equal(savedPrompt.is_active, false);
    assert.match(await service.getSystemPrompt("whatsapp:me"), /小云雀来海/);

    // Live edit in /admin reflects immediately for that channel
    await savedPrompt.update({ content: "在后台改过的黑猫人设" });
    assert.equal(await service.getSystemPrompt("discord:chan-9"), "在后台改过的黑猫人设");

    // Re-hydrating on restart preserves configured state
    const freshService = createPersonalityService({
        ai, Prompt: db.Prompt, ChannelPersonality: db.ChannelPersonality, defaultPrompt: "NEUTRAL_DEFAULT",
    });
    await freshService.hydrate();
    assert.equal(freshService.isConfiguredSync("discord:chan-9"), true);
});

test("preset button activates personality and reset pauses ambient listening again", async () => {
    const { db, ai, service } = await setup();
    const presets = await service.getTopPresets(3);
    const services = { personalityService: service, ai };

    const followUps = [];
    await handlePersonalityInteraction({
        customId: `persona:preset:${presets[1].id}`,
        channelId: "chan-2",
        isButton: () => true,
        deferUpdate: async () => {},
        editReply: async () => {},
        followUp: async (p) => { followUps.push(p); },
    }, services);

    assert.equal(service.isConfiguredSync("discord:chan-2"), true);
    assert.match(await service.getSystemPrompt("discord:chan-2"), /专业/);
    assert.equal(followUps.length, 1);

    // Reset returns channel to @mention-only
    await handlePersonalityInteraction({
        customId: "persona:reset",
        channelId: "chan-2",
        isButton: () => true,
        deferUpdate: async () => {},
        editReply: async () => {},
    }, services);
    assert.equal(service.isConfiguredSync("discord:chan-2"), false);
    assert.equal(await service.getSystemPrompt("discord:chan-2"), "NEUTRAL_DEFAULT");
    assert.equal(await db.ChannelPersonality.count({ where: { conversationKey: "discord:chan-2" } }), 0);
});

test("/personality command is registered and findOnboardingChannel selects a writable channel", async () => {
    assert.equal(commandMap.get("personality"), personalityCommand);
    const { service } = await setup();
    const replies = [];
    await personalityCommand.execute(
        { channelId: "c-new", reply: async (p) => { replies.push(p); } },
        { personalityService: service },
    );
    assert.equal(replies.length, 1);
    assert.equal(replies[0].components[0].components.length, 3);

    const draftPayload = buildDraftPayload({ title: "T", summary: "S", greeting: "Hi" });
    assert.equal(draftPayload.components[0].components.length, 4);

    const writable = { id: "ch-ok", isTextBased: () => true, isThread: () => false, permissionsFor: () => ({ has: () => true }) };
    const readonly = { id: "ch-no", isTextBased: () => true, isThread: () => false, permissionsFor: () => ({ has: () => false }) };
    const guild = {
        members: { me: {} },
        systemChannel: readonly,
        channels: { cache: new Map([["1", readonly], ["2", writable]]) },
    };
    assert.equal(findOnboardingChannel(guild).id, "ch-ok");
});

test("/listen off/on/status and live /admin toggles pause passive listening while keeping personality for @mentions", async () => {
    assert.equal(commandMap.get("listen"), listenCommand);
    const { db, service } = await setup();
    const presets = await service.getTopPresets(3);
    await service.activatePreset("discord:c7", presets[1].id); // 专业助手

    const pausedChannels = [];
    const services = {
        personalityService: service,
        onPauseAmbient: (id) => pausedChannels.push(id),
    };
    const runListen = async (sub) => {
        const replies = [];
        await listenCommand.execute({
            channelId: "c7",
            options: { getSubcommand: () => sub },
            reply: async (p) => { replies.push(p.content); },
        }, services);
        return replies[0];
    };

    // 1. Initially active
    assert.equal(await service.canListenAmbient("discord:c7"), true);
    assert.match(await runListen("status"), /群聊自然旁听中/);

    // 2. /listen off pauses passive listening, triggers brake callback, keeps personality intact
    const offMsg = await runListen("off");
    assert.match(offMsg, /已暂停/);
    assert.deepEqual(pausedChannels, ["c7"]);
    assert.equal(await service.canListenAmbient("discord:c7"), false);
    assert.equal(service.isConfiguredSync("discord:c7"), true);

    // Router ignores unmentioned ambient message while paused, but still answers @mention in character without unconfigured tip
    const aiCalls = [];
    const router = createRouter({
        ai: { async generate(input) { aiCalls.push(input); return "收到，我来帮你处理。"; } },
        store: createConversationStore(db.Message),
        getSystemPrompt: (key) => service.getSystemPrompt(key),
        isPersonalityConfigured: async (key) => Boolean(await service.getChannelPersonality(key)),
        canListenAmbient: (key) => service.canListenAmbient(key),
        logger: silentLogger,
    });

    const ambientReplies = [];
    await router.handle({
        platform: "discord", conversationId: "c7", userId: "u1", userName: "Han", isGroup: true, direct: false, text: "随便聊聊",
        reply: async (r) => { ambientReplies.push(r); },
    });
    assert.equal(aiCalls.length, 0);
    assert.deepEqual(ambientReplies, []);

    const directReplies = [];
    await router.handle({
        platform: "discord", conversationId: "c7", userId: "u1", userName: "Han", isGroup: true, direct: true, text: "帮我查一下",
        reply: async (r) => { directReplies.push(r); },
    });
    assert.equal(aiCalls.length, 1);
    assert.match(aiCalls[0].system, /专业/, "explicit @mention keeps the channel's configured personality");
    assert.equal(directReplies[0], "收到，我来帮你处理。", "no unconfigured tip shown when only paused");

    // 3. /listen on resumes passive listening
    assert.match(await runListen("on"), /已恢复/);
    assert.equal(await service.canListenAmbient("discord:c7"), true);

    // 4. Simulating direct /admin edit: global Setting.ambient_listening_enabled = false stops passive listening immediately
    await db.Setting.update({ ambient_listening_enabled: false }, { where: { id: 1 } });
    assert.equal(await service.canListenAmbient("discord:c7"), false);
    assert.match(await runListen("status"), /已全局暂停/);

    // Re-enable global switch in /admin, then disable single channel directly in /admin
    await db.Setting.update({ ambient_listening_enabled: true }, { where: { id: 1 } });
    assert.equal(await service.canListenAmbient("discord:c7"), true);

    await db.ChannelPersonality.update({ ambient_enabled: false }, { where: { conversationKey: "discord:c7" } });
    assert.equal(await service.canListenAmbient("discord:c7"), false);

    // Re-enable via /personality button
    const buttonEdits = [];
    await handlePersonalityInteraction({
        customId: "persona:ambient:on",
        channelId: "c7",
        isButton: () => true,
        deferUpdate: async () => {},
        editReply: async (p) => { buttonEdits.push(p.content); },
    }, services);
    assert.match(buttonEdits[0], /已恢复/);
    assert.equal(await service.canListenAmbient("discord:c7"), true);
});
