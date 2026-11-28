import test from "node:test";
import assert from "node:assert/strict";
import { createRouter } from "../src/core/router.js";
import { createConversationStore } from "../src/core/conversationStore.js";
import { createTestDb, silentLogger } from "./helpers.js";

async function setup({ generate, limit, getSettings } = {}) {
    const { Message } = await createTestDb();
    const calls = [];
    const ai = {
        async generate(input) {
            calls.push(input);
            return generate ? generate(input) : `echo: ${input.text}`;
        },
    };
    const store = createConversationStore(Message, { limit });
    const router = createRouter({ ai, store, getSystemPrompt: async () => "SYSTEM", getSettings, logger: silentLogger });
    return { router, calls, store, Message };
}

function incoming(overrides = {}) {
    const replies = [];
    return {
        replies,
        platform: "discord",
        conversationId: "c1",
        userId: "u1",
        userName: "Ann",
        text: "hi",
        reply: async (text) => { replies.push(text); },
        ...overrides,
    };
}

test("replies and passes the system prompt", async () => {
    const { router, calls } = await setup();
    const message = incoming();
    await router.handle(message);

    assert.deepEqual(message.replies, ["echo: hi"]);
    assert.equal(calls[0].system, "SYSTEM");
    assert.deepEqual(calls[0].history, []);
});

test("history is kept per conversation and per platform", async () => {
    const { router, calls } = await setup();
    await router.handle(incoming({ text: "first" }));
    await router.handle(incoming({ text: "second" }));
    await router.handle(incoming({ conversationId: "c2", text: "other channel" }));
    await router.handle(incoming({ platform: "whatsapp", text: "other platform" }));

    assert.deepEqual(calls[1].history, [
        { role: "user", text: "first" },
        { role: "model", text: "echo: first" },
    ]);
    assert.deepEqual(calls[2].history, []);
    assert.deepEqual(calls[3].history, []);
});

test("concurrent messages in one conversation are processed in order", async () => {
    const { router, calls } = await setup({
        generate: async ({ text }) => {
            if (text === "slow") await new Promise((r) => setTimeout(r, 30));
            return `re: ${text}`;
        },
    });
    await Promise.all([
        router.handle(incoming({ text: "slow" })),
        router.handle(incoming({ text: "fast" })),
    ]);

    assert.deepEqual(calls[1].history, [
        { role: "user", text: "slow" },
        { role: "model", text: "re: slow" },
    ]);
});

test("history is capped and always starts with a user turn", async () => {
    const { router, calls } = await setup({ limit: 3 });
    for (const text of ["a", "b", "c"]) await router.handle(incoming({ text }));

    assert.deepEqual(calls[2].history, [
        { role: "user", text: "b" },
        { role: "model", text: "echo: b" },
    ]);
});

test("historyLimit from settings overrides the store limit, read on every message", async () => {
    let historyLimit = 0;
    const { router, calls } = await setup({ limit: 20, getSettings: async () => ({ historyLimit }) });
    for (const text of ["a", "b"]) await router.handle(incoming({ text }));
    assert.deepEqual(calls[1].history, []);

    historyLimit = 2;
    await router.handle(incoming({ text: "c" }));
    assert.deepEqual(calls[2].history, [
        { role: "user", text: "b" },
        { role: "model", text: "echo: b" },
    ]);
});

test("missing settings fall back to the store limit", async () => {
    const { router, calls } = await setup({ getSettings: async () => null });
    await router.handle(incoming({ text: "a" }));
    await router.handle(incoming({ text: "b" }));
    assert.equal(calls[1].history.length, 2);
});

test("group messages are prefixed with the speaker's name", async () => {
    const { router, calls } = await setup();
    await router.handle(incoming({ isGroup: true }));
    assert.equal(calls[0].text, "Ann: hi");
});

test("images are downloaded and passed to the model, history keeps a marker", async () => {
    const { router, calls, Message } = await setup({ generate: () => "a cat" });
    const data = Buffer.from("png-bytes");
    await router.handle(incoming({ text: "what is this", images: [{ mimeType: "image/png", load: async () => data }] }));

    assert.deepEqual(calls[0].images, [{ mimeType: "image/png", data }]);
    const saved = await Message.findOne({ where: { role: "user" } });
    assert.equal(saved.text, "what is this [图片]");
});

test("an image-only message whose download fails gets a clear reply and no model call", async () => {
    const { router, calls } = await setup();
    const message = incoming({ text: "", images: [{ mimeType: "image/png", load: async () => { throw new Error("404"); } }] });
    await router.handle(message);

    assert.equal(calls.length, 0);
    assert.equal(message.replies.length, 1);
});

test("a model failure sends a fallback reply and stores nothing", async () => {
    const { router, Message } = await setup({ generate: () => { throw new Error("quota"); } });
    const message = incoming();
    await router.handle(message);

    assert.equal(message.replies.length, 1);
    assert.equal(await Message.count(), 0);
});

