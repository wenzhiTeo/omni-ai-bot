import {
    formatRecurrence,
    nextMonthlyOccurrence,
    nextOccurrence,
    nextWeeklyOccurrence,
    parseClockTime,
    parseWeekday,
} from "../../services/reminder.js";
import { ago, bytes, duration, num, platformName } from "../../utils/format.js";

export const WHATSAPP_HELP_TEXT = [
    "📖 *WhatsApp 小工具指南*",
    "（平时随手发备忘、链接、图片默认静默不打扰、不耗额度）",
    "",
    "💸 *1. 水电费模版（直接返回纯净文本，长按即可复制）*",
    "• 极简（水+电）：水电费 6.5 25.6",
    "• 指定项目：水电费 9月 wifi 100 水 6.50 电 25.6",
    "• 临时改人数：水电费 3人 水 9 电 30",
    "",
    "⏰ *2. 随手提醒（零额度本地定时）*",
    "• 倒计时：提醒 20分钟后 关火 ｜ 提醒 半小时后 拿外卖",
    "• 定点/周期：提醒 1430 开会 ｜ 提醒 每周三 2000 倒垃圾 ｜ 提醒 每月5号 2000 算水电费",
    "• 管理：发 *提醒列表* 查看 ｜ *删提醒 1* 单删 ｜ *清空提醒* 全清",
    "",
    "🤖 *3. 按需问 AI 与状态*",
    "• 唤醒 AI：以 *.* 或 *ai * 开头（如：`. 帮我翻译这段话`）",
    "• *状态*（/status）：查看连接与服务器状态 ｜ *重置*（/reset）：清空 AI 记忆",
].join("\n");

export const WHATSAPP_WELCOME_TEXT = [
    "🎉 WhatsApp 已成功关联！",
    "我只监听你自己的「给自己发消息」，且平时你随手存备忘/图片时保持安静不插嘴。",
    "",
    WHATSAPP_HELP_TEXT,
].join("\n");

const HELP_TRIGGERS = new Set(["help", "/help", "帮助", "菜单", "功能", "指令", "?", "？"]);
const STATUS_TRIGGERS = new Set(["status", "/status", "状态", "运行状态"]);
const RESET_TRIGGERS = new Set(["reset", "/reset", "重置", "清空记忆", "清除记忆"]);
const LIST_REMINDERS_TRIGGERS = new Set(["reminders", "/reminders", "提醒列表", "我的提醒", "查看提醒"]);
const CLEAR_REMINDERS_TRIGGERS = new Set(["clear-reminders", "/clear-reminders", "清空提醒", "清除提醒", "删除全部提醒"]);
const DELETE_REMINDER_RE = /^(?:删(?:除)?提醒|\/del-reminder)\s*#?(\d+)$/i;
const AI_WAKE_PREFIX_RE = /^(?:[.。](?=\s|[^\w.])\s*|ai\s+|问\s+)/i;

const REMIND_USAGE = [
    "⏰ 提醒用法：",
    "• 倒计时：提醒 20分钟后 关火 ｜ 提醒 半小时后 拿外卖",
    "• 一次性：提醒 1430 拿快递（或 明早9点 交周报）",
    "• 每天/每周：提醒 每天 0900 吃药 ｜ 提醒 每周三 2000 倒垃圾",
    "• 每月：提醒 每月5号 2000 算水电费",
    "• 管理：发「提醒列表」、「删提醒 1」或「清空提醒」",
].join("\n");

function parseFlexibleClock(token) {
    const raw = String(token ?? "").trim();
    const normalized = raw.replace(/^(\d{1,2})[:：](\d{2})$/, (_, h, m) => `${h.padStart(2, "0")}${m}`);
    const hhmm = parseClockTime(normalized);
    if (hhmm) return hhmm;

    // Support Chinese colloquial clock: "9点", "9点半", "下午3点", "晚上8点15"
    const cnClock = /^(早上|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2})\s*[点时](?:(半)|(\d{1,2})分?)?$/.exec(raw);
    if (!cnClock) return null;
    const [, period, hStr, half, mStr] = cnClock;
    let hours = Number(hStr);
    const minutes = half ? 30 : (mStr ? Number(mStr) : 0);
    if (minutes > 59 || hours > 23) return null;
    if ((period === "下午" || period === "傍晚" || period === "晚上") && hours < 12) hours += 12;
    if (period === "中午" && hours < 11) hours += 12;
    if (hours > 23) return null;
    return { hours, minutes };
}

