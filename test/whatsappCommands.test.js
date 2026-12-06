import test from "node:test";
import assert from "node:assert/strict";
import { createWhatsAppCommandSkill, parseWhatsAppRemind } from "../src/skills/whatsappCommands/index.js";
import { ReminderService } from "../src/services/reminder.js";
import { createConversationStore } from "../src/core/conversationStore.js";
import { helpCommand } from "../src/adapters/discord/commands/help.js";
import { assess } from "../src/services/status.js";
import { healthy, NOW } from "./fixtures/status.js";
import { createTestDb, silentLogger } from "./helpers.js";

test("parseWhatsAppRemind parses one-off, daily, weekly, and monthly syntax while ignoring normal chat", () => {
    assert.equal(parseWhatsAppRemind("今天天气真好"), null);
    assert.equal(parseWhatsAppRemind("提醒我一下周末要买菜"), null);

    assert.deepEqual(parseWhatsAppRemind("提醒").error, true);
    assert.deepEqual(parseWhatsAppRemind("/remind bad").error, true);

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

test("WhatsApp command skill handles help, status, reset, reminders, and bills without calling AI", async () => {
    const db = await createTestDb();
    const store = createConversationStore(db.Message);
    const reminderService = new ReminderService({ Reminder: db.Reminder, adapters: new Map(), logger: silentLogger });
    const status = healthy();
    const getStatus = async () => ({ ...status, health: assess(status, NOW) });

    const clock = new Date(2026, 11, 6, 10, 0, 0);
    const skill = createWhatsAppCommandSkill({
        reminderService,
        conversationStore: store,
        getStatus,
        Bill: db.Bill,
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

    // Non-WhatsApp or normal chat passes through
    assert.equal(await skill.handle({ platform: "discord", text: "帮助", reply: async () => {} }, { key: "discord:c1" }), false);
    assert.equal(await say("你好呀"), false);

    // Help triggers (?, 帮助, /help)
    assert.equal(await say("?"), true);
    assert.match(replies.at(-1), /WhatsApp 小助手使用指南/);
    assert.equal(await say("帮助"), true);
    assert.match(replies.at(-1), /水电费分摊/);

    // Status
    assert.equal(await say("状态"), true);
    assert.match(replies.at(-1), /机器人状态：一切正常/);

    // Reset memory
    await store.append("whatsapp:me@s.whatsapp.net", "hi", "hello");
    assert.equal(await say("清空记忆"), true);
    assert.match(replies.at(-1), /已清空当前聊天的 2 条对话记忆/);

    // Reminders: create, list, clear
    assert.equal(await say("提醒 每月5号 20:00 算水电费"), true);
    assert.match(replies.at(-1), /每月 5 号重复/);
    assert.equal(await say("提醒列表"), true);
    assert.match(replies.at(-1), /算水电费/);
    assert.equal(await say("清空提醒"), true);
    assert.match(replies.at(-1), /已清空 1 个提醒/);

    // Recent bills
    assert.equal(await say("最近账单"), true);
    assert.match(replies.at(-1), /还没有已确认保存/);
    await db.Bill.create({
        platform: "whatsapp",
        year: 2026,
        month: 11,
        items: [{ name: "电费", cents: 3000 }],
        people: 2,
        totalCents: 1500,
        recipient: "60111111111",
        text: "水电费\n2026 年 11 月\n电费 = 30.00 / 2 = 15.00\n总计 RM15.00",
    });
    assert.equal(await say("/bills"), true);
    assert.match(replies.at(-1), /RM15\.00/);
});

test("Discord /help embed renders updated Chinese feature categories", async () => {
    const replies = [];
    await helpCommand.execute({ reply: async (p) => { replies.push(p); } });
    const json = replies[0].embeds[0].toJSON();
    assert.match(json.title, /功能指南/);
    assert.equal(json.fields.length, 4);
    assert.match(json.fields[1].value, /水电费/);
});
