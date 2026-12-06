import { SlashCommandBuilder, EmbedBuilder } from "discord.js";
import { formatRecurrence } from "../../../services/reminder.js";

export const remindersCommand = {
    data: new SlashCommandBuilder()
        .setName("reminders")
        .setDescription("List all your active reminders")
        .setDescriptionLocalizations({
            "zh-CN": "查看你当前所有待发送的提醒",
            "zh-TW": "查看你目前所有待發送的提醒",
        }),

    async execute(interaction, services) {
        const reminders = await services.reminderService.list("discord", interaction.user.id);

        if (reminders.length === 0) {
            await interaction.reply({ content: "📭 你目前没有待发送的提醒（可用 `/remind` 创建）。" });
            return;
        }

        const embed = new EmbedBuilder()
            .setColor(0xffd700)
            .setTitle("⏰ 你的待发提醒")
            .setDescription(`共 ${reminders.length} 个提醒：`)
            .setTimestamp();

        // Discord allows at most 25 fields per embed
        reminders.slice(0, 25).forEach((reminder, index) => {
            const unix = Math.floor(reminder.dueAt.getTime() / 1000);
            const repeat = formatRecurrence(reminder.recurrence);
            embed.addFields({
                name: `${index + 1}. ${reminder.text.slice(0, 200)}`,
                value: `🕐 <t:${unix}:f> (<t:${unix}:R>)${repeat ? ` · 🔁 ${repeat}` : ""}`,
                inline: false,
            });
        });

        await interaction.reply({ embeds: [embed] });
    },
};
