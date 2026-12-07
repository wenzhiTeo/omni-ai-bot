import { Op } from "sequelize";

/** One-off reminders that could not be delivered are dropped once they are this overdue. */
const GIVE_UP_AFTER_MS = 60 * 60 * 1000;

const WEEKDAY_NAMES = ["日", "一", "二", "三", "四", "五", "六"];
const WEEKDAY_MAP = new Map([
    ["日", 0], ["天", 0], ["sun", 0], ["sunday", 0],
    ["一", 1], ["mon", 1], ["monday", 1],
    ["二", 2], ["tue", 2], ["tuesday", 2],
    ["三", 3], ["wed", 3], ["wednesday", 3],
    ["四", 4], ["thu", 4], ["thursday", 4],
    ["五", 5], ["fri", 5], ["friday", 5],
    ["六", 6], ["sat", 6], ["saturday", 6],
]);

/** Parse "周三" / "星期天" / "wed" -> 0..6 (JS Date.getDay()), or null. */
export function parseWeekday(input) {
    const cleaned = String(input ?? "").trim().toLowerCase().replace(/^(?:每周|星期|周|礼拜)/, "");
    return WEEKDAY_MAP.has(cleaned) ? WEEKDAY_MAP.get(cleaned) : null;
}

/** Parse "930" / "1430" (HHMM) into { hours, minutes }, or null if invalid. */
export function parseClockTime(input) {
    if (!/^\d{3,4}$/.test(input ?? "")) return null;
    const hours = parseInt(input.slice(0, -2), 10);
    const minutes = parseInt(input.slice(-2), 10);
    if (hours > 23 || minutes > 59) return null;
    return { hours, minutes };
}

/** The next time the clock shows hours:minutes (today, or tomorrow if already past). */
export function nextOccurrence({ hours, minutes }, now = new Date()) {
    const due = new Date(now);
    due.setHours(hours, minutes, 0, 0);
    if (due <= now) due.setDate(due.getDate() + 1);
    return due;
}

/** Next occurrence of `weekday` (0=Sun..6=Sat) at hours:minutes strictly after `now`. */
export function nextWeeklyOccurrence({ hours, minutes, weekday }, now = new Date()) {
    const target = ((weekday % 7) + 7) % 7;
    const candidate = new Date(now);
    candidate.setHours(hours, minutes, 0, 0);
    let diff = (target - candidate.getDay() + 7) % 7;
    if (diff === 0 && candidate <= now) diff = 7;
    candidate.setDate(candidate.getDate() + diff);
    return candidate;
}

const daysInMonth = (year, monthIndex) => new Date(year, monthIndex + 1, 0).getDate();

/**
 * Next calendar date matching day-of-month `day` (1..31, clamped to month end) at hours:minutes strictly after `now`.
 */
export function nextMonthlyOccurrence({ hours, minutes, day }, now = new Date()) {
    const anchorDay = Math.max(1, Math.min(31, Math.floor(day)));
    let year = now.getFullYear();
    let month = now.getMonth();
    for (let step = 0; step < 3; step++) {
        const clamped = Math.min(anchorDay, daysInMonth(year, month));
        const candidate = new Date(year, month, clamped, hours, minutes, 0, 0);
        if (candidate > now) return candidate;
        month++;
        if (month > 11) {
            month = 0;
            year++;
        }
    }
    return nextOccurrence({ hours, minutes }, now);
}

/**
 * Advances a recurring reminder's `dueAt` to the next scheduled occurrence strictly after `now`.
 * Supports "daily", "weekly", "weekly:D" (0=Sun..6=Sat), "monthly", and "monthly:DD".
 */
