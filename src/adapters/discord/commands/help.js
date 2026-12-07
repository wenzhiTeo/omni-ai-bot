import { SlashCommandBuilder, EmbedBuilder } from "discord.js";

export const helpCommand = {
    data: new SlashCommandBuilder()
        .setName("help")
        .setDescription("Show all bot features and commands")
        .setDescriptionLocalizations({
            "zh-CN": "查看机器人的全部功能与好玩指令指南",
            "zh-TW": "查看機器人的全部功能與好玩指令指南",
        }),

    async execute(interaction) {
        const embed = new EmbedBuilder()
            .setColor(0x5865f2)
            .setTitle("🤖 群聊 AI 伙伴功能指南")
            .setDescription("支持灵魂人设定制、引用消息锐评、群友印象簿、爬楼吃瓜与表情互动：")
            .addFields(
                {
                    name: "🎭 群聊灵魂与整活互动",
                    value: [
                        "• **引用任意群友消息**并 `@我`（或直接回复我的发言）：自动读懂上下文接梗/评理",
                        "• `/personality`：挑选预设或用 AI 定制本频道专属人设",
                        "• `/listen`：开启群聊被动旁听（`on` 管理员开白，支持自然搭话或点 😂/💀 表情，`off` 急刹）",
                        "• `/memo`：给群友贴印象标签或记本群黑话梗（`add` / `list` / `remove`）",
                        "• `/tldr`：**爬楼吃瓜总结**，用当前人设浓缩最近 50~100 条群聊名场面",
                        "• `/roast`：**群友锐评 / 成分鉴定 / 彩虹屁**，结合近期发言与印象簿整活",
                    ].join("\n"),
                },
                {
                    name: "💸 水电费模版（一键复制）",
                    value: [
                        "• `/bill`：私密生成干净的水电费分摊文本模版（仅自己可见，不存数据库）",
                        "• 文字速算：`@我 水电费 6.5 25.6` 或 `@我 水电费 9月 wifi 100 水 6.50 电 25.6`",
                    ].join("\n"),
                },
                {
                    name: "⏰ 定时提醒",
                    value: [
                        "• `/remind`：设置一次性或每天/每周/每月定时提醒",
                        "• `/reminders`：查看待发提醒 ｜ `/clear-reminders`：清空提醒",
                    ].join("\n"),
                },
                {
                    name: "🩺 记忆与状态",
                    value: [
                        "• `/reset`：清空本频道对话历史",
                        "• `/ping`：查看延迟 ｜ `/status`：查看模型与服务器状态（仅管理员可见）",
                    ].join("\n"),
                },
            )
            .setFooter({ text: "网页端可访问 /bill 使用水电费计算器，访问 /admin 管理频道人设与印象簿" })
            .setTimestamp();

        await interaction.reply({ embeds: [embed] });
    },
};
