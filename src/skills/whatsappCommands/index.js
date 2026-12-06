import {
    formatRecurrence,
    nextMonthlyOccurrence,
    nextOccurrence,
    parseClockTime,
} from "../../services/reminder.js";
import { ago, bytes, duration, num, platformName } from "../../utils/format.js";
import { formatCents } from "../bills/calc.js";

export const WHATSAPP_HELP_TEXT = [
    "📖 *WhatsApp 小助手使用指南*",
    "（仅监听「给自己发消息」，随时发 *帮助* 或 *?* 查看本菜单）",
    "",
    "💸 *1. 水电费分摊*",
    "• 文字：水电费 9月 wifi 100 水 6.50 电 25.6",
    "• 照片/PDF：发账单图或 PDF（支持相册多选连发），配文写「水电费」",
    "• 草稿操作：发「电 25.60」改金额、「删 电」删项、补发图追加、「确认」发送、「取消」放弃",
    "• 查记录：发 *最近账单*（或 /bills）",
    "",
    "⏰ *2. 定时提醒*",
    "• 一次性：提醒 1430 拿快递（支持 14:30 或 1430）",
    "• 每天/每周：提醒 每天 0900 吃药 ｜ 提醒 每周 2000 倒垃圾",
    "• 每月固定日：提醒 每月5号 2000 算水电费",
    "• 管理：发 *提醒列表*（/reminders）或 *清空提醒*（/clear-reminders）",
    "",
    "🛠️ *3. 状态与对话*",
    "• *状态*（或 /status）：查看连接、模型与服务器状态",
    "• *重置*（或 清空记忆 / /reset）：清空当前聊天上下文",
    "• 其他任意文字、图片或 PDF：直接和 AI 对话",
].join("\n");

export const WHATSAPP_WELCOME_TEXT = [
    "🎉 WhatsApp 已成功关联！",
    "我只监听你自己的「给自己发消息」聊天，不会回复别人或群聊。",
    "",
    WHATSAPP_HELP_TEXT,
].join("\n");

const HELP_TRIGGERS = new Set(["help", "/help", "帮助", "菜单", "功能", "指令", "?", "？"]);
const STATUS_TRIGGERS = new Set(["status", "/status", "状态", "运行状态"]);
const RESET_TRIGGERS = new Set(["reset", "/reset", "重置", "清空记忆", "清除记忆"]);
const LIST_REMINDERS_TRIGGERS = new Set(["reminders", "/reminders", "提醒列表", "我的提醒", "查看提醒"]);
const CLEAR_REMINDERS_TRIGGERS = new Set(["clear-reminders", "/clear-reminders", "清空提醒", "清除提醒", "删除全部提醒"]);
const BILLS_TRIGGERS = new Set(["bills", "/bills", "最近账单", "账单记录", "历史账单"]);

const REMIND_USAGE = [
    "⏰ 提醒用法：",
    "• 一次性：提醒 1430 拿快递（或 14:30）",
    "• 每天/每周：提醒 每天 0900 吃药 ｜ 提醒 每周 2000 倒垃圾",
    "• 每月：提醒 每月5号 2000 算水电费",
    "• 查看/清空：发「提醒列表」或「清空提醒」",
].join("\n");

function parseFlexibleClock(token) {
    const normalized = String(token ?? "").trim().replace(/^(\d{1,2})[:：](\d{2})$/, "$1$2");
    return parseClockTime(normalized);
}

/**
 * Parses a WhatsApp reminder command, returning:
 * - null when `text` is ordinary chat (e.g. "提醒我一下这周末有空吗")
 * - { error: true } when clearly intended as a command ("/remind ..." or bare "提醒") with bad syntax
 * - { time, recurrence, message } when valid
 */