/** Parse relative offsets like "20分钟后", "半小时后", "1.5小时后", "2天后" into milliseconds. */
function parseRelativeOffsetMs(token) {
    const s = String(token ?? "").trim();
    if (/^半个?小时后?$/.test(s)) return 30 * 60_000;
    if (/^一?刻钟后?$/.test(s)) return 15 * 60_000;
    const m = /^(\d+(?:\.\d+)?)\s*(分钟?|mins?|m|小时|钟头|hrs?|h|天|days?|d)后?$/i.exec(s);
    if (!m) return null;
    const val = Number(m[1]);
    if (!Number.isFinite(val) || val <= 0) return null;
    const unit = m[2].toLowerCase();
    if (unit.startsWith("分") || unit.startsWith("m")) return Math.round(val * 60_000);
    if (unit.startsWith("小") || unit.startsWith("钟") || unit.startsWith("h")) return Math.round(val * 3600_000);
    if (unit.startsWith("天") || unit.startsWith("d")) return Math.round(val * 86_400_000);
    return null;
}

/**
 * Parses a WhatsApp reminder command, returning:
 * - null when `text` is ordinary chat (e.g. "提醒我一下这周末有空吗")
 * - { error: true } when clearly intended as a command ("/remind ..." or bare "提醒") with bad syntax
 * - { repeatType, anchorDay, weekday, time, offsetMs, dayOffset, message } when valid
 */
export function parseWhatsAppRemind(text) {
    const trimmed = String(text ?? "").trim();
    const slashMatch = /^\/remind(?:\s+(.*))?$/i.exec(trimmed);
    const cnPrefixMatch = /^提醒(?:我)?(?:\s+(.*))?$/.exec(trimmed);

    if (!slashMatch && !cnPrefixMatch) return null;

    const rest = (slashMatch ? slashMatch[1] : cnPrefixMatch[1])?.trim() ?? "";
    if (!rest) return trimmed === "提醒" || slashMatch ? { error: true } : null;

    const tokens = rest.split(/\s+/);

    // 1. Relative countdown: "提醒 20分钟后 关火" / "提醒 半小时后 拿外卖"
    const offsetMs = parseRelativeOffsetMs(tokens[0]);
    if (offsetMs !== null) {
        const message = tokens.slice(1).join(" ").trim();
        if (!message) return { error: true };
        return { repeatType: "relative", offsetMs, message };
    }

    // 2. Natural day prefix fused with clock: "明早9点 拿快递" / "明天 14:30 开会" / "后天 0900 出发"
    const fusedTomorrow = /^(明早|明晚|明天|明日|后天)(.*)$/.exec(tokens[0]);
    if (fusedTomorrow) {
        const prefix = fusedTomorrow[1];
        const dayOffset = prefix === "后天" ? 2 : 1;
        const defaultPeriod = prefix === "明晚" ? "晚上" : (prefix === "明早" ? "早上" : "");
        const inlineRest = fusedTomorrow[2].trim();
        const timeStr = inlineRest ? `${defaultPeriod}${inlineRest}` : `${defaultPeriod}${tokens[1] ?? ""}`;
        const usedTokens = inlineRest ? 1 : 2;
        const time = parseFlexibleClock(timeStr);
        if (time) {
            const message = tokens.slice(usedTokens).join(" ").trim();
            if (!message) return { error: true };
            return { repeatType: "dayOffset", dayOffset, time, message };
        }
    }

    let idx = 0;
    let repeatType = "once";
    let anchorDay = null;
    let weekday = null;

    const first = tokens[0].toLowerCase();
    if (first === "每天" || first === "每日" || first === "daily") {
        repeatType = "daily";
        idx = 1;
    } else if (first === "每周" || first === "weekly") {
        repeatType = "weekly";
        idx = 1;
        // Optional separate weekday token: "提醒 每周 三 2000 倒垃圾" or "提醒 每周 周三 2000 倒垃圾"
        const nextDay = tokens[1] ? parseWeekday(tokens[1]) : null;
        if (nextDay !== null) {
            weekday = nextDay;
            idx = 2;
        }
    } else if (/^每周.+/.test(tokens[0])) {
        const parsedDay = parseWeekday(tokens[0]);
        if (parsedDay !== null) {
            repeatType = "weekly";
            weekday = parsedDay;
            idx = 1;
        }
    } else {
        const monthlyInline = /^(?:每月|monthly)(?::?(\d{1,2})[号日]?)?$/i.exec(tokens[0]);
        if (monthlyInline) {
            repeatType = "monthly";
            idx = 1;
            if (monthlyInline[1]) {
                anchorDay = Number(monthlyInline[1]);
            } else if (tokens[1] && /^\d{1,2}[号日]$/.test(tokens[1])) {
                anchorDay = Number(tokens[1].replace(/\D/g, ""));
                idx = 2;
            }
        }
    }

    const timeToken = tokens[idx];
    const time = parseFlexibleClock(timeToken);
    if (!time) {
        return slashMatch ? { error: true } : null;
    }

    if (anchorDay !== null && (anchorDay < 1 || anchorDay > 31)) {
        return { error: true };
    }

    const reminderText = tokens.slice(idx + 1).join(" ").trim();
    if (!reminderText) return { error: true };

    const result = { repeatType, anchorDay, time, message: reminderText };
    if (weekday !== null) result.weekday = weekday;
    return result;
}

