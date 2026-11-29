import test from "node:test";
import assert from "node:assert/strict";
import { createBillSkill } from "../src/skills/bills/index.js";
import { createTestDb, silentLogger } from "./helpers.js";

async function setup({ recipient = "60111111111", extracted, now = new Date(2026, 8, 20) } = {}) {
    const { Bill } = await createTestDb();
    const sent = [];
    const adapters = new Map([["whatsapp", { send: async (to, text) => { sent.push({ to, text }); } }]]);
    const ai = {
        extractCalls: 0,
        async extractJson() {
            this.extractCalls++;
            if (extracted instanceof Error) throw extracted;
            return extracted;
        },
    };
    let clock = now;
    const skill = createBillSkill({
        ai, Bill, adapters, recipient, people: 2, platforms: ["whatsapp"],
        now: () => clock, logger: silentLogger,
    });

    const replies = [];
    const say = (text, extra = {}) => skill.handle({
        platform: "whatsapp", conversationId: "me", userId: "me", text,
        reply: async (r) => { replies.push(r); }, ...extra,
    }, { key: "whatsapp:me" });

    return { skill, say, replies, sent, Bill, ai, advance: (ms) => { clock = new Date(+clock + ms); } };
}

const photo = { mimeType: "image/jpeg", load: async () => Buffer.from("jpeg") };

test("text bill -> preview -> confirm sends exactly the bill and saves it", async () => {
    const { say, replies, sent, Bill } = await setup();

    assert.equal(await say("水电费 9月 wifi 100 水 6.50 电 25.6"), true);
    assert.equal(sent.length, 0, "nothing is sent before confirming");
    assert.match(replies[0], /草稿/);
    assert.match(replies[0], /总计 RM66\.05/);

    assert.equal(await say("确认"), true);
    assert.deepEqual(sent, [{
        to: "60111111111",
        text: "水电费\n2026 年 9 月\nWi-Fi = 100.00 / 2 = 50.00\n水费 = 6.50 / 2 = 3.25\n电费 = 25.60 / 2 = 12.80\n总计 RM66.05",
    }]);
    const saved = await Bill.findOne();
    assert.equal(saved.totalCents, 6605);
    assert.equal(saved.month, 9);

    // The draft is gone: a second 确认 is just normal chat
    assert.equal(await say("确认"), false);
});

test("corrections, removals and cancel while a draft is open", async () => {
    const { say, replies, sent } = await setup();
    await say("水电费 wifi 100 电 25.6");

    await say("电 30");
    assert.match(replies.at(-1), /电费 = 30\.00 \/ 2 = 15\.00/);

    await say("删 wifi");
    assert.doesNotMatch(replies.at(-1), /Wi-Fi/);

    await say("取消");
    assert.equal(await say("确认"), false);
    assert.equal(sent.length, 0);
});

test("other messages fall through to chat and keep the draft", async () => {
    const { say } = await setup();
    await say("水电费 wifi 100");
    assert.equal(await say("今天天气怎么样"), false);
    assert.equal(await say("确认"), true);
});

test("bill photos are read by the model and merged; the printed month is used", async () => {
    const { say, replies, ai } = await setup({
        extracted: { items: [{ category: "electricity", name: "TNB", amount: 25.6 }, { category: "other", name: "Indah Water", amount: 8 }], year: 2026, month: 8 },
    });

    await say("水电费", { images: [photo] });
    assert.equal(ai.extractCalls, 1);
    assert.match(replies.at(-1), /2026 年 8 月/);
    assert.match(replies.at(-1), /电费 = 25\.60/);
    assert.match(replies.at(-1), /Indah Water = 8\.00/);

    // A photo sent later (no caption) is added to the open draft
    await say("", { images: [photo] });
    assert.equal(ai.extractCalls, 2);
});

test("a month typed by the user wins over the month read from the photo", async () => {
    const { say, replies } = await setup({ extracted: { items: [{ category: "water", name: "Air Selangor", amount: 6.5 }], year: 2026, month: 8 } });
    await say("水电费 9月", { images: [photo] });
    assert.match(replies.at(-1), /2026 年 9 月/);
});

test("unreadable photos give a clear message instead of a bill", async () => {
    const { say, replies } = await setup({ extracted: new Error("model down") });
    await say("水电费", { images: [photo] });
    assert.match(replies.at(-1), /图片识别失败/);
    assert.match(replies.at(-1), /用法/);
});

test("no recipient configured: preview works, sending is refused", async () => {
    const { say, replies, sent } = await setup({ recipient: null });
    await say("水电费 wifi 100");
    assert.match(replies.at(-1), /BILL_RECIPIENT/);
    await say("确认");
    assert.equal(sent.length, 0);
});

test("drafts expire after 6 hours", async () => {
    const { say, advance } = await setup();
    await say("水电费 wifi 100");
    advance(6 * 60 * 60 * 1000 + 1);
    assert.equal(await say("确认"), false);
});