test("a skill that handles a message skips AI chat; otherwise chat runs", async () => {
    const { Message } = await (await import("./helpers.js")).createTestDb();
    const calls = [];
    const ai = { async generate(input) { calls.push(input); return "chat"; } };
    const skill = { name: "s", handle: async (message, { key }) => { calls.push(key); return message.text === "skill"; } };
    const router = createRouter({
        ai, store: createConversationStore(Message), getSystemPrompt: async () => "", skills: [skill], logger: silentLogger,
    });

    const a = incoming({ text: "skill" });
    await router.handle(a);
    assert.deepEqual(calls, ["discord:c1"]);
    assert.deepEqual(a.replies, []);

    const b = incoming({ text: "hello" });
    await router.handle(b);
    assert.deepEqual(b.replies, ["chat"]);
});

test("ambient mode: [SKIP] stays silent and buffers context for the next reply", async () => {
    const { Message } = await (await import("./helpers.js")).createTestDb();
    const calls = [];
    const ai = {
        async generate(input) {
            calls.push(input);
            return calls.length === 1 ? "[SKIP]" : "接话啦";
        },
    };
    const router = createRouter({
        ai,
        store: createConversationStore(Message),
        getSystemPrompt: async () => "SYSTEM",
        logger: silentLogger,
    });

    const skipped = incoming({ isGroup: true, direct: false, userName: "Bob", text: "我去拿快递" });
    await router.handle(skipped);
    assert.deepEqual(skipped.replies, []);
    assert.equal(router.stats().handled, 0, "skipped ambient messages do not count as handled");
    assert.match(calls[0].system, /\[SKIP\]/);

    const next = incoming({ isGroup: true, direct: true, userName: "Ann", text: "他干嘛去了？" });
    await router.handle(next);
    assert.deepEqual(next.replies, ["接话啦"]);
    assert.match(calls[1].text, /Bob: 我去拿快递/);
    assert.match(calls[1].text, /Ann: 他干嘛去了？/);
    assert.equal(calls[1].system, "SYSTEM", "direct replies do not inject ambient skip instructions");
});

test("ambient mode: messages addressing other users are buffered without downloading images or calling AI", async () => {
    const { Message } = await (await import("./helpers.js")).createTestDb();
    let aiCalls = 0;
    let downloads = 0;
    const router = createRouter({
        ai: { async generate() { aiCalls++; return "hi"; } },
        store: createConversationStore(Message),
        getSystemPrompt: async () => "SYSTEM",
        logger: silentLogger,
    });

    const msg = incoming({
        isGroup: true,
        direct: false,
        addressedToOthers: true,
        userName: "Ann",
        text: "@Bob 晚饭吃啥",
        images: [{ mimeType: "image/jpeg", load: async () => { downloads++; return Buffer.from("x"); } }],
    });
    await router.handle(msg);
    assert.equal(aiCalls, 0);
    assert.equal(downloads, 0, "passive buffering must not download images");
    assert.deepEqual(msg.replies, []);
});

test("ambient mode: cooldown limits unsolicited replies, while direct replies open an active window", async () => {
    const { Message } = await (await import("./helpers.js")).createTestDb();
    let clock = 10_000;
    const calls = [];
    const router = createRouter({
        ai: { async generate(input) { calls.push(input); return `re:${calls.length}`; } },
        store: createConversationStore(Message),
        getSystemPrompt: async () => "SYSTEM",
        ambient: { activeWindowMs: 120_000, cooldownMs: 90_000 },
        now: () => clock,
        logger: silentLogger,
    });

    // Unsolicited ambient reply starts cooldown
    const first = incoming({ isGroup: true, direct: false, text: "今天好热" });
    await router.handle(first);
    assert.deepEqual(first.replies, ["re:1"]);

    // 30s later: still in cooldown, buffered without calling AI
    clock += 30_000;
    const duringCooldown = incoming({ isGroup: true, direct: false, text: "确实很热" });
    await router.handle(duringCooldown);
    assert.deepEqual(duringCooldown.replies, []);
    assert.equal(calls.length, 1);

    // Direct mention bypasses cooldown and opens the active conversation window
    clock += 10_000;
    const direct = incoming({ isGroup: true, direct: true, text: "你觉得呢" });
    await router.handle(direct);
    assert.deepEqual(direct.replies, ["re:2"]);
    assert.match(calls[1].text, /确实很热/);

    // 30s after direct reply: inside active window, unmentioned follow-up is allowed immediately
    clock += 30_000;
    const followUp = incoming({ isGroup: true, direct: false, text: "那喝冰美式吧" });
    await router.handle(followUp);
    assert.deepEqual(followUp.replies, ["re:3"]);
});

test("ambient mode: model errors stay silent in group chat instead of blurting fallback replies", async () => {
    const { Message } = await (await import("./helpers.js")).createTestDb();
    const router = createRouter({
        ai: { async generate() { throw new Error("503"); } },
        store: createConversationStore(Message),
        getSystemPrompt: async () => "SYSTEM",
        logger: silentLogger,
    });

    const msg = incoming({ isGroup: true, direct: false, text: "哈哈" });
    await router.handle(msg);
    assert.deepEqual(msg.replies, []);
    assert.equal(router.stats().failed, 1);
});