function formatStatusText(status, nowMs = Date.now()) {
    const { bot, system, process: proc, data, health } = status;
    const icon = { good: "✅", warning: "⚠️", critical: "❌" }[health.overall] ?? "ℹ️";
    const label = { good: "一切正常", warning: "需要注意", critical: "有异常" }[health.overall] ?? health.overall;

    const lines = [`${icon} *机器人状态：${label}*`];
    for (const p of health.problems ?? []) {
        lines.push(`${p.level === "critical" ? "❌" : "⚠️"} ${p.text}`);
    }

    if (!bot.error) {
        const platforms = bot.platforms.map((p) => `${platformName(p.name)} ${p.connected ? "✅" : "❌"}`).join(" · ");
        lines.push(`📡 平台：${platforms || "未配置"}`);
        if (bot.settings) lines.push(`🎛️ 模型：${bot.settings.model} (temp ${bot.settings.temperature})`);
        lines.push(`🎭 默认个性：${bot.prompt ?? "默认"}`);
        lines.push(`💬 本次启动：处理 ${num(bot.handled)} 条 · 失败 ${num(bot.failed)} 条`);
        if (bot.lastError) lines.push(`⚠️ 最近报错（${ago(bot.lastError.at, nowMs)}）：${bot.lastError.message}`);
    }

    if (!system.error) {
        const m = system.memory;
        const swap = m.swapTotalBytes === 0
            ? "未开启"
            : m.swapTotalBytes
                ? `已用 ${bytes(m.swapTotalBytes - m.swapFreeBytes)} / ${bytes(m.swapTotalBytes)}`
                : "—";
        const disk = system.disk ? `剩余 ${bytes(system.disk.freeBytes)} / ${bytes(system.disk.totalBytes)}` : "—";
        lines.push(`🖥️ 内存：可用 ${bytes(m.availableBytes)} / ${bytes(m.totalBytes)} · Swap ${swap}`);
        lines.push(`💾 磁盘：${disk} · 进程 ${bytes(proc.rssBytes)}`);
    }
    lines.push(`⏱️ 运行时长：机器人 ${duration(proc.uptimeSec)}`);

    if (!data.error) {
        lines.push(`🗄️ 数据：${num(data.messages)} 条消息 · ${num(data.reminders)} 个提醒`);
    }
    return lines.join("\n");
}

function formatDateTime(date) {
    return new Date(date).toLocaleString("zh-CN", { hour12: false });
}

/**
 * Built-in WhatsApp self-chat helper commands (zero AI token usage).
 *
 * When `silentUnmatched` is true (default on live WhatsApp), random notes, links, and photos
 * sent to your "Message yourself" chat stay completely silent unless prefixed with `.` / `ai ` / `问 `.
 *
 * @param {object} deps
 * @param {import("../../services/reminder.js").ReminderService} deps.reminderService
 * @param {{ clear: (key: string) => Promise<number> }} deps.conversationStore
 * @param {() => Promise<object>} deps.getStatus
 * @param {boolean} [deps.silentUnmatched] swallow non-command messages unless explicitly prefixed for AI
 * @param {string[]} [deps.platforms]
 * @param {() => Date} [deps.now]
 */
