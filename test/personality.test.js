import test from "node:test";
import assert from "node:assert/strict";
import { PermissionsBitField, MessageFlags } from "discord.js";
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

    // Discord channel is unconfigured -> default-deny ambient listening is OFF (no .env flags needed)
    assert.equal(service.isConfiguredSync("discord:c1"), false);
    const adapter = new DiscordAdapter({
        config: {
            BLACKLISTED_CHANNEL_IDS: [],
            IS_MENTION_ONLY: true,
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
        canListenAmbient: (key) => !key.startsWith("discord:") || service.canListenAmbient(key),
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

    // Setting a personality alone still keeps passive listening OFF until explicitly whitelisted
    const presets = await service.getTopPresets(3);
    await service.activatePreset("discord:c1", presets[1].id);
    assert.equal(service.isConfiguredSync("discord:c1"), true);
    assert.equal(service.isAmbientEnabledSync("discord:c1"), false);
    assert.equal(adapter.normalize(unmentioned), null, "configured but unwhitelisted channel must stay @mention-only");

    // Once whitelisted, ambient messages flow through automatically without any .env channel list
    await service.setAmbientEnabled("discord:c1", true);
    const ambientIncoming = adapter.normalize(unmentioned);
    assert.equal(ambientIncoming.direct, false);
});

test("custom soul flow: modal explore -> tweak -> confirm saves to prompts, keeps ambient default-off, and preserves WhatsApp prompt", async () => {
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

    // 4. Confirming saves to `prompts` (is_active: false), binds channel, keeps ambient OFF (default-deny), and greets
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
    assert.equal(service.isAmbientEnabledSync("discord:chan-9"), false, "new channel must remain unwhitelisted by default");
    assert.equal(await service.canListenAmbient("discord:chan-9"), false);
    assert.equal(await service.getSystemPrompt("discord:chan-9"), "调整后系统提示词：温柔黑猫");
    assert.equal(followUps[0].content, "喵～我来陪你们聊天啦！");
    assert.equal(confirmEdits[0].components.length, 1);
    assert.equal(confirmEdits[0].components[0].components[0].data.custom_id, "persona:ambient:on");

    // Saved to prompts table for /admin editing without changing WhatsApp's global active prompt
    const savedPrompt = await db.Prompt.getByTitle("温柔黑猫阿煤");
    assert.ok(savedPrompt);
    assert.equal(savedPrompt.is_active, false);
    assert.match(await service.getSystemPrompt("whatsapp:me"), /小云雀来海/);

    // Live edit in /admin reflects immediately for that channel
    await savedPrompt.update({ content: "在后台改过的黑猫人设" });
    assert.equal(await service.getSystemPrompt("discord:chan-9"), "在后台改过的黑猫人设");

    // Re-hydrating on restart preserves configured & default-off whitelist state
    const freshService = createPersonalityService({
        ai, Prompt: db.Prompt, ChannelPersonality: db.ChannelPersonality, Setting: db.Setting, defaultPrompt: "NEUTRAL_DEFAULT",
    });
    await freshService.hydrate();
    assert.equal(freshService.isConfiguredSync("discord:chan-9"), true);
    assert.equal(freshService.isAmbientEnabledSync("discord:chan-9"), false);
});

test("preset button sets personality without auto-whitelisting, preserves whitelist on switch, and reset clears both", async () => {
    const { db, ai, service } = await setup();
    const presets = await service.getTopPresets(3);
    const services = { personalityService: service, ai };

    const firstEdits = [];
    const followUps = [];
    await handlePersonalityInteraction({
        customId: `persona:preset:${presets[1].id}`,
        channelId: "chan-2",
        isButton: () => true,
        deferUpdate: async () => {},
        editReply: async (p) => { firstEdits.push(p); },
        followUp: async (p) => { followUps.push(p); },
    }, services);

    assert.equal(service.isConfiguredSync("discord:chan-2"), true);
    assert.equal(service.isAmbientEnabledSync("discord:chan-2"), false);
    assert.equal(firstEdits[0].components[0].components[0].data.custom_id, "persona:ambient:on");
    assert.match(await service.getSystemPrompt("discord:chan-2"), /专业/);
    assert.equal(followUps.length, 1);

    // After whitelisting, switching personality preserves whitelist status
    await service.setAmbientEnabled("discord:chan-2", true);
    const switchEdits = [];
    await handlePersonalityInteraction({
        customId: `persona:preset:${presets[0].id}`,
        channelId: "chan-2",
        isButton: () => true,
        deferUpdate: async () => {},
        editReply: async (p) => { switchEdits.push(p); },
        followUp: async () => {},
    }, services);
    assert.equal(service.isAmbientEnabledSync("discord:chan-2"), true);
    assert.deepEqual(switchEdits[0].components, []);

    // Reset returns channel to unconfigured & unwhitelisted (@mention-only)
    await handlePersonalityInteraction({
        customId: "persona:reset",
        channelId: "chan-2",
        isButton: () => true,
        deferUpdate: async () => {},
        editReply: async () => {},
    }, services);
    assert.equal(service.isConfiguredSync("discord:chan-2"), false);
    assert.equal(service.isAmbientEnabledSync("discord:chan-2"), false);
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

test("/listen enforces admin-only whitelisting, open emergency brake off, and live /admin toggles", async () => {
    assert.equal(commandMap.get("listen"), listenCommand);
    const { db, service } = await setup();
    const presets = await service.getTopPresets(3);
    await service.activatePreset("discord:c7", presets[1].id); // 专业助手

    const pausedChannels = [];
    const services = {
        personalityService: service,
        onPauseAmbient: (id) => pausedChannels.push(id),
    };
    const adminPerms = new PermissionsBitField([PermissionsBitField.Flags.ManageGuild]);
    const memberPerms = new PermissionsBitField([]);

    const runListen = async (sub, { admin = false } = {}) => {
        const replies = [];
        await listenCommand.execute({
            channelId: "c7",
            memberPermissions: admin ? adminPerms : memberPerms,
            options: { getSubcommand: () => sub },
            reply: async (p) => { replies.push(p); },
        }, services);
        return replies[0];
    };

    // 1. After /personality alone, passive listening is default-OFF
    assert.equal(await service.canListenAmbient("discord:c7"), false);
    assert.match((await runListen("status")).content, /未开白/);

    // 2. Non-admin cannot whitelist via /listen on or persona:ambient:on button
    const deniedCmd = await runListen("on", { admin: false });
    assert.match(deniedCmd.content, /管理员/);
    assert.equal(deniedCmd.flags, MessageFlags.Ephemeral);
    assert.equal(await service.canListenAmbient("discord:c7"), false);

    const deniedButton = [];
    await handlePersonalityInteraction({
        customId: "persona:ambient:on",
        channelId: "c7",
        memberPermissions: memberPerms,
        isButton: () => true,
        reply: async (p) => { deniedButton.push(p); },
    }, services);
    assert.match(deniedButton[0].content, /管理员/);
    assert.equal(deniedButton[0].flags, MessageFlags.Ephemeral);
    assert.equal(await service.canListenAmbient("discord:c7"), false);

    // 3. Admin can whitelist via /listen on
    const onMsg = await runListen("on", { admin: true });
    assert.match(onMsg.content, /白名单/);
    assert.equal(await service.canListenAmbient("discord:c7"), true);
    assert.match((await runListen("status")).content, /群聊自然旁听中/);

    // 4. Any member can hit /listen off emergency brake, keeping personality for @mentions
    const offMsg = await runListen("off", { admin: false });
    assert.match(offMsg.content, /已暂停/);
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

    // 5. Admin re-whitelists via /personality button
    const buttonEdits = [];
    await handlePersonalityInteraction({
        customId: "persona:ambient:on",
        channelId: "c7",
        memberPermissions: adminPerms,
        isButton: () => true,
        deferUpdate: async () => {},
        editReply: async (p) => { buttonEdits.push(p.content); },
    }, services);
    assert.match(buttonEdits[0], /白名单/);
    assert.equal(await service.canListenAmbient("discord:c7"), true);

    // 6. Simulating direct /admin edit: global Setting.ambient_listening_enabled = false stops passive listening immediately
    await db.Setting.update({ ambient_listening_enabled: false }, { where: { id: 1 } });
    assert.equal(await service.canListenAmbient("discord:c7"), false);
    assert.equal(service.isAmbientEnabledSync("discord:c7"), false);
    assert.match((await runListen("status")).content, /已全局暂停/);

    // Re-enable global switch in /admin, then disable single channel directly in /admin
    await db.Setting.update({ ambient_listening_enabled: true }, { where: { id: 1 } });
    assert.equal(await service.canListenAmbient("discord:c7"), true);

    await db.ChannelPersonality.update({ ambient_enabled: false }, { where: { conversationKey: "discord:c7" } });
    assert.equal(await service.canListenAmbient("discord:c7"), false);
});
