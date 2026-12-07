import test from "node:test";
import assert from "node:assert/strict";
import { createWhatsAppCommandSkill, parseWhatsAppRemind } from "../src/skills/whatsappCommands/index.js";
import { ReminderService } from "../src/services/reminder.js";
import { createConversationStore } from "../src/core/conversationStore.js";
import { createRouter } from "../src/core/router.js";
import { helpCommand } from "../src/adapters/discord/commands/help.js";
import { assess } from "../src/services/status.js";
import { healthy, NOW } from "./fixtures/status.js";
import { createTestDb, silentLogger } from "./helpers.js";

test("parseWhatsAppRemind parses relative countdowns, natural tomorrow, weekdays, and monthly syntax", () => {
    assert.equal(parseWhatsAppRemind("今天天气真好"), null);
    assert.equal(parseWhatsAppRemind("提醒我一下周末要买菜"), null);

    assert.equal(parseWhatsAppRemind("提醒").error, true);
    assert.equal(parseWhatsAppRemind("/remind bad").error, true);

    assert.deepEqual(parseWhatsAppRemind("提醒 20分钟后 关火"), {
        repeatType: "relative",
        offsetMs: 20 * 60_000,
        message: "关火",
    });
    assert.deepEqual(parseWhatsAppRemind("提醒 半小时后 拿外卖"), {
        repeatType: "relative",
        offsetMs: 30 * 60_000,
        message: "拿外卖",
    });
    assert.deepEqual(parseWhatsAppRemind("提醒 明早9点 交周报"), {
        repeatType: "dayOffset",
        dayOffset: 1,
        time: { hours: 9, minutes: 0 },
        message: "交周报",
    });
    assert.deepEqual(parseWhatsAppRemind("提醒 14:30 拿快递"), {
        repeatType: "once",
        anchorDay: null,
        time: { hours: 14, minutes: 30 },
        message: "拿快递",
    });
    assert.deepEqual(parseWhatsAppRemind("提醒 每天 0900 吃维生素"), {
        repeatType: "daily",
        anchorDay: null,
        time: { hours: 9, minutes: 0 },
        message: "吃维生素",
    });
    assert.deepEqual(parseWhatsAppRemind("提醒 每周三 2000 倒垃圾"), {
        repeatType: "weekly",
        weekday: 3,
        anchorDay: null,
        time: { hours: 20, minutes: 0 },
        message: "倒垃圾",
    });
    assert.deepEqual(parseWhatsAppRemind("提醒 每月5号 20:00 算水电费"), {
        repeatType: "monthly",
        anchorDay: 5,
        time: { hours: 20, minutes: 0 },
        message: "算水电费",
    });
    assert.deepEqual(parseWhatsAppRemind("提醒 每月 15日 1000 交房租"), {
        repeatType: "monthly",
        anchorDay: 15,
        time: { hours: 10, minutes: 0 },
        message: "交房租",
    });
});