export function createWhatsAppCommandSkill({
    reminderService,
    conversationStore,
    getStatus,
    silentUnmatched = false,
    platforms = ["whatsapp"],
    now = () => new Date(),
}) {
    return {
        name: "whatsapp-commands",

        async handle(message, { key }) {
            if (!platforms.includes(message.platform)) return false;

            const raw = (message.text ?? "").trim();

            // Explicit AI wake prefix (". 帮我翻译..." / "ai ..." / "问 ..."): pass through to Gemini
            const wakeMatch = AI_WAKE_PREFIX_RE.exec(raw);
            if (wakeMatch) {
                const promptText = raw.slice(wakeMatch[0].length).trim();
                if (promptText || (message.images?.length ?? 0) > 0) {
                    message.text = promptText;
                    return false;
                }
            }

            if ((message.images?.length ?? 0) > 0) {
                return silentUnmatched ? "silent" : false;
            }

            if (!raw) return silentUnmatched ? "silent" : false;
            const lower = raw.toLowerCase();

            // 1. Help / Menu
            if (HELP_TRIGGERS.has(lower)) {
                await message.reply(WHATSAPP_HELP_TEXT);
                return true;
            }

            // 2. Status
            if (STATUS_TRIGGERS.has(lower)) {
                const currentNow = now();
                const status = await getStatus();
                await message.reply(formatStatusText(status, currentNow.getTime()));
                return true;
            }

            // 3. Reset conversation history
            if (RESET_TRIGGERS.has(lower)) {
                const removed = await conversationStore.clear(key);
                await message.reply(
                    removed === 0
                        ? "📭 当前聊天还没有保存的对话记忆。"
                        : `🧹 已清空当前聊天的 ${removed} 条对话记忆，重新开始吧！`
                );
                return true;
            }

            // 4. List reminders
            if (LIST_REMINDERS_TRIGGERS.has(lower)) {
                const list = await reminderService.list(message.platform, message.userId);
                if (list.length === 0) {
                    await message.reply("📭 你目前没有待发送的提醒。\n发「提醒 20分钟后 拿外卖」或「提醒 1430 开会」即可添加。");
                    return true;
                }
                const lines = [`⏰ *待发送的提醒（${list.length} 个）*：`];
                list.slice(0, 20).forEach((item, index) => {
                    const repeat = formatRecurrence(item.recurrence);
                    lines.push(`${index + 1}. ${formatDateTime(item.dueAt)}${repeat ? `（${repeat}）` : ""} — ${item.text}`);
                });
                lines.push("\n💡 发「删提醒 序号」（如 `删提醒 1`）可单条删除。");
                await message.reply(lines.join("\n"));
                return true;
            }

            // 5. Delete single reminder by 1-based index
            const delMatch = DELETE_REMINDER_RE.exec(raw);
            if (delMatch) {
                const index = Number(delMatch[1]);
                const removed = await reminderService.removeByIndex(message.platform, message.userId, index);
                if (!removed) {
                    await message.reply(`⚠️ 没有找到第 ${index} 条提醒，可先发「提醒列表」查看序号。`);
                } else {
                    await message.reply(`🗑️ 已删除提醒 #${index}：${removed.text}`);
                }
                return true;
            }

            // 6. Clear all reminders
            if (CLEAR_REMINDERS_TRIGGERS.has(lower)) {
                const cleared = await reminderService.clear(message.platform, message.userId);
                await message.reply(
                    cleared === 0
                        ? "📭 目前没有需要清空的提醒。"
                        : `🗑️ 已清空 ${cleared} 个提醒。`
                );
                return true;
            }

            // 7. Create a reminder
            const parsed = parseWhatsAppRemind(raw);
            if (!parsed) {
                return silentUnmatched ? "silent" : false;
            }
            if (parsed.error) {
                await message.reply(REMIND_USAGE);
                return true;
            }

            const currentNow = now();
            let dueAt;
            let recurrence = null;
            if (parsed.repeatType === "relative") {
                dueAt = new Date(currentNow.getTime() + parsed.offsetMs);
            } else if (parsed.repeatType === "dayOffset") {
                dueAt = new Date(currentNow);
                dueAt.setDate(dueAt.getDate() + parsed.dayOffset);
                dueAt.setHours(parsed.time.hours, parsed.time.minutes, 0, 0);
            } else if (parsed.repeatType === "monthly") {
                const day = parsed.anchorDay ?? nextOccurrence(parsed.time, currentNow).getDate();
                dueAt = nextMonthlyOccurrence({ ...parsed.time, day }, currentNow);
                recurrence = `monthly:${day}`;
            } else if (parsed.repeatType === "weekly" && parsed.weekday !== undefined) {
                dueAt = nextWeeklyOccurrence({ ...parsed.time, weekday: parsed.weekday }, currentNow);
                recurrence = `weekly:${parsed.weekday}`;
            } else {
                dueAt = nextOccurrence(parsed.time, currentNow);
                if (parsed.repeatType === "daily" || parsed.repeatType === "weekly") {
                    recurrence = parsed.repeatType;
                }
            }

            await reminderService.create({
                platform: message.platform,
                conversationId: message.conversationId,
                userId: message.userId,
                text: parsed.message,
                dueAt,
                recurrence,
            });

            const repeatLabel = formatRecurrence(recurrence);
            await message.reply([
                `⏰ 已设置提醒：${formatDateTime(dueAt)}${repeatLabel ? `（${repeatLabel}重复）` : ""}`,
                `📝 内容：${parsed.message}`,
            ].join("\n"));
            return true;
        },
    };
}
