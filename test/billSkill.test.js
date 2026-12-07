import test from "node:test";
import assert from "node:assert/strict";
import { createBillSkill } from "../src/skills/bills/index.js";

function setup({
    people = 2,
    defaultItemsText = "",
    allowImplicit = false,
    platforms = ["whatsapp"],
    allowedUsers = [],
    now = new Date(2026, 8, 20),
} = {}) {
    const skill = createBillSkill({
        people,
        defaultItemsText,
        allowImplicit,
        platforms,
        allowedUsers,
        now: () => now,
    });

    const replies = [];
    const say = (text, extra = {}) => skill.handle({
        platform: platforms[0],
        conversationId: "me",
        userId: "me",
        text,
        reply: async (r, opts) => { replies.push({ text: r, raw: Boolean(opts?.raw) }); },
        ...extra,
    });

    return { skill, say, replies };
}

test("stateless bill skill immediately returns a clean copy-paste template with zero DB or confirmation step", async () => {
    const { say, replies } = setup();

    assert.equal(await say("水电费 9月 wifi 100 水 6.50 电 25.6"), true);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].raw, true);
    assert.equal(replies[0].text, [
        "水电费",
        "2026 年 9 月",
        "Wi-Fi = 100.00 / 2 = 50.00",
        "水费 = 6.50 / 2 = 3.25",
        "电费 = 25.60 / 2 = 12.80",
        "总计 RM66.05",
    ].join("\n"));

    // Stateless: a subsequent message is NOT trapped in any draft state
    assert.equal(await say("确认"), false);
    assert.equal(await say("今天天气怎么样"), false);
});

test("merges configured default fixed items and supports positional shorthand + implicit WhatsApp utility items", async () => {
    const { say, replies } = setup({ defaultItemsText: "Wi-Fi 100", allowImplicit: true });

    // Positional 2 numbers: water + electricity + default Wi-Fi
    assert.equal(await say("水电费 6.5 25.6"), true);
    assert.match(replies.at(-1).text, /Wi-Fi = 100\.00 \/ 2 = 50\.00/);
    assert.match(replies.at(-1).text, /水费 = 6\.50 \/ 2 = 3\.25/);
    assert.match(replies.at(-1).text, /电费 = 25\.60 \/ 2 = 12\.80/);
    assert.match(replies.at(-1).text, /总计 RM66\.05/);

    // Implicit utility items without typing "水电费"
    assert.equal(await say("水 8 电 30"), true);
    assert.match(replies.at(-1).text, /总计 RM69\.00/);

    // Ordinary expense notes do not falsely trigger
    assert.equal(await say("午饭 18"), false);
});

test("bare keyword shows concise usage hint; leftover text gets a separate note after raw template", async () => {
    const { say, replies } = setup({ defaultItemsText: "Wi-Fi 100" });

    assert.equal(await say("水电费"), true);
    assert.equal(replies.at(-1).raw, false);
    assert.match(replies.at(-1).text, /水电费模版用法/);
    assert.match(replies.at(-1).text, /Wi-Fi RM100\.00/);

    assert.equal(await say("水电费 水 10 谢谢"), true);
    assert.equal(replies.at(-2).raw, true);
    assert.match(replies.at(-2).text, /水费 = 10\.00/);
    assert.equal(replies.at(-1).raw, false);
    assert.match(replies.at(-1).text, /谢谢/);
});

test("respects platforms, allowedUsers, and ignores unmentioned ambient remarks without amounts", async () => {
    const { skill } = setup({ platforms: ["discord"], allowedUsers: ["owner-1"] });

    assert.equal(await skill.handle({ platform: "whatsapp", userId: "owner-1", text: "水电费 6 20", reply: async () => {} }), false);
    assert.equal(await skill.handle({ platform: "discord", userId: "stranger", text: "水电费 6 20", reply: async () => {} }), false);

    // Casual group chat remark without numbers falls through to normal chat
    assert.equal(await skill.handle({
        platform: "discord",
        userId: "owner-1",
        direct: false,
        text: "水电费这个月好贵啊",
        reply: async () => {},
    }), false);
});

test("DiscordAdapter.normalize accepts images and PDF attachments", async () => {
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
        content: "<@bot-99> 看看附件",
        inGuild: () => true,
        attachments: new Map([
            ["1", { contentType: "image/jpeg", url: "https://example.com/a.jpg" }],
            ["2", { contentType: "application/pdf; charset=utf-8", url: "https://example.com/b.pdf" }],
            ["3", { contentType: "application/zip", url: "https://example.com/c.zip" }],
        ]),
    };

    const incoming = adapter.normalize(msg);
    assert.equal(incoming.platform, "discord");
    assert.equal(incoming.text, "看看附件");
    assert.deepEqual(incoming.images.map((i) => i.mimeType), ["image/jpeg", "application/pdf"]);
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
        content: "<@bot-99> 帮我看图",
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
    assert.equal(delivered[0].text, "帮我看图");
    assert.deepEqual(delivered[0].images.map((i) => i.mimeType), ["image/jpeg", "application/pdf"]);

    // Multi-speaker merge preserves speaker names
    const multi = mergeDiscordBatch([
        { platform: "discord", conversationId: "c", userId: "u1", userName: "Ann", isGroup: true, direct: false, text: "吃火锅吗", images: [] },
        { platform: "discord", conversationId: "c", userId: "u2", userName: "Bob", isGroup: true, direct: false, text: "走啊", images: [] },
    ]);
    assert.equal(multi.prefixedText, true);
    assert.equal(multi.text, "Ann: 吃火锅吗\nBob: 走啊");
});