export function nextRecurrence(dueAt, recurrence, now = new Date()) {
    if (!recurrence) return null;
    const base = new Date(dueAt);
    const hours = base.getHours();
    const minutes = base.getMinutes();

    if (recurrence === "daily") {
        const next = new Date(base);
        do {
            next.setDate(next.getDate() + 1);
        } while (next <= now);
        return next;
    }

    if (recurrence === "weekly") {
        const next = new Date(base);
        do {
            next.setDate(next.getDate() + 7);
        } while (next <= now);
        return next;
    }

    const weeklyMatch = /^weekly:([0-6])$/.exec(recurrence);
    if (weeklyMatch) {
        return nextWeeklyOccurrence({ hours, minutes, weekday: Number(weeklyMatch[1]) }, now);
    }

    const monthlyMatch = /^monthly(?::(\d{1,2}))?$/.exec(recurrence);
    if (monthlyMatch) {
        const anchorDay = monthlyMatch[1] ? Number(monthlyMatch[1]) : base.getDate();
        let year = base.getFullYear();
        let month = base.getMonth();
        let next = new Date(base);
        do {
            month++;
            if (month > 11) {
                month = 0;
                year++;
            }
            const clamped = Math.min(anchorDay, daysInMonth(year, month));
            next = new Date(year, month, clamped, hours, minutes, 0, 0);
        } while (next <= now);
        return next;
    }

    return null;
}

/** Human-readable Chinese label for a reminder recurrence rule. */
export function formatRecurrence(recurrence) {
    if (!recurrence) return null;
    if (recurrence === "daily") return "每天";
    if (recurrence === "weekly") return "每周";
    const weeklyMatch = /^weekly:([0-6])$/.exec(recurrence);
    if (weeklyMatch) return `每周${WEEKDAY_NAMES[Number(weeklyMatch[1])]}`;
    const match = /^monthly(?::(\d{1,2}))?$/.exec(recurrence);
    if (match) return match[1] ? `每月 ${match[1]} 号` : "每月";
    return recurrence;
}

/**
 * Platform-independent reminders, stored in the database so they survive restarts.
 * Delivery goes through whichever adapter the reminder was created on.
 */
export class ReminderService {
    /**
     * @param {object} deps
     * @param {import("sequelize").ModelStatic<any>} deps.Reminder
     * @param {Map<string, {send: Function, mention?: Function}>} deps.adapters
     */
    constructor({ Reminder, adapters, logger = console }) {
        this.Reminder = Reminder;
        this.adapters = adapters;
        this.logger = logger;
    }

    create({ platform, conversationId, userId, text, dueAt, recurrence = null }) {
        return this.Reminder.create({ platform, conversationId, userId, text, dueAt, recurrence });
    }

    list(platform, userId) {
        return this.Reminder.findAll({ where: { platform, userId }, order: [["dueAt", "ASC"], ["id", "ASC"]] });
    }

    /** Remove the Nth (1-based) reminder from the user's ordered reminder list. */
    async removeByIndex(platform, userId, index) {
        const idx = Number(index);
        if (!Number.isInteger(idx) || idx < 1) return null;
        const list = await this.list(platform, userId);
        const target = list[idx - 1];
        if (!target) return null;
        await target.destroy();
        return target;
    }

    /** @returns {Promise<number>} how many were removed */
    clear(platform, userId) {
        return this.Reminder.destroy({ where: { platform, userId } });
    }

    /** Send every reminder that is due. Called once a minute by the scheduler. */
    async checkDue(now = new Date()) {
        const due = await this.Reminder.findAll({ where: { dueAt: { [Op.lte]: now } } });

        for (const reminder of due) {
            const adapter = this.adapters.get(reminder.platform);
            try {
                if (!adapter) throw new Error(`No adapter for platform "${reminder.platform}"`);
                const who = adapter.mention?.(reminder.userId) ?? "";
                const repeatLabel = formatRecurrence(reminder.recurrence);
                const suffix = repeatLabel ? `（${repeatLabel}重复）` : "";
                await adapter.send(reminder.conversationId, `${who} ⏰ 提醒：${reminder.text}${suffix}`.trim());
                if (reminder.recurrence) {
                    const nextDue = nextRecurrence(reminder.dueAt, reminder.recurrence, now);
                    if (nextDue) await reminder.update({ dueAt: nextDue });
                    else await reminder.destroy();
                } else {
                    await reminder.destroy();
                }
            } catch (error) {
                this.logger.error(`❌ Reminder ${reminder.id} failed:`, error.message);
                // Keep retrying until overdue by an hour; recurring reminders advance instead of being deleted.
                if (now - reminder.dueAt > GIVE_UP_AFTER_MS) {
                    if (reminder.recurrence) {
                        const nextDue = nextRecurrence(reminder.dueAt, reminder.recurrence, now);
                        if (nextDue) await reminder.update({ dueAt: nextDue });
                        else await reminder.destroy();
                    } else {
                        await reminder.destroy();
                    }
                }
            }
        }
    }
}
