import { SlashCommandBuilder, EmbedBuilder, MessageFlags } from "discord.js";

const MODE_CONFIG = {
    roast: {
        titlePrefix: "🔥 群友锐评",
        color: 0xef4444,
        instruction: "请严格保持你的人设语气，根据这位群友最近的真实发言与群友印象，来一段损友式的好玩「毒舌锐评 / 吐槽」（幽默扎心、有梗有据，但保持朋友间的善意分寸，绝不人身攻击或低俗辱骂），控制在 250 字以内。",
    },
    profile: {
        titlePrefix: "🧬 群友成分鉴定",
        color: 0x8b5cf6,
        instruction: "请严格保持你的人设语气，根据这位群友最近的真实发言与群友印象，生成一份好玩的「赛博成分鉴定报告」（包含：3~4 个百分比成分构成、出没习性、口头禅/精神状态鉴定、综合评级），控制在 280 字以内。",
    },
    praise: {
        titlePrefix: "🌈 专属夸夸彩虹屁",
        color: 0xec4899,
        instruction: "请严格保持你的人设语气，结合这位群友最近的真实发言细节与印象，来一段花式走心又好笑的「夸夸 / 彩虹屁」，控制在 220 字以内。",
    },
};

export const roastCommand = {
    cooldown: 15,
    data: new SlashCommandBuilder()
        .setName("roast")
        .setDescription("Playfully roast, profile, or praise a member based on their channel messages")
        .setDescriptionLocalizations({
            "zh-CN": "群友锐评 / 成分鉴定 / 夸夸：结合近期发言与印象簿整活",
            "zh-TW": "群友銳評 / 成分鑑定 / 誇誇：結合近期發言與印象簿整活",
        })
        .setDMPermission(false)
        .addUserOption((opt) =>
            opt
                .setName("user")
                .setDescription("Which member to evaluate")
                .setDescriptionLocalizations({
                    "zh-CN": "要锐评或鉴定的群友",
                    "zh-TW": "要銳評或鑑定的群友",
                })
                .setRequired(true)
        )
        .addStringOption((opt) =>
            opt
                .setName("mode")
                .setDescription("Evaluation style")
                .setDescriptionLocalizations({
                    "zh-CN": "整活模式（默认：毒舌锐评）",
                    "zh-TW": "整活模式（預設：毒舌銳評）",
                })
                .addChoices(
                    { name: "🔥 毒舌锐评（默认）", value: "roast" },
                    { name: "🧬 成分鉴定报告", value: "profile" },
                    { name: "🌈 花式彩虹屁夸夸", value: "praise" },
                )
        ),

    async execute(interaction, services) {
        const targetUser = interaction.options.getUser("user", true);
        const modeKey = interaction.options.getString("mode") ?? "roast";
        const mode = MODE_CONFIG[modeKey] ?? MODE_CONFIG.roast;

        const fetchMessages = interaction.channel?.messages?.fetch;
        if (typeof fetchMessages !== "function") {
            await interaction.reply({ content: "⚠️ 当前频道不支持读取历史消息。", flags: MessageFlags.Ephemeral });
            return;
        }

        await interaction.deferReply();
        const key = `discord:${interaction.channelId}`;
        const member = interaction.options.getMember?.("user")
            ?? interaction.guild?.members?.cache?.get?.(targetUser.id);
        const targetName = member?.displayName ?? targetUser.globalName ?? targetUser.username;

        const [collection, memos] = await Promise.all([
            interaction.channel.messages.fetch({ limit: 100 }),
            services?.memoService?.listMemos?.(key, { targetUserId: targetUser.id }) ?? [],
        ]);

        const quotes = [...(collection?.values?.() ?? [])]
            .filter((m) => !m.system && m.author?.id === targetUser.id)
            .sort((a, b) => (a.createdTimestamp ?? 0) - (b.createdTimestamp ?? 0))
            .map((m) => String(m.cleanContent ?? m.content ?? "").replace(/\s+/g, " ").trim().slice(0, 180))
            .filter(Boolean)
            .slice(-30);

        if (quotes.length === 0 && memos.length === 0) {
            await interaction.editReply({
                content: `👻 **${targetName}** 最近百条消息里连个泡都没冒，印象簿里也没记录——鉴定为：**纯血赛博潜水艇**！（快用 \`/memo add\` 给TA记上一笔）`,
            });
            return;
        }

        const baseSystem = (await services?.getSystemPrompt?.(key)) ?? "你是一个风趣毒舌但很有分寸的群聊损友。";
        const sections = [`目标群友昵称：${targetName}`];
        if (memos.length > 0) {
            sections.push(`本群印象簿记录：\n${memos.map((m) => `- ${m.content}`).join("\n")}`);
        }
        if (quotes.length > 0) {
            sections.push(`TA 最近在本频道的真实发言摘录（共 ${quotes.length} 条）：\n${quotes.map((q) => `「${q}」`).join("\n")}`);
        }
        sections.push(mode.instruction);

        const output = (await services.ai.generate({
            system: baseSystem,
            text: sections.join("\n\n"),
            tier: "simple",
            conversation: key,
        })).trim();

        const embed = new EmbedBuilder()
            .setColor(mode.color)
            .setTitle(`${mode.titlePrefix}：${targetName}`)
            .setDescription(output.slice(0, 4000) || "脑回路过载，暂时评不出来 😅")
            .setFooter({ text: `采样自本频道最近 ${quotes.length} 条发言 · ${memos.length} 条群友印象` })
            .setTimestamp();

        await interaction.editReply({ embeds: [embed] });
    },
};
