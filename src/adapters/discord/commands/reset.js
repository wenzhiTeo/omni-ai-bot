import { SlashCommandBuilder } from "discord.js";

export const resetCommand = {
    data: new SlashCommandBuilder()
        .setName("reset")
        .setDescription("Clear the bot's memory of this channel's conversation")
        .setDescriptionLocalizations({
            "zh-CN": "清空机器人对当前频道的对话记忆",
            "zh-TW": "清空機器人對目前頻道的對話記憶",
        }),

    async execute(interaction, services) {
        const removed = await services.conversationStore.clear(`discord:${interaction.channelId}`);

        await interaction.reply({
            content: removed === 0
                ? "📭 当前频道还没有保存的对话记忆。"
                : `🧹 已清空本频道的 ${removed} 条对话记忆，重新开始吧！`,
        });
    },
};
