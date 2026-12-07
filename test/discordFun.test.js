import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import express from "express";
import { PermissionsBitField, MessageFlags } from "discord.js";
import { createRouter, parseModelDirectives } from "../src/core/router.js";
import { createConversationStore } from "../src/core/conversationStore.js";
import { createMemoService } from "../src/services/memo.js";
import { memoCommand } from "../src/adapters/discord/commands/memo.js";
import { tldrCommand } from "../src/adapters/discord/commands/tldr.js";
import { roastCommand } from "../src/adapters/discord/commands/roast.js";
import { billCommand } from "../src/adapters/discord/commands/bill.js";
import { commands, commandMap } from "../src/adapters/discord/commands/index.js";
import CommandHandler from "../src/adapters/discord/commandHandler.js";
import { createTestDb, silentLogger } from "./helpers.js";

process.env.GEMINI_API_KEY ||= "test-key";
const { billRoutes } = await import("../src/server.js");

test("parseModelDirectives extracts [SKIP] and [REACT:emoji] cleanly", () => {
    assert.deepEqual(parseModelDirectives("[SKIP]"), { skip: true, reactions: [], text: "" });
    assert.deepEqual(parseModelDirectives(" [REACT:💀] "), { skip: false, reactions: ["💀"], text: "" });
    assert.deepEqual(parseModelDirectives("[REACT:😂] 哈哈哈这也太真实了"), {
        skip: false,
        reactions: ["😂"],
        text: "哈哈哈这也太真实了",
    });
    assert.deepEqual(parseModelDirectives("[REACT:🔥][REACT:👍] 牛哇！"), {
        skip: false,
        reactions: ["🔥", "👍"],
        text: "牛哇！",
    });
});

test("router handles replyTo quote context, pure ambient [REACT:emoji], and combined reaction + text", async () => {
    const { Message } = await createTestDb();
    let clock = 10_000;
    const aiCalls = [];
    const responses = ["[REACT:💀]", "[REACT:😂] 确实在吹牛！"];
    const router = createRouter({
        ai: {
            async generate(input) {
                aiCalls.push(input);
                return responses.shift() ?? "ok";
            },
        },
        store: createConversationStore(Message),
        getSystemPrompt: async () => "PERSONA",
        ambient: { activeWindowMs: 120_000, cooldownMs: 90_000 },
        now: () => clock,
        logger: silentLogger,
    });

    // 1. Ambient message gets a pure [REACT:💀] reaction: no text sent, buffered, cooldown engaged
    const reacted = [];
    const replies1 = [];
    await router.handle({
        platform: "discord",
        conversationId: "c1",
        userId: "u1",
        userName: "Bob",
        isGroup: true,
        direct: false,
        text: "我今晚一定10点睡",
        react: async (e) => reacted.push(e),
        reply: async (t) => replies1.push(t),
    });
    assert.deepEqual(reacted, ["💀"]);
    assert.deepEqual(replies1, []);
    assert.equal(router.stats().handled, 1);

    // 20s later in ambient mode: cooldown prevents burning another API call
    clock += 20_000;
    await router.handle({
        platform: "discord",
        conversationId: "c1",
        userId: "u2",
        userName: "Ann",
        isGroup: true,
        direct: false,
        text: "信你个鬼",
        reply: async () => {},
    });
    assert.equal(aiCalls.length, 1);

    // 2. Direct @mention quoting Bob's message: receives both buffered context AND replyTo quote, reacts + replies cleanly
    clock += 10_000;
    const directReacts = [];
    const directReplies = [];
    await router.handle({
        platform: "discord",
        conversationId: "c1",
        userId: "u2",
        userName: "Ann",
        isGroup: true,
        direct: true,
        replyTo: { userName: "Bob", text: "我今晚一定10点睡", isSelf: false },
        text: "锐评一下他",
        react: async (e) => directReacts.push(e),
        reply: async (t) => directReplies.push(t),
    });
    assert.match(aiCalls[1].text, /「回复 Bob: "我今晚一定10点睡"」/);
    assert.match(aiCalls[1].text, /Ann: 锐评一下他/);
    assert.deepEqual(directReacts, ["😂"]);
    assert.deepEqual(directReplies, ["确实在吹牛！"]);

    // Saved assistant message in DB must not contain raw [REACT:...] tag
    const savedModel = await Message.findOne({ where: { role: "model" } });
    assert.equal(savedModel.text, "确实在吹牛！");
});

