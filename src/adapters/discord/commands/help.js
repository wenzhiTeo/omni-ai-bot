import { SlashCommandBuilder, EmbedBuilder } from "discord.js";

export const helpCommand = {
    data: new SlashCommandBuilder()
        .setName("help")
        .setDescription("Show all bot features and commands")
        .setDescriptionLocalizations({
            "zh-CN": "查看机器人的全部功能与命令指南",
            "zh-TW": "查看機器人的全部功能與命令指南",
        }),

    async execute(interaction) {
        const embed = new EmbedBuilder()
            .setColor(0x5865f2)
            .setTitle("🤖 AI 小助手功能指南")
            .setDescription("支持 AI 对话、图片/PDF 识别、水电费分摊、周期提醒与群聊自然参与：")
            .addFields(
                {
                    name: "💬 聊天与个性",
                    value: [
                        "• 群频道 `@我` 直接提问（可附带多张图片或 PDF）",
                        "• **私聊（DM）** 无需 `@` 直接聊天",
                        "• `/personality`：选择 Top 3 预设或定制本频道个性",
                        "• `/listen`：开启白名单（`on`，需管理员）、暂停（`off`）或查看（`status`）群聊被动旁听",
                        "• `/reset`：清空本频道对话记忆",
                    ].join("\n"),
                },
                {
                    name: "💸 水电费分摊",
                    value: [
                        "• 文字：`@我 水电费 9月 wifi 100 水 6.50 电 25.6`",
                        "• 识图/PDF：上传账单照片或 PDF（可连发多张），配文 `@我 水电费`",
                        "• 草稿期间回复 `电 25.60` 修改、`删 电` 删除、`确认` 输出并保存、`取消` 放弃",
                    ].join("\n"),
                },
                {
                    name: "⏰ 定时提醒",
                    value: [
                        "• `/remind`：设置提醒（如 `time:1430 message:开会`，支持 `repeat` 每天/每周/每月固定日）",
                        "• `/reminders`：查看你当前所有待发提醒",
                        "• `/clear-reminders`：清空你的全部提醒",
                    ].join("\n"),
                },
                {
                    name: "🩺 状态与诊断",
                    value: [
                        "• `/ping`：查看机器人响应延迟",
                        "• `/status`：查看各平台连接、模型与服务器状态（仅自己可见，默认管理员可用）",
                        "• `/help`：显示本帮助说明",
                    ].join("\n"),
                },
            )
            .setFooter({ text: "WhatsApp 端在「给自己发消息」里发送「帮助」或「?」同样可查看指南" })
            .setTimestamp();

        await interaction.reply({ embeds: [embed] });
    },
};
