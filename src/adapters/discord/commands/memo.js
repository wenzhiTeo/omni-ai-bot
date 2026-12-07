import { SlashCommandBuilder, EmbedBuilder, MessageFlags, PermissionsBitField } from "discord.js";

export const memoCommand = {
    data: new SlashCommandBuilder()
        .setName("memo")
        .setDescription("Manage channel member impressions and inside jokes")
        .setDescriptionLocalizations({
            "zh-CN": "管理本频道的群友印象标签与群内黑话梗",
            "zh-TW": "管理本頻道的群友印象標籤與群內黑話梗",
        })
        .setDMPermission(false)
        .addSubcommand((sub) =>
            sub
                .setName("add")
                .setDescription("Add a member impression or channel inside joke")
                .setDescriptionLocalizations({
                    "zh-CN": "添加一条群友印象标签或本群黑话梗",
                    "zh-TW": "新增一條群友印象標籤或本群黑話梗",
                })
                .addStringOption((opt) =>
                    opt
                        .setName("content")
                        .setDescription("Impression or inside joke (e.g. 每天喊减肥但半夜必点烧烤)")
                        .setDescriptionLocalizations({
                            "zh-CN": "印象或梗内容（例如：天天喊减肥但半夜必吃烧烤）",
                            "zh-TW": "印象或梗內容（例如：天天喊減肥但半夜必吃燒烤）",
                        })
                        .setMaxLength(240)
                        .setRequired(true)
                )
                .addUserOption((opt) =>
                    opt
                        .setName("user")
                        .setDescription("Optional member this memo is about (leave blank for a channel-wide meme)")
                        .setDescriptionLocalizations({
                            "zh-CN": "可选：关联的群友（不填则作为全群通用梗）",
                            "zh-TW": "可選：關聯的群友（不填則作為全群通用梗）",
                        })
                )
        )
        .addSubcommand((sub) =>
            sub
                .setName("list")
                .setDescription("View all saved impressions and inside jokes in this channel")
                .setDescriptionLocalizations({
                    "zh-CN": "查看本频道记录的全部群友印象与群梗",
                    "zh-TW": "查看本頻道記錄的全部群友印象與群梗",
                })
        )
        .addSubcommand((sub) =>
            sub
                .setName("remove")
                .setDescription("Delete one memo by its #ID")
                .setDescriptionLocalizations({
                    "zh-CN": "按编号删除一条印象或群梗",
                    "zh-TW": "按編號刪除一條印象或群梗",
                })
                .addIntegerOption((opt) =>
                    opt
                        .setName("id")
                        .setDescription("Memo #ID shown in /memo list")
                        .setDescriptionLocalizations({
                            "zh-CN": "在 /memo list 中显示的 #ID 编号",
                            "zh-TW": "在 /memo list 中顯示的 #ID 編號",
                        })
                        .setMinValue(1)
                        .setRequired(true)
                )
        )
        .addSubcommand((sub) =>
            sub
                .setName("clear")
                .setDescription("Clear all memos in this channel (Manage Server permission required)")
                .setDescriptionLocalizations({
                    "zh-CN": "清空本频道全部印象簿（仅服务器管理员可用）",
                    "zh-TW": "清空本頻道全部印象簿（僅伺服器管理員可用）",
                })
        ),

    async execute(interaction, services) {
        const memoService = services?.memoService;
        if (!memoService) {
            await interaction.reply({ content: "❌ 印象簿服务未初始化。", flags: MessageFlags.Ephemeral });
            return;
        }

        const key = `discord:${interaction.channelId}`;
        const sub = interaction.options.getSubcommand();

        if (sub === "add") {
            const content = interaction.options.getString("content", true);
            const targetUser = interaction.options.getUser("user");
            let targetName = null;
            if (targetUser) {
                const member = interaction.options.getMember?.("user")
                    ?? interaction.guild?.members?.cache?.get?.(targetUser.id);
                targetName = member?.displayName ?? targetUser.globalName ?? targetUser.username;
            }
            const authorName = interaction.member?.displayName ?? interaction.user?.globalName ?? interaction.user?.username ?? null;

            try {
                const created = await memoService.addMemo({
                    conversationKey: key,
                    targetUserId: targetUser?.id ?? null,
                    targetUserName: targetName,
                    content,
                    authorName,
                });
                const tag = created.targetUserName ? `**@${created.targetUserName}**` : "**[本群梗]**";
                await interaction.reply({
                    content: `📌 已记入本频道印象簿（\`#${created.id}\`）\n${tag}：${created.content}`,
                });
            } catch (error) {
                await interaction.reply({ content: `⚠️ ${error.message}`, flags: MessageFlags.Ephemeral });
            }
            return;
        }

        if (sub === "list") {
            const rows = await memoService.listMemos(key);
            if (rows.length === 0) {
                await interaction.reply({
                    content: "📭 本频道印象簿还是空的！用 `/memo add` 给群友贴个印象标签或记一条群内黑话吧～",
                });
                return;
            }

            const lines = rows.map((row) => {
                const who = row.targetUserName ? `**@${row.targetUserName}**` : "🏷️ **[群梗]**";
                return `\`#${row.id}\` ${who}：${row.content}`;
            });
            const embed = new EmbedBuilder()
                .setColor(0x5865f2)
                .setTitle(`📒 本频道群友印象簿（${rows.length} 条）`)
                .setDescription(lines.join("\n").slice(0, 4000))
                .setFooter({ text: "添加：/memo add ｜ 删除单条：/memo remove id:<编号>" });

            await interaction.reply({ embeds: [embed] });
            return;
        }

        if (sub === "remove") {
            const id = interaction.options.getInteger("id", true);
            const removed = await memoService.removeMemo(key, id);
            if (!removed) {
                await interaction.reply({
                    content: `⚠️ 未找到编号为 \`#${id}\` 的印象记录，请先用 \`/memo list\` 查看。`,
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }
            const who = removed.targetUserName ? `@${removed.targetUserName}` : "[群梗]";
            await interaction.reply({ content: `🗑️ 已移除印象 \`#${removed.id}\`（${who}：${removed.content}）` });
            return;
        }

        if (sub === "clear") {
            const isAdmin = Boolean(interaction.memberPermissions?.has?.(PermissionsBitField.Flags.ManageGuild));
            if (!isAdmin) {
                await interaction.reply({
                    content: "❌ 只有拥有「管理服务器」权限的管理员才能一键清空整个频道的印象簿（单条删除请用 `/memo remove`）。",
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }
            const cleared = await memoService.clearMemos(key);
            await interaction.reply({
                content: cleared === 0 ? "📭 本频道印象簿本来就是空的。" : `🧹 已清空本频道全部 ${cleared} 条印象记录。`,
            });
        }
    },
};