test("DiscordAdapter resolves reply references (cache + fetchReference) and treats replying to bot as direct", async () => {
    process.env.GEMINI_API_KEY ||= "test-key";
    const { DiscordAdapter } = await import("../src/adapters/discord/index.js");
    const adapter = new DiscordAdapter({
        config: { BLACKLISTED_CHANNEL_IDS: [], IS_MENTION_ONLY: true },
        services: {},
    });
    const botUser = { id: "bot-99" };
    adapter.client.destroy();
    adapter.client = { user: botUser };

    // 1. Replying to the bot's own message in an @mention-only channel WITHOUT @mentioning the bot in content
    const botMsg = {
        id: "m-bot",
        author: { id: "bot-99", username: "Bot" },
        content: "你猜猜看？",
        attachments: new Map(),
    };
    const replyToBot = {
        author: { bot: false, id: "u-1", username: "Han" },
        member: { displayName: "Han" },
        system: false,
        reference: { messageId: "m-bot" },
        channel: {
            id: "c-unlisted",
            messages: { cache: new Map([["m-bot", botMsg]]) },
            sendTyping: async () => {},
        },
        mentions: { has: () => false, users: new Map() },
        content: "我猜是猫！",
        inGuild: () => true,
        attachments: new Map(),
        react: async () => {},
    };
    const inc1 = adapter.normalize(replyToBot);
    assert.ok(inc1, "replying to the bot's own message must trigger even with @mention toggled off");
    assert.equal(inc1.direct, true);
    assert.deepEqual(inc1.replyTo, {
        userName: "Bot",
        text: "你猜猜看？",
        hasAttachments: false,
        isSelf: true,
    });

    // 2. Uncached reference fetched via resolveReferencedMessage() + @bot mention to roast another member
    const bobMsg = {
        id: "m-bob",
        author: { id: "u-bob", username: "Bob" },
        member: { displayName: "老王" },
        content: "我再也不熬夜了",
        attachments: new Map(),
    };
    const roastMsg = {
        author: { bot: false, id: "u-1", username: "Han" },
        member: { displayName: "Han" },
        system: false,
        reference: { messageId: "m-bob" },
        fetchReference: async () => bobMsg,
        channel: { id: "c-unlisted", messages: { cache: new Map() }, sendTyping: async () => {} },
        mentions: {
            has: (u) => u === botUser,
            users: new Map([["u-bob", { id: "u-bob", bot: false }]]),
        },
        content: "<@bot-99> 他这句话可信度多少",
        inGuild: () => true,
        attachments: new Map(),
    };
    const resolved = await adapter.resolveReferencedMessage(roastMsg);
    const inc2 = adapter.normalize(roastMsg, { referencedMessage: resolved });
    assert.equal(inc2.direct, true);
    assert.equal(inc2.addressedToOthers, false);
    assert.equal(inc2.replyTo.userName, "老王");
    assert.equal(inc2.replyTo.text, "我再也不熬夜了");
});