export function parseWhatsAppRemind(text) {
    const trimmed = String(text ?? "").trim();
    const slashMatch = /^\/remind(?:\s+(.*))?$/i.exec(trimmed);
    const cnPrefixMatch = /^提醒(?:\s+(.*))?$/.exec(trimmed);

    if (!slashMatch && !cnPrefixMatch) return null;

    const rest = (slashMatch ? slashMatch[1] : cnPrefixMatch[1])?.trim() ?? "";
    if (!rest) return { error: true };

    const tokens = rest.split(/\s+/);
    let idx = 0;
    let repeatType = "once";
    let anchorDay = null;

    const first = tokens[0].toLowerCase();
    if (first === "每天" || first === "每日" || first === "daily") {
        repeatType = "daily";
        idx = 1;
    } else if (first === "每周" || first === "weekly") {
        repeatType = "weekly";
        idx = 1;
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
        // For Chinese "提醒 ...", if the token isn't a time/schedule, treat it as normal chat
        return slashMatch ? { error: true } : null;
    }

    if (anchorDay !== null && (anchorDay < 1 || anchorDay > 31)) {
        return { error: true };
    }

    const reminderText = tokens.slice(idx + 1).join(" ").trim();
    if (!reminderText) return { error: true };

    return { repeatType, anchorDay, time, message: reminderText };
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
 * @param {object} deps
 * @param {import("../../services/reminder.js").ReminderService} deps.reminderService
 * @param {{ clear: (key: string) => Promise<number> }} deps.conversationStore
 * @param {() => Promise<object>} deps.getStatus
 * @param {import("sequelize").ModelStatic<any>} [deps.Bill]
 * @param {string[]} [deps.platforms]
 * @param {() => Date} [deps.now]
 */
export function createWhatsAppCommandSkill({
    reminderService,
    conversationStore,
    getStatus,
    Bill = null,
    platforms = ["whatsapp"],
    now = () => new Date(),
}) {
    return {
        name: "whatsapp-commands",

        async handle(message, { key }) {
            if (!platforms.includes(message.platform)) return false;
            if ((message.images?.length ?? 0) > 0) return false;

            const raw = (message.text ?? "").trim();
            if (!raw) return false;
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
                    await message.reply("📭 你目前没有待发送的提醒。\n发「提醒 1430 拿快递」即可添加。");
                    return true;
                }
                const lines = [`⏰ *待发送的提醒（${list.length} 个）*：`];
                list.slice(0, 20).forEach((item, index) => {
                    const repeat = formatRecurrence(item.recurrence);
                    lines.push(`${index + 1}. ${formatDateTime(item.dueAt)}${repeat ? `（${repeat}）` : ""} — ${item.text}`);
                });
                await message.reply(lines.join("\n"));
                return true;
            }

            // 5. Clear reminders
            if (CLEAR_REMINDERS_TRIGGERS.has(lower)) {
                const cleared = await reminderService.clear(message.platform, message.userId);
                await message.reply(
                    cleared === 0
                        ? "📭 目前没有需要清空的提醒。"
                        : `🗑️ 已清空 ${cleared} 个提醒。`
                );
                return true;
            }

            // 6. Recent utility bills
            if (BILLS_TRIGGERS.has(lower)) {
                if (!Bill) return false;
                const rows = await Bill.findAll({ order: [["createdAt", "DESC"], ["id", "DESC"]], limit: 3 });
                if (rows.length === 0) {
                    await message.reply("📭 还没有已确认保存的水电费账单记录。");
                    return true;
                }
                const blocks = rows.map((b, idx) =>
                    `#${idx + 1}（${b.platform} · 人均 RM${formatCents(b.totalCents)} · 发往 ${b.recipient}）\n${b.text}`
                );
                await message.reply(`💸 *最近 ${rows.length} 条已确认账单*：\n\n${blocks.join("\n\n---\n\n")}`);
                return true;
            }

            // 7. Create a reminder
            const parsed = parseWhatsAppRemind(raw);
            if (!parsed) return false;
            if (parsed.error) {
                await message.reply(REMIND_USAGE);
                return true;
            }

            const currentNow = now();
            let dueAt;
            let recurrence = null;
            if (parsed.repeatType === "monthly") {
                const day = parsed.anchorDay ?? nextOccurrence(parsed.time, currentNow).getDate();
                dueAt = nextMonthlyOccurrence({ ...parsed.time, day }, currentNow);
                recurrence = `monthly:${day}`;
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
