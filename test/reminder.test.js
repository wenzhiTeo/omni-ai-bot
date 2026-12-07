import test from "node:test";
import assert from "node:assert/strict";
import {
    parseClockTime,
    parseWeekday,
    nextOccurrence,
    nextWeeklyOccurrence,
    nextMonthlyOccurrence,
    nextRecurrence,
    formatRecurrence,
    ReminderService,
} from "../src/services/reminder.js";
import { createTestDb, silentLogger } from "./helpers.js";

test("parseClockTime accepts HHMM and HMM", () => {
    assert.deepEqual(parseClockTime("1430"), { hours: 14, minutes: 30 });
    assert.deepEqual(parseClockTime("930"), { hours: 9, minutes: 30 });
    assert.deepEqual(parseClockTime("0000"), { hours: 0, minutes: 0 });
});

test("parseClockTime rejects bad input", () => {
    for (const bad of ["2460", "1260", "12", "12:30", "abcd", "", null]) {
        assert.equal(parseClockTime(bad), null, String(bad));
    }
});

test("nextOccurrence is today when the time is still ahead, tomorrow otherwise", () => {
    const now = new Date(2026, 0, 15, 12, 0, 0);
    assert.deepEqual(nextOccurrence({ hours: 14, minutes: 30 }, now), new Date(2026, 0, 15, 14, 30));
    assert.deepEqual(nextOccurrence({ hours: 9, minutes: 0 }, now), new Date(2026, 0, 16, 9, 0));
    assert.deepEqual(nextOccurrence({ hours: 12, minutes: 0 }, now), new Date(2026, 0, 16, 12, 0));
});

function fakeAdapter() {
    const sent = [];
    return {
        sent,
        mention: (userId) => `<@${userId}>`,
        send: async (conversationId, text) => { sent.push({ conversationId, text }); },
    };
}

test("checkDue delivers due reminders once and leaves future ones", async () => {
    const { Reminder } = await createTestDb();
    const discord = fakeAdapter();
    const service = new ReminderService({ Reminder, adapters: new Map([["discord", discord]]), logger: silentLogger });
    const now = new Date(2026, 0, 15, 12, 0);

    await service.create({ platform: "discord", conversationId: "c1", userId: "u1", text: "due", dueAt: new Date(now - 1000) });
    await service.create({ platform: "discord", conversationId: "c1", userId: "u1", text: "later", dueAt: new Date(+now + 60_000) });

    await service.checkDue(now);
    await service.checkDue(now);

    assert.deepEqual(discord.sent, [{ conversationId: "c1", text: "<@u1> ⏰ 提醒：due" }]);
    assert.deepEqual((await service.list("discord", "u1")).map((r) => r.text), ["later"]);
});

test("a reminder that fails to send is retried, then dropped after an hour", async () => {
    const { Reminder } = await createTestDb();
    const broken = { send: async () => { throw new Error("offline"); } };
    const service = new ReminderService({ Reminder, adapters: new Map([["discord", broken]]), logger: silentLogger });
    const dueAt = new Date(2026, 0, 15, 12, 0);
    await service.create({ platform: "discord", conversationId: "c1", userId: "u1", text: "x", dueAt });

    await service.checkDue(new Date(+dueAt + 60_000));
    assert.equal(await Reminder.count(), 1);

    await service.checkDue(new Date(+dueAt + 61 * 60_000));
    assert.equal(await Reminder.count(), 0);
});

test("list and clear only touch the given user on the given platform", async () => {
    const { Reminder } = await createTestDb();
    const service = new ReminderService({ Reminder, adapters: new Map(), logger: silentLogger });
    const dueAt = new Date(Date.now() + 3600_000);
    await service.create({ platform: "discord", conversationId: "c", userId: "u1", text: "a", dueAt });
    await service.create({ platform: "discord", conversationId: "c", userId: "u2", text: "b", dueAt });
    await service.create({ platform: "whatsapp", conversationId: "c", userId: "u1", text: "c", dueAt });

    assert.equal(await service.clear("discord", "u1"), 1);
    assert.equal(await Reminder.count(), 2);
});