test("memoService + /memo command: add, list, remove, admin-only clear, cap, and cached prompt injection", async () => {
    assert.equal(commandMap.get("memo"), memoCommand);
    const { ChannelMemo } = await createTestDb();
    const memoService = createMemoService({ ChannelMemo, maxPerChannel: 3 });
    const services = { memoService };

    const runMemo = async (sub, opts = {}, { admin = false } = {}) => {
        const replies = [];
        await memoCommand.execute({
            channelId: "chan-1",
            user: { id: "u1", username: "Han" },
            member: { displayName: "Han" },
            memberPermissions: new PermissionsBitField(admin ? [PermissionsBitField.Flags.ManageGuild] : []),
            options: {
                getSubcommand: () => sub,
                getString: (k) => opts[k] ?? null,
                getUser: (k) => opts[k] ?? null,
                getMember: () => opts.targetMember ?? null,
                getInteger: (k) => opts[k] ?? null,
            },
            reply: async (p) => replies.push(p),
        }, services);
        return replies[0];
    };

    // Add member memo & channel-wide meme
    const r1 = await runMemo("add", {
        content: "天天喊减肥但半夜必点烧烤",
        user: { id: "u-ming", username: "ming" },
        targetMember: { displayName: "阿明" },
    });
    assert.match(r1.content, /@阿明/);

    await runMemo("add", { content: "群里说「快到了」等于刚睡醒" });
    await runMemo("add", { content: "周五固定开黑夜" });

    // Cap enforcement (maxPerChannel = 3)
    const rCap = await runMemo("add", { content: "第四条超限" });
    assert.equal(rCap.flags, MessageFlags.Ephemeral);
    assert.match(rCap.content, /上限/);

    // Prompt block includes both member impression & channel meme
    const block = await memoService.getPromptBlock("discord:chan-1");
    assert.match(block, /群友「阿明」：天天喊减肥但半夜必点烧烤/);
    assert.match(block, /\[本群梗\]：群里说「快到了」等于刚睡醒/);

    // List embed
    const listReply = await runMemo("list");
    assert.match(listReply.embeds[0].toJSON().description, /阿明/);

    // Remove single item invalidates cache immediately
    const all = await memoService.listMemos("discord:chan-1");
    await runMemo("remove", { id: all[2].id });
    assert.doesNotMatch(await memoService.getPromptBlock("discord:chan-1"), /周五固定开黑夜/);

    // Non-admin cannot clear all; admin can
    const denied = await runMemo("clear", {}, { admin: false });
    assert.equal(denied.flags, MessageFlags.Ephemeral);
    assert.equal((await memoService.listMemos("discord:chan-1")).length, 2);

    const cleared = await runMemo("clear", {}, { admin: true });
    assert.match(cleared.content, /已清空本频道全部 2 条/);
    assert.equal(await memoService.getPromptBlock("discord:chan-1"), "");
});

test("/tldr and /roast summarize channel drama and roast/profile members in character", async () => {
    assert.equal(commandMap.get("tldr"), tldrCommand);
    assert.equal(commandMap.get("roast"), roastCommand);

    const { ChannelMemo } = await createTestDb();
    const memoService = createMemoService({ ChannelMemo });
    await memoService.addMemo({
        conversationKey: "discord:c1",
        targetUserId: "u-bob",
        targetUserName: "老王",
        content: "号称黄金圣斗士其实把把白给",
    });

    const aiInputs = [];
    const services = {
        memoService,
        getSystemPrompt: async (key) => `毒舌黑猫人设\n\n${await memoService.getPromptBlock(key)}`,
        ai: {
            async generate(input) {
                aiInputs.push(input);
                return "本喵总结完毕：老王又在吹牛被群嘲啦！";
            },
        },
    };

    const messages = new Map([
        ["3", { id: "3", createdTimestamp: 3000, author: { id: "u-ann", username: "Ann" }, member: { displayName: "安安" }, content: "你昨天战绩 0-12 好意思说" }],
        ["1", { id: "1", createdTimestamp: 1000, author: { id: "u-bob", username: "Bob" }, member: { displayName: "老王" }, content: "今晚带你们躺赢" }],
        ["2", { id: "2", createdTimestamp: 2000, author: { id: "u-bob", username: "Bob" }, member: { displayName: "老王" }, content: "我这把绝对超神" }],
    ]);

    // 1. /tldr sorts oldest-first and injects channel persona
    const tldrEdits = [];
    await tldrCommand.execute({
        channelId: "c1",
        user: { username: "Han" },
        member: { displayName: "Han" },
        options: { getInteger: () => 50 },
        channel: { messages: { fetch: async () => messages } },
        deferReply: async () => {},
        editReply: async (p) => tldrEdits.push(p),
    }, services);
    assert.match(aiInputs[0].system, /毒舌黑猫人设/);
    assert.ok(aiInputs[0].text.indexOf("今晚带你们躺赢") < aiInputs[0].text.indexOf("0-12"), "messages must be sorted chronologically");
    assert.match(tldrEdits[0].embeds[0].toJSON().title, /爬楼吃瓜总结/);

    // 2. /roast combines member's channel quotes + memos; lurker gets witty ghost reply without wasting AI tokens
    const roastEdits = [];
    await roastCommand.execute({
        channelId: "c1",
        options: {
            getUser: () => ({ id: "u-bob", username: "Bob" }),
            getMember: () => ({ displayName: "老王" }),
            getString: () => "profile",
        },
        channel: { messages: { fetch: async () => messages } },
        deferReply: async () => {},
        editReply: async (p) => roastEdits.push(p),
    }, services);
    assert.match(aiInputs[1].text, /把把白给/);
    assert.match(aiInputs[1].text, /今晚带你们躺赢/);
    assert.match(roastEdits[0].embeds[0].toJSON().title, /群友成分鉴定：老王/);

    const lurkerEdits = [];
    await roastCommand.execute({
        channelId: "c1",
        options: {
            getUser: () => ({ id: "u-ghost", username: "Ghost" }),
            getMember: () => ({ displayName: "潜水员" }),
            getString: () => null,
        },
        channel: { messages: { fetch: async () => messages } },
        deferReply: async () => {},
        editReply: async (p) => lurkerEdits.push(p),
    }, services);
    assert.equal(aiInputs.length, 2, "lurker with 0 quotes and 0 memos must not burn AI tokens");
    assert.match(lurkerEdits[0].content, /赛博潜水艇/);

    // 3. CommandHandler respects per-command cooldown (15s on /tldr)
    const handler = new CommandHandler({}, "fake-token");
    assert.equal(handler.checkCooldown("u1", "tldr", tldrCommand.cooldown), null);
    assert.ok(handler.checkCooldown("u1", "tldr", tldrCommand.cooldown) >= 14);
});