test("other platforms cannot use the skill", async () => {
    const { skill } = await setup();
    const handled = await skill.handle({ platform: "discord", text: "水电费 wifi 100", reply: async () => {} }, { key: "discord:c" });
    assert.equal(handled, false);
});

test("discord bill skill: fallbackToCurrentChannel posts to current channel and saves without touching WhatsApp", async () => {
    const { Bill } = await createTestDb();
    const discordSent = [];
    const whatsappSent = [];
    const adapters = new Map([
        ["discord", { send: async (to, text) => { discordSent.push({ to, text }); } }],
        ["whatsapp", { send: async (to, text) => { whatsappSent.push({ to, text }); } }],
    ]);
    const ai = { async extractJson() { return { items: [] }; } };
    const now = () => new Date(2026, 8, 20);

    const whatsappSkill = createBillSkill({
        ai, Bill, adapters, recipient: "60111111111", people: 2, platforms: ["whatsapp"], now, logger: silentLogger,
    });
    const discordSkill = createBillSkill({
        ai, Bill, adapters, recipient: undefined, fallbackToCurrentChannel: true, people: 2, platforms: ["discord"], now, logger: silentLogger,
    });

    const replies = [];
    const sayDiscord = (text, extra = {}) => discordSkill.handle({
        platform: "discord", conversationId: "chan-1", userId: "u-1", text,
        reply: async (r) => { replies.push(r); }, ...extra,
    }, { key: "discord:chan-1" });

    assert.equal(await whatsappSkill.handle({ platform: "discord", conversationId: "chan-1", userId: "u-1", text: "水电费 wifi 100", reply: async () => {} }, { key: "discord:chan-1" }), false);
    assert.equal(await sayDiscord("水电费 9月 wifi 100 水 6.50"), true);
    assert.match(replies[0], /输出最终账单并保存/);
    assert.equal(discordSent.length, 0);

    assert.equal(await sayDiscord("确认"), true);
    assert.equal(whatsappSent.length, 0, "Discord confirmation must never send via WhatsApp");
    assert.deepEqual(discordSent, [{
        to: "chan-1",
        text: "水电费\n2026 年 9 月\nWi-Fi = 100.00 / 2 = 50.00\n水费 = 6.50 / 2 = 3.25\n总计 RM53.25",
    }]);
    assert.match(replies.at(-1), /账单已确认并保存/);

    const saved = await Bill.findOne();
    assert.equal(saved.platform, "discord");
    assert.equal(saved.recipient, "chan-1");
    assert.equal(saved.totalCents, 5325);
});

test("discord bill skill: explicit channel recipient and allowedUsers restriction", async () => {
    const { Bill } = await createTestDb();
    const sent = [];
    const adapters = new Map([["discord", { send: async (to, text) => { sent.push({ to, text }); } }]]);
    const ai = { async extractJson() { return { items: [] }; } };
    const skill = createBillSkill({
        ai, Bill, adapters, recipient: "bill-chan", fallbackToCurrentChannel: true, allowedUsers: ["owner-1"],
        people: 2, platforms: ["discord"], now: () => new Date(2026, 8, 20), logger: silentLogger,
    });

    const replies = [];
    const sayAs = (userId, text) => skill.handle({
        platform: "discord", conversationId: "chan-1", userId, text,
        reply: async (r) => { replies.push(r); },
    }, { key: "discord:chan-1" });

    assert.equal(await sayAs("stranger", "水电费 wifi 100"), false);
    assert.equal(await sayAs("owner-1", "水电费 wifi 100"), true);
    assert.equal(await sayAs("stranger", "取消"), false, "unauthorized user cannot cancel owner's draft");
    assert.equal(await sayAs("stranger", "确认"), false, "unauthorized user cannot confirm owner's draft");
    assert.equal(sent.length, 0);

    assert.equal(await sayAs("owner-1", "确认"), true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "bill-chan");
});

test("DiscordAdapter.normalize accepts images and PDF bill attachments", async () => {
    process.env.GEMINI_API_KEY ||= "test-key";
    const { DiscordAdapter } = await import("../src/adapters/discord/index.js");
    const adapter = new DiscordAdapter({
        config: { BLACKLISTED_CHANNEL_IDS: [], IS_MENTION_ONLY: true, IMAGE_DOWNLOAD_TIMEOUT: 1000, IMAGE_DOWNLOAD_RETRIES: 1 },
        services: {},
    });
    const botUser = { id: "bot-99" };
    adapter.client.destroy();
    adapter.client = { user: botUser };

    const msg = {
        author: { bot: false, id: "u-1", username: "Han" },
        member: { displayName: "Han" },
        system: false,
        channel: { id: "c-1", sendTyping: async () => {} },
        mentions: { has: (u) => u === botUser },
        content: "<@bot-99> 水电费",
        inGuild: () => true,
        attachments: new Map([
            ["1", { contentType: "image/jpeg", url: "https://example.com/a.jpg" }],
            ["2", { contentType: "application/pdf; charset=utf-8", url: "https://example.com/b.pdf" }],
            ["3", { contentType: "application/zip", url: "https://example.com/c.zip" }],
        ]),
    };

    const incoming = adapter.normalize(msg);
    assert.equal(incoming.platform, "discord");
    assert.equal(incoming.text, "水电费");
    assert.deepEqual(incoming.images.map((i) => i.mimeType), ["image/jpeg", "application/pdf"]);
});

