import { SlashCommandBuilder, InteractionContextType, MessageFlags } from "discord.js";
import { canManageChannelListening } from "../personalityFlow.js";

export const listenCommand = {
    data: new SlashCommandBuilder()
        .setName("listen")
        .setDescription("Whitelist, pause, or check passive group listening in this channel")
        .setDescriptionLocalizations({
            "zh-CN": "开白、暂停或查看本频道的群聊被动监听状态",
            "zh-TW": "開白、暫停或查看本頻道的群聊被動監聽狀態",
        })
        .setContexts(InteractionContextType.Guild)
        .addSubcommand((sub) =>
            sub
                .setName("off")
                .setDescription("Pause passive listening here (only respond when @mentioned)")
                .setDescriptionLocalizations({
                    "zh-CN": "暂停本频道被动监听（保留个性，仅主动 @ 时回复）",
                    "zh-TW": "暫停本頻道被動監聽（保留個性，僅主動 @ 時回覆）",
                })
        )
        .addSubcommand((sub) =>
            sub
                .setName("on")
                .setDescription("Whitelist this channel for passive listening (server managers only)")
                .setDescriptionLocalizations({
                    "zh-CN": "为本频道开白开启被动监听（仅服务器管理员）",
                    "zh-TW": "為本頻道開白開啟被動監聽（僅伺服器管理員）",
                })
        )
        .addSubcommand((sub) =>
            sub
                .setName("status")
                .setDescription("Show current passive listening whitelist status for this channel")
                .setDescriptionLocalizations({
                    "zh-CN": "查看本频道当前被动监听白名单状态",
                    "zh-TW": "查看本頻道目前被動監聽白名單狀態",
                })
        ),

    async execute(interaction, services) {
        const { personalityService, onPauseAmbient } = services;
        const key = `discord:${interaction.channelId}`;
        const sub = interaction.options.getSubcommand();

        if (sub === "off") {
            onPauseAmbient?.(interaction.channelId);
            const result = await personalityService.setAmbientEnabled(key, false);
            if (!result.ok) {
                await interaction.reply({
                    content: "🔒 本频道尚未开白，本来就处于仅主动 `@我` 回复的状态。",
                });
                return;
            }
            await interaction.reply({
                content: `⏸️ 已暂停本频道的被动监听（个性 **${result.title}** 已保留）。\n现在只有主动 \`@我\` 时才会回复；随时可由管理员发 \`/listen on\` 或在 \`/admin\` 后台重新开白。`,
            });
            return;
        }

        if (sub === "on") {
            if (!canManageChannelListening(interaction)) {
                await interaction.reply({
                    content: "❌ 只有拥有「管理服务器」权限的管理员才能使用 `/listen on` 给频道开白（也可在 `/admin` 后台开启）。",
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }
            const result = await personalityService.setAmbientEnabled(key, true);
            if (!result.ok) {
                await interaction.reply({
                    content: "⚠️ 本频道还没有设定个性，请先运行 `/personality` 设定个性后再开白，或直接在 `/admin` →「📢 频道与监听」添加频道白名单。",
                });
                return;
            }
            const globalNote = result.globalEnabled
                ? ""
                : "\n⚠️ 注意：管理后台（`/admin` → Settings）的全局被动监听总开关目前处于关闭状态，需在后台打开后才会生效。";
            await interaction.reply({
                content: `✅ 已将本频道加入被动监听白名单（当前个性：**${result.title}**）。${globalNote}`,
            });
            return;
        }

        // status
        const state = await personalityService.getListeningState(key);
        const lines = [
            `🎭 当前个性：${state.title ? `**${state.title}**` : "未设定（用 `/personality` 设置）"}`,
            `🛡️ 频道监听白名单：${state.configured ? (state.channelAmbientEnabled ? "✅ 已开白" : "🔒 未开白 / 已暂停") : "🔒 未开白（默认拒绝）"}`,
            `🌐 全局总开关（/admin → Settings）：${state.globalEnabled ? "✅ 开启" : "🛑 已全局暂停"}`,
            `📌 实际生效模式：${state.effectiveAmbientEnabled ? "✅ 群聊自然旁听中（可发 `/listen off` 急刹）" : "🔒 仅主动 `@我` 时回复"}`,
        ];
        await interaction.reply({ content: lines.join("\n") });
    },
};