test("Discord /bill command and /bill light-theme web routes work cleanly", async () => {
    assert.equal(commandMap.get("bill"), billCommand);

    const replies = [];
    await billCommand.execute({
        options: {
            getNumber: (k) => ({ water: 6.5, electricity: 25.6 }[k] ?? null),
            getString: (k) => (k === "month" ? "9月" : null),
            getInteger: () => null,
        },
        reply: async (p) => replies.push(p),
    }, {
        getBillConfig: async () => ({ people: 2, defaultItemsText: "Wi-Fi 100" }),
    });
    assert.equal(replies[0].flags, MessageFlags.Ephemeral);
    assert.match(replies[0].content, /^水电费\n\d{4} 年 9 月\nWi-Fi = 100\.00 \/ 2 = 50\.00/);
    assert.match(replies[0].content, /总计 RM66\.05$/);

    // Web /bill and /bill/config.json
    const app = express();
    app.use(billRoutes({
        getBillConfig: async () => ({ people: 3, defaults: "Wi-Fi 120" }),
    }));
    const server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const htmlRes = await fetch(`${base}/bill`);
        assert.equal(htmlRes.status, 200);
        const html = await htmlRes.text();
        assert.match(html, /#f7f8fa/);
        assert.match(html, /#ffffff/);
        assert.match(html, /#1a1d23/);
        assert.match(html, /#2563eb/);

        const cfg = await (await fetch(`${base}/bill/config.json`)).json();
        assert.deepEqual(cfg, { people: 3, defaults: "Wi-Fi 120" });
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test("all Discord slash commands serialize cleanly and all web HTML inline scripts compile", async () => {
    const payloads = commands.map((c) => c.data.toJSON());
    assert.equal(payloads.length, 13);
    for (const cmd of payloads) {
        assert.ok(cmd.name && cmd.description.length <= 100, cmd.name);
    }

    for (const file of ["src/web/admin.html", "src/web/bill.html", "src/web/status.html"]) {
        const html = await readFile(new URL(`../${file}`, import.meta.url), "utf8");
        const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)];
        assert.ok(scripts.length > 0, file);
        scripts.forEach(([, code], idx) => {
            new vm.Script(code, { filename: `${file}#${idx}` });
        });
    }
});