test("WhatsApp command skill handles help, status, reset, natural reminders, single delete, and silent mode", async () => {
    const db = await createTestDb();
    const store = createConversationStore(db.Message);
    const reminderService = new ReminderService({ Reminder: db.Reminder, adapters: new Map(), logger: silentLogger });
    const status = healthy();
    const getStatus = async () => ({ ...status, health: assess(status, NOW) });

    // 2026-12-06 is Sunday (day 0)
    const clock = new Date(2026, 11, 6, 10, 0, 0);
    const skill = createWhatsAppCommandSkill({
        reminderService,
        conversationStore: store,
        getStatus,
        silentUnmatched: true,
        now: () => clock,
    });

    const replies = [];
    const say = (text, extra = {}) => skill.handle({
        platform: "whatsapp",
        conversationId: "me@s.whatsapp.net",
        userId: "me@s.whatsapp.net",
        text,
        reply: async (r) => { replies.push(r); },
        ...extra,
    }, { key: "whatsapp:me@s.whatsapp.net" });

    // Non-WhatsApp passes through
    assert.equal(await skill.handle({ platform: "discord", text: "帮助", reply: async () => {} }, { key: "discord:c1" }), false);

    // Random personal notes, dotfiles, and stray photos stay completely silent ("silent")
    assert.equal(await say("随手记个快递取件码 8821"), "silent");
    assert.equal(await say(".env 备份配置"), "silent");
    assert.equal(await say("..."), "silent");
    assert.equal(await say("", { images: [{ mimeType: "image/jpeg", load: async () => Buffer.from("x") }] }), "silent");
    assert.equal(replies.length, 0);

    // Explicit AI wake prefix (". " / "ai " / "问 ") strips prefix and passes through (returns false)
    const wakeMsg = {
        platform: "whatsapp",
        conversationId: "me@s.whatsapp.net",
        userId: "me@s.whatsapp.net",
        text: ". 帮我翻译成英文",
        reply: async () => {},
    };
    assert.equal(await skill.handle(wakeMsg, { key: "whatsapp:me@s.whatsapp.net" }), false);
    assert.equal(wakeMsg.text, "帮我翻译成英文");

    // Verify router does NOT call AI or increment handled count on "silent" self-notes
    let aiCalls = 0;
    const router = createRouter({
        ai: { async generate() { aiCalls++; return "AI回复"; } },
        store,
        getSystemPrompt: async () => "SYS",
        skills: [skill],
        logger: silentLogger,
    });
    await router.handle({
        platform: "whatsapp",
        conversationId: "me@s.whatsapp.net",
        userId: "me@s.whatsapp.net",
        text: "密码备忘 123456",
        reply: async (r) => replies.push(r),
    });
    assert.equal(aiCalls, 0);
    assert.equal(router.stats().handled, 0);

    await router.handle({
        platform: "whatsapp",
        conversationId: "me@s.whatsapp.net",
        userId: "me@s.whatsapp.net",
        text: "ai 你好",
        reply: async (r) => replies.push(r),
    });
    assert.equal(aiCalls, 1);
    assert.equal(router.stats().handled, 1);

    // Help triggers (?, 帮助)
    assert.equal(await say("?"), true);
    assert.match(replies.at(-1), /WhatsApp 小工具指南/);
    assert.equal(await say("帮助"), true);
    assert.match(replies.at(-1), /水电费模版/);

    // Status & Reset
    assert.equal(await say("状态"), true);
    assert.match(replies.at(-1), /机器人状态：一切正常/);
    assert.equal(await say("清空记忆"), true);
    assert.match(replies.at(-1), /已清空当前聊天的 2 条对话记忆/);

    // Reminders: countdown, weekly weekday, list, single delete ("删提醒 1"), clear
    assert.equal(await say("提醒 20分钟后 关火"), true);
    assert.match(replies.at(-1), /10:20/);
    assert.equal(await say("提醒 每周三 20:00 倒垃圾"), true);
    assert.match(replies.at(-1), /每周三重复/);

    assert.equal(await say("提醒列表"), true);
    assert.match(replies.at(-1), /1\..*关火/);
    assert.match(replies.at(-1), /2\..*倒垃圾/);

    assert.equal(await say("删提醒 1"), true);
    assert.match(replies.at(-1), /已删除提醒 #1：关火/);
    assert.equal((await reminderService.list("whatsapp", "me@s.whatsapp.net")).length, 1);

    assert.equal(await say("清空提醒"), true);
    assert.match(replies.at(-1), /已清空 1 个提醒/);
});

test("Discord /help embed renders updated Chinese feature categories", async () => {
    const replies = [];
    await helpCommand.execute({ reply: async (p) => { replies.push(p); } });
    const json = replies[0].embeds[0].toJSON();
    assert.match(json.title, /功能指南/);
    assert.equal(json.fields.length, 4);
    assert.match(json.fields[0].value, /\/tldr/);
    assert.match(json.fields[0].value, /\/roast/);
    assert.match(json.fields[0].value, /\/memo/);
    assert.match(json.fields[1].value, /水电费/);
});
