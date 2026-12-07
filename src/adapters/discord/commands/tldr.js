import { SlashCommandBuilder, EmbedBuilder, MessageFlags } from "discord.js";

function formatClock(ts) {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return "";
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function cleanMessageLine(msg) {
    const raw = String(msg.cleanContent ?? msg.content ?? "").replace(/\s+/g, " ").trim().slice(0, 220);
    const attCount = msg.attachments?.size ?? 0;
    const attMarker = attCount > 0 ? `[${attCount}个附件]` : "";
    const body = [raw, attMarker].filter(Boolean).join(" ");
    if (!body) return null;
    const author = msg.member?.displayName ?? msg.author?.globalName ?? msg.author?.username ?? "群友";
    const time = msg.createdTimestamp ? `[${formatClock(msg.createdTimestamp)}] ` : "";
    return `${time}${author}: ${body}`;
}

export const tldrCommand = {
    cooldown: 15,
    data: new SlashCommandBuilder()
        .setName("tldr")
        .setDescription("Summarize recent channel chatter and drama in character")
        .setDescriptionLocalizations({
            "zh-CN": "爬楼吃瓜总结：用当前频道人设浓缩总结最近的群聊重点与名场面",
            "zh-TW": "爬樓吃瓜總結：用當前頻道人設濃縮總結最近的群聊重點與名場面",
        })
        .setDMPermission(false)
        .addIntegerOption((opt) =>
            opt
                .setName("count")
                .setDescription("How many recent messages to read (10-100, default 50)")
                .setDescriptionLocalizations({
                    "zh-CN": "爬楼读取的最近消息条数（10~100，默认 50）",
                    "zh-TW": "爬樓讀取的最近訊息條數（10~100，預設 50）",
                })
                .setMinValue(10)
                .setMaxValue(100)
        ),

    async execute(interaction, services) {
        const count = interaction.options.getInteger("count") ?? 50;
        const fetchMessages = interaction.channel?.messages?.fetch;
        if (typeof fetchMessages !== "function") {
            await interaction.reply({ content: "⚠️ 当前频道不支持读取历史消息。", flags: MessageFlags.Ephemeral });
            return;
        }

        await interaction.deferReply();
        const key = `discord:${interaction.channelId}`;

        const collection = await interaction.channel.messages.fetch({ limit: count });
        const rawList = [...(collection?.values?.() ?? [])]
            .filter((m) => !m.system && !(m.author?.bot && m.interaction))
            .sort((a, b) => (a.createdTimestamp ?? 0) - (b.createdTimestamp ?? 0));

        const lines = rawList.map(cleanMessageLine).filter(Boolean);
        if (lines.length < 3) {
            await interaction.editReply({ content: "📭 最近频道里没几句话，还没什么瓜可以总结哦～" });
            return;
        }

        const baseSystem = (await services?.getSystemPrompt?.(key)) ?? "你是一个风趣幽默的群聊伙伴。";
        const prompt = [
            `以下是本频道最近 ${lines.length} 条群聊记录：`,
            "---",
            lines.join("\n"),
            "---",
            "请严格保持你的人设语气，为刚点进来的群友做一份简短好玩的「爬楼吃瓜总结」：",
            "1. 核心聊了哪 1~3 个话题或争论点；",
            "2. 精炼点名关键发言人或搞笑名场面；",
            "3. 最后附上一句符合你人设的吐槽或锐评。不要超过 350 字。",
        ].join("\n");

        const summary = (await services.ai.generate({
            system: baseSystem,
            text: prompt,
            tier: "simple",
            conversation: key,
        })).trim();

        const embed = new EmbedBuilder()
            .setColor(0xf59e0b)
            .setTitle(`🍉 爬楼吃瓜总结（最近 ${lines.length} 条发言）`)
            .setDescription(summary.slice(0, 4000) || "大家聊得太抽象，我一时没总结出来 🥺")
            .setFooter({ text: `由 ${interaction.member?.displayName ?? interaction.user?.username ?? "群友"} 发起` })
            .setTimestamp();

        await interaction.editReply({ embeds: [embed] });
    },
};
