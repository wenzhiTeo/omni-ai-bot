// src/adapters/discord/commands/remind.js
import { SlashCommandBuilder } from "discord.js";
import {
    formatRecurrence,
    nextMonthlyOccurrence,
    nextOccurrence,
    parseClockTime,
} from "../../../services/reminder.js";

export const remindCommand = {
    data: new SlashCommandBuilder()
        .setName("remind")
        .setDescription("Set a one-off or recurring reminder")
        .setDescriptionLocalizations({
            "zh-CN": "设置一次性或周期定时提醒（支持每天/每周/每月）",
            "zh-TW": "設定一次性或週期定時提醒（支援每天/每週/每月）",
        })
        .addStringOption((option) =>
            option
                .setName("time")
                .setDescription("Time in HHMM format (e.g., 1430 for 2:30 PM)")
                .setDescriptionLocalizations({ "zh-CN": "时间（HHMM 格式，如 1430）" })
                .setRequired(true)
        )
        .addStringOption((option) =>
            option
                .setName("message")
                .setDescription("Reminder message")
                .setDescriptionLocalizations({ "zh-CN": "提醒内容" })
                .setRequired(true)
        )
        .addStringOption((option) =>
            option
                .setName("repeat")
                .setDescription("Optional repeat schedule")
                .setDescriptionLocalizations({ "zh-CN": "可选重复周期" })
                .addChoices(
                    { name: "一次性（不重复）", value: "once" },
                    { name: "每天", value: "daily" },
                    { name: "每周", value: "weekly" },
                    { name: "每月", value: "monthly" },
                )
        )
        .addIntegerOption((option) =>
            option
                .setName("day")
                .setDescription("Day of month (1-31) when repeat is monthly")
                .setDescriptionLocalizations({ "zh-CN": "每月几号（1-31，仅每月重复时生效）" })
                .setMinValue(1)
                .setMaxValue(31)
        ),

    async execute(interaction, services) {
        const time = parseClockTime(interaction.options.getString("time"));
        const text = interaction.options.getString("message");
        const repeat = interaction.options.getString("repeat") ?? "once";
        const day = interaction.options.getInteger?.("day") ?? null;

        if (!time) {
            await interaction.reply({
                content: "⚠️ Invalid time. Please use HHMM format, hours 0-23 and minutes 0-59 (e.g., 1430 for 2:30 PM)",
            });
            return;
        }

        let dueAt;
        let recurrence = null;
        if (repeat === "monthly") {
            const anchorDay = day ?? nextOccurrence(time).getDate();
            dueAt = nextMonthlyOccurrence({ ...time, day: anchorDay });
            recurrence = `monthly:${anchorDay}`;
        } else {
            dueAt = nextOccurrence(time);
            if (repeat === "daily" || repeat === "weekly") recurrence = repeat;
        }

        await services.reminderService.create({
            platform: "discord",
            conversationId: interaction.channelId,
            userId: interaction.user.id,
            text,
            dueAt,
            recurrence,
        });

        // <t:…> is rendered by Discord in each viewer's own timezone
        const unix = Math.floor(dueAt.getTime() / 1000);
        const repeatLabel = formatRecurrence(recurrence);
        const repeatLine = repeatLabel ? `\n🔁 Repeat: ${repeatLabel}` : "";
        await interaction.reply({
            content: `⏰ Reminder set for <t:${unix}:f> (<t:${unix}:R>)${repeatLine}\n📝 Message: "${text}"`,
        });
    },
};