test("recurring reminders reschedule cleanly (daily, weekly, monthly clamping without drift)", async () => {
    const jan31 = new Date(2026, 0, 31, 9, 0, 0);
    const feb = nextRecurrence(jan31, "monthly:31", jan31);
    assert.deepEqual(feb, new Date(2026, 1, 28, 9, 0, 0));
    const mar = nextRecurrence(feb, "monthly:31", feb);
    assert.deepEqual(mar, new Date(2026, 2, 31, 9, 0, 0), "monthly anchor day must not drift after February");
    assert.equal(formatRecurrence("monthly:31"), "每月 31 号");
    assert.deepEqual(nextMonthlyOccurrence({ hours: 10, minutes: 0, day: 15 }, new Date(2026, 0, 15, 11, 0)), new Date(2026, 1, 15, 10, 0));

    const { Reminder } = await createTestDb();
    const discord = fakeAdapter();
    const service = new ReminderService({ Reminder, adapters: new Map([["discord", discord]]), logger: silentLogger });
    const dueAt = new Date(2026, 0, 15, 10, 0, 0);
    await service.create({
        platform: "discord",
        conversationId: "c1",
        userId: "u1",
        text: "交水电费",
        dueAt,
        recurrence: "monthly:15",
    });

    await service.checkDue(new Date(2026, 0, 15, 10, 0, 5));
    assert.equal(discord.sent.length, 1);
    assert.match(discord.sent[0].text, /交水电费（每月 15 号重复）/);

    const remaining = await service.list("discord", "u1");
    assert.equal(remaining.length, 1);
    assert.deepEqual(remaining[0].dueAt, new Date(2026, 1, 15, 10, 0, 0));
});

test("weekly:weekday reminders compute exact calendar dates and removeByIndex deletes single entry", async () => {
    // 2026-12-07 is Monday (getDay() === 1)
    const monMorning = new Date(2026, 11, 7, 9, 0, 0);
    assert.equal(monMorning.getDay(), 1);
    assert.equal(parseWeekday("每周三"), 3);
    assert.equal(parseWeekday("周日"), 0);
    assert.equal(formatRecurrence("weekly:3"), "每周三");
    assert.equal(formatRecurrence("weekly:0"), "每周日");

    // Same Monday ahead of clock -> today; behind clock -> next Monday (+7 days)
    assert.deepEqual(nextWeeklyOccurrence({ hours: 10, minutes: 30, weekday: 1 }, monMorning), new Date(2026, 11, 7, 10, 30, 0));
    assert.deepEqual(nextWeeklyOccurrence({ hours: 8, minutes: 0, weekday: 1 }, monMorning), new Date(2026, 11, 14, 8, 0, 0));

    // Wednesday of the same week -> 2026-12-09; Sunday -> 2026-12-13
    const wed = nextWeeklyOccurrence({ hours: 20, minutes: 0, weekday: 3 }, monMorning);
    assert.deepEqual(wed, new Date(2026, 11, 9, 20, 0, 0));
    assert.deepEqual(nextWeeklyOccurrence({ hours: 20, minutes: 0, weekday: 0 }, monMorning), new Date(2026, 11, 13, 20, 0, 0));
    assert.deepEqual(nextRecurrence(wed, "weekly:3", wed), new Date(2026, 11, 16, 20, 0, 0));

    // removeByIndex removes exact 1-based item for that user only
    const { Reminder } = await createTestDb();
    const service = new ReminderService({ Reminder, adapters: new Map(), logger: silentLogger });
    await service.create({ platform: "whatsapp", conversationId: "me", userId: "me", text: "first", dueAt: new Date(2026, 11, 7, 11, 0) });
    await service.create({ platform: "whatsapp", conversationId: "me", userId: "me", text: "second", dueAt: new Date(2026, 11, 7, 12, 0) });

    assert.equal(await service.removeByIndex("whatsapp", "me", 99), null);
    const removed = await service.removeByIndex("whatsapp", "me", 1);
    assert.equal(removed.text, "first");
    assert.deepEqual((await service.list("whatsapp", "me")).map((r) => r.text), ["second"]);
});
