import { SlashCommandBuilder } from "discord.js";

export const pingCommand = {
    data: new SlashCommandBuilder()
        .setName("ping")
        .setDescription("Check bot latency")
        .setDescriptionLocalizations({
            "zh-CN": "检查机器人网络与网关延迟",
            "zh-TW": "檢查機器人網路與閘道延遲",
        }),

    async execute(interaction) {
        const sent = await interaction.reply({
            content: "🏓 测速中…",
            fetchReply: true,
        });

        const latency = sent.createdTimestamp - interaction.createdTimestamp;
        const apiLatency = Math.round(interaction.client.ws.ping);

        await interaction.editReply(
            `🏓 Pong！\n📡 往返延迟：${latency}ms\n💓 网关延迟：${apiLatency}ms`
        );
    },
};
