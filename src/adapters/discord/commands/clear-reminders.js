import { SlashCommandBuilder } from "discord.js";

export const clearRemindersCommand = {
    data: new SlashCommandBuilder()
        .setName("clear-reminders")
        .setDescription("Clear all your active reminders")
        .setDescriptionLocalizations({
            "zh-CN": "清空你所有的待发送提醒",
            "zh-TW": "清空你所有的待發送提醒",
        }),

    async execute(interaction, services) {
        const cleared = await services.reminderService.clear("discord", interaction.user.id);

        await interaction.reply({
            content: cleared === 0
                ? "📭 你目前没有需要清空的提醒。"
                : `🗑️ 已清空 ${cleared} 个提醒。`,
        });
    },
};
