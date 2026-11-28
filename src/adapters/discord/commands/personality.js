import { SlashCommandBuilder } from "discord.js";
import { buildOnboardingPayload } from "../personalityFlow.js";

export const personalityCommand = {
    data: new SlashCommandBuilder()
        .setName("personality")
        .setDescription("Choose or customize the bot's personality for this channel")
        .setDescriptionLocalizations({
            "zh-CN": "为当前频道选择或定制机器人的个性",
            "zh-TW": "為當前頻道選擇或客製機器人的個性",
        }),

    async execute(interaction, services) {
        const { personalityService } = services;
        const key = `discord:${interaction.channelId}`;
        const [presets, current] = await Promise.all([
            personalityService.getTopPresets(3),
            personalityService.getChannelPersonality(key),
        ]);
        await interaction.reply(buildOnboardingPayload({ presets, current }));
    },
};