test("bill skill: ambient unmentioned casual remark is ignored, while partial attachment failure still processes the rest", async () => {
    let typingCalls = 0;
    const { say, replies } = await setup({
        extracted: { items: [{ category: "electricity", name: "TNB", amount: 25.6 }], year: 2026, month: 9 },
    });

    // Casual remark without @mention, items, or images falls through to chat
    assert.equal(await say("水电费这个月好贵啊", { direct: false }), false);
    assert.equal(replies.length, 0);

    // Partial attachment download failure still extracts the valid photo and calls typing()
    const broken = { mimeType: "image/jpeg", load: async () => { throw new Error("timeout"); } };
    assert.equal(await say("水电费", {
        direct: false,
        images: [broken, photo],
        typing: async () => { typingCalls++; },
    }), true);
    assert.equal(typingCalls, 1);
    assert.match(replies.at(-1), /1 份附件下载失败/);
    assert.match(replies.at(-1), /电费 = 25\.60/);
});

test("DiscordAdapter: DM without mention, ambient mode, and multi-photo burst merging", async () => {
    process.env.GEMINI_API_KEY ||= "test-key";
    const { DiscordAdapter, mergeDiscordBatch } = await import("../src/adapters/discord/index.js");
    const adapter = new DiscordAdapter({
        config: {
            BLACKLISTED_CHANNEL_IDS: [],
            IS_MENTION_ONLY: true,
            DISCORD_DEBOUNCE_MS: 20,
            IMAGE_DOWNLOAD_TIMEOUT: 1000,
            IMAGE_DOWNLOAD_RETRIES: 1,
        },
        services: {
            personalityService: {
                isAmbientEnabledSync: (key) => key === "discord:allowed-chan",
            },
        },
    });
    const botUser = { id: "bot-99" };
    adapter.client.destroy();
    adapter.client = { user: botUser };

    const makeMsg = ({ channelId = "allowed-chan", inGuild = true, content = "", mentionsBot = false, mentionUsers = [], attachments = [] } = {}) => ({
        author: { bot: false, id: "u-1", username: "Han" },
        member: inGuild ? { displayName: "Han" } : null,
        system: false,
        channel: { id: channelId, sendTyping: async () => {} },
        mentions: { has: (u) => mentionsBot && u === botUser, users: new Map(mentionUsers.map((u) => [u.id, u])) },
        content,
        inGuild: () => inGuild,
        attachments: new Map(attachments.map((a, i) => [String(i), a])),
    });

    // DM works without @mention and is direct
    const dm = adapter.normalize(makeMsg({ channelId: "dm-1", inGuild: false, content: "你好" }));
    assert.equal(dm.direct, true);
    assert.equal(dm.isGroup, false);

    // Unlisted guild channel still requires @mention
    assert.equal(adapter.normalize(makeMsg({ channelId: "other-chan", content: "随便聊聊" })), null);

    // Ambient channel allows unmentioned messages and detects @other-user
    const ambient = adapter.normalize(makeMsg({ content: "今天吃什么" }));
    assert.equal(ambient.direct, false);
    assert.equal(ambient.addressedToOthers, false);
    const toOther = adapter.normalize(makeMsg({ content: "<@u-2> 晚点走", mentionUsers: [{ id: "u-2", bot: false }] }));
    assert.equal(toOther.addressedToOthers, true);

    // Debounce merges rapid text + multiple photos into one message
    const delivered = [];
    const m1 = adapter.normalize(makeMsg({
        content: "<@bot-99> 水电费",
        mentionsBot: true,
        attachments: [{ contentType: "image/jpg", url: "https://example.com/1.jpg" }],
    }));
    const m2 = adapter.normalize(makeMsg({
        content: "",
        attachments: [{ contentType: "application/pdf", url: "https://example.com/2.pdf" }],
    }));
    adapter.dispatch(m1, (msg) => delivered.push(msg));
    adapter.dispatch(m2, (msg) => delivered.push(msg));
    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].direct, true);
    assert.equal(delivered[0].text, "水电费");
    assert.deepEqual(delivered[0].images.map((i) => i.mimeType), ["image/jpeg", "application/pdf"]);

    // Multi-speaker merge preserves speaker names
    const multi = mergeDiscordBatch([
        { platform: "discord", conversationId: "c", userId: "u1", userName: "Ann", isGroup: true, direct: false, text: "吃火锅吗", images: [] },
        { platform: "discord", conversationId: "c", userId: "u2", userName: "Bob", isGroup: true, direct: false, text: "走啊", images: [] },
    ]);
    assert.equal(multi.prefixedText, true);
    assert.equal(multi.text, "Ann: 吃火锅吗\nBob: 走啊");
});
