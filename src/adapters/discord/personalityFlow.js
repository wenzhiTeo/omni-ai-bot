import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    MessageFlags,
    ModalBuilder,
    PermissionsBitField,
    TextInputBuilder,
    TextInputStyle,
} from "discord.js";
import { summarizePromptContent } from "../../services/personality.js";

export const PERSONA_PREFIX = "persona:";
const MODAL_CREATE_ID = "persona:modal:create";
const MODAL_TWEAK_ID = "persona:modal:tweak";

const truncate = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** Only guild managers (ManageGuild) can whitelist a channel for passive listening from Discord. */
export function canManageChannelListening(interaction) {
    return Boolean(interaction.memberPermissions?.has?.(PermissionsBitField.Flags.ManageGuild));
}

function buildWhitelistButtonRow() {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId("persona:ambient:on")
            .setLabel("🔓 开启被动监听（管理员开白）")
            .setStyle(ButtonStyle.Primary),
    );
}

/**
 * Builds the onboarding / personality picker embed + buttons (Top 3 presets + Custom).
 */
export function buildOnboardingPayload({ presets = [], current = null } = {}) {
    const top = presets.slice(0, 3);
    const isAmbientOn = Boolean(current?.ambientEnabled);
    const ambientStatus = current
        ? (isAmbientOn ? "被动监听：✅ 已开白" : "被动监听：🔒 未开白（仅主动 @ 触发）")
        : "";
    const intro = current
        ? `当前本频道个性：**${current.title}**（${ambientStatus}）。\n你可以随时切换预设、重新定制灵魂、暂停/开白被动监听，或重置个性：`
        : "嗨！初次来到这个频道，请先帮我设定一下个性吧 👇\n所有频道默认**不开启被动监听**（仅在明确 `@我` 时回复）；设定个性后，需由管理员用 `/listen on` 或在 `/admin` 开白才会开启群聊自动旁听。";

    const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle(current ? "🎭 更改频道机器人个性" : "🎭 欢迎！先为我设定一个个性")
        .setDescription(intro);

    if (top.length > 0) {
        embed.addFields(
            top.map((preset, index) => ({
                name: `${index + 1}. ${truncate(preset.title, 60)}`,
                value: summarizePromptContent(preset.content, 110) || "—",
            })),
        );
    }

    embed.setFooter({ text: "随时可用 /personality 改个性；管理员可用 /listen on 开白（或 /admin 管理），/listen off 可急刹" });

    const components = [];
    if (top.length > 0) {
        const presetRow = new ActionRowBuilder().addComponents(
            top.map((preset, index) =>
                new ButtonBuilder()
                    .setCustomId(`persona:preset:${preset.id}`)
                    .setLabel(`${index + 1}. ${truncate(preset.title, 26)}`)
                    .setStyle(ButtonStyle.Primary)
            ),
        );
        components.push(presetRow);
    }

    const actionRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId("persona:custom")
            .setLabel("✨ 自定义个性")
            .setStyle(ButtonStyle.Success),
    );
    if (current) {
        actionRow.addComponents(
            new ButtonBuilder()
                .setCustomId(isAmbientOn ? "persona:ambient:off" : "persona:ambient:on")
                .setLabel(isAmbientOn ? "⏸️ 暂停被动监听" : "🔓 开启被动监听（管理员）")
                .setStyle(isAmbientOn ? ButtonStyle.Secondary : ButtonStyle.Primary),
            new ButtonBuilder()
                .setCustomId("persona:reset")
                .setLabel("🗑️ 重置个性")
                .setStyle(ButtonStyle.Danger),
        );
    }
    components.push(actionRow);

    return { embeds: [embed], components };
}

/**
 * Builds the custom soul confirmation preview card (short summary + sample greeting + Confirm/Tweak/Back/Cancel).
 */
export function buildDraftPayload(draft) {
    const embed = new EmbedBuilder()
        .setColor(0x2ecc71)
        .setTitle(`✨ 灵魂探索预览：${truncate(draft.title, 80)}`)
        .setDescription(truncate(draft.summary, 3500))
        .addFields({
            name: "💬 上线打招呼示例",
            value: truncate(draft.greeting || "—", 1000),
        })
        .setFooter({ text: "确认后将保存本频道个性并同步到 /admin（默认仍不开被动监听，需管理员开白）" });

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("persona:confirm").setLabel("✅ 确认启用").setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId("persona:tweak").setLabel("✏️ 补充调整").setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId("persona:back").setLabel("🔄 重选预设").setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId("persona:cancel").setLabel("❌ 取消").setStyle(ButtonStyle.Danger),
    );

    return { embeds: [embed], components: [row] };
}

export function buildCustomModal() {
    const input = new TextInputBuilder()
        .setCustomId("idea")
        .setLabel("你希望我是什么样的个性？")
        .setPlaceholder("例如：一只表面毒舌但很关心人的黑猫，说话简短爱接梗，聊正事又很靠谱")
        .setStyle(TextInputStyle.Paragraph)
        .setMinLength(2)
        .setMaxLength(500)
        .setRequired(true);

    return new ModalBuilder()
        .setCustomId(MODAL_CREATE_ID)
        .setTitle("✨ 自定义机器人个性")
        .addComponents(new ActionRowBuilder().addComponents(input));
}

export function buildTweakModal(draft) {
    const input = new TextInputBuilder()
        .setCustomId("feedback")
        .setLabel(`想怎么调整「${truncate(draft.title, 20)}」？`)
        .setPlaceholder("例如：再温柔一点、少用颜文字、回复更简短、喜欢用粤语词")
        .setStyle(TextInputStyle.Paragraph)
        .setMinLength(2)
        .setMaxLength(400)
        .setRequired(true);

    return new ModalBuilder()
        .setCustomId(MODAL_TWEAK_ID)
        .setTitle("✏️ 调整个性设定")
        .addComponents(new ActionRowBuilder().addComponents(input));
}

/** Finds the best writable text channel when the bot first joins a guild. */
export function findOnboardingChannel(guild) {
    const me = guild.members?.me;
    const canSend = (channel) => {
        if (!channel?.isTextBased?.() || channel.isThread?.()) return false;
        if (!me || !channel.permissionsFor) return true;
        const perms = channel.permissionsFor(me);
        return Boolean(
            perms?.has(PermissionsBitField.Flags.ViewChannel) &&
            perms?.has(PermissionsBitField.Flags.SendMessages)
        );
    };

    if (canSend(guild.systemChannel)) return guild.systemChannel;
    const channels = [...(guild.channels?.cache?.values?.() ?? [])];
    return channels.find(canSend) ?? null;
}

/**
 * Handles all `persona:*` button clicks and modal submissions.
 * @returns {Promise<boolean>} true when this handler claimed the interaction
 */
export async function handlePersonalityInteraction(interaction, services) {
    const customId = interaction.customId ?? "";
    if (!customId.startsWith(PERSONA_PREFIX)) return false;

    const { personalityService, ai } = services;
    if (!personalityService) {
        await interaction.reply({ content: "❌ 个性服务未初始化。" });
        return true;
    }

    const key = `discord:${interaction.channelId}`;

    // 1. Preset button clicked
    if (interaction.isButton?.() && customId.startsWith("persona:preset:")) {
        const promptId = Number(customId.slice("persona:preset:".length));
        await interaction.deferUpdate();
        try {
            const activated = await personalityService.activatePreset(key, promptId);
            const listenNote = activated.ambientEnabled
                ? "本频道被动监听保持开启状态（随时可用 `/listen off` 暂停或 `/personality` 更换）。"
                : "本频道目前默认**未开启被动监听**（仅 `@我` 时按此个性回复）。如需开启免 `@` 群聊旁听，请由管理员点击下方按钮开白、发送 `/listen on`，或在 `/admin` 后台开启。";
            const doneEmbed = new EmbedBuilder()
                .setColor(0x0ca30c)
                .setTitle(`✅ 已设定个性：${truncate(activated.title, 80)}`)
                .setDescription(`${activated.summary}\n\n${listenNote}`);
            await interaction.editReply({
                embeds: [doneEmbed],
                components: activated.ambientEnabled ? [] : [buildWhitelistButtonRow()],
            });

            let greeting = `嗨！我现在切换成「${activated.title}」啦，可以开始聊天了～`;
            if (ai?.generate) {
                try {
                    const generated = (await ai.generate({
                        system: activated.systemPrompt,
                        text: "你刚刚被选定为这个群聊频道的个性，请用一两句符合人设的话自然地跟大家打个招呼。",
                    })).trim();
                    if (generated) greeting = generated;
                } catch {
                    // Fall back to static greeting if model hiccups
                }
            }
            await interaction.followUp({ content: greeting });
        } catch (error) {
            await interaction.followUp({ content: `❌ 启用预设失败：${error.message}` });
        }
        return true;
    }

    // 2. Open custom personality modal
    if (interaction.isButton?.() && customId === "persona:custom") {
        await interaction.showModal(buildCustomModal());
        return true;
    }

    // 3. Open tweak modal for current draft
    if (interaction.isButton?.() && customId === "persona:tweak") {
        const draft = personalityService.getDraft(key);
        if (!draft) {
            await interaction.reply({ content: "⚠️ 这份个性草稿已过期，请用 `/personality` 重新定制。" });
            return true;
        }
        await interaction.showModal(buildTweakModal(draft));
        return true;
    }

    // 4. Confirm custom draft
    if (interaction.isButton?.() && customId === "persona:confirm") {
        await interaction.deferUpdate();
        const confirmed = await personalityService.confirmCustomDraft(key);
        if (!confirmed) {
            await interaction.editReply({
                content: "⚠️ 这份个性草稿已过期，请运行 `/personality` 重新设置。",
                embeds: [],
                components: [],
            });
            return true;
        }
        const { draft, ambientEnabled } = confirmed;
        const listenNote = ambientEnabled
            ? "已同步保存到管理后台 Prompts，本频道被动监听保持开启状态！"
            : "已同步保存到管理后台 Prompts。本频道目前默认**未开启被动监听**（仅 `@我` 时按此个性回复）；如需开启免 `@` 群聊旁听，请由管理员点击下方按钮开白、发送 `/listen on`，或在 `/admin` 后台开启。";
        const doneEmbed = new EmbedBuilder()
            .setColor(0x0ca30c)
            .setTitle(`✅ 已确认并设定个性：${truncate(draft.title, 80)}`)
            .setDescription(`${truncate(draft.summary, 3500)}\n\n${listenNote}`);
        await interaction.editReply({
            embeds: [doneEmbed],
            components: ambientEnabled ? [] : [buildWhitelistButtonRow()],
        });
        await interaction.followUp({ content: draft.greeting });
        return true;
    }

    // 5. Back to Top 3 preset picker
    if (interaction.isButton?.() && customId === "persona:back") {
        await interaction.deferUpdate();
        personalityService.clearDraft(key);
        const [presets, current] = await Promise.all([
            personalityService.getTopPresets(3),
            personalityService.getChannelPersonality(key),
        ]);
        await interaction.editReply(buildOnboardingPayload({ presets, current }));
        return true;
    }

    // 6. Cancel custom draft without changing active state
    if (interaction.isButton?.() && customId === "persona:cancel") {
        await interaction.deferUpdate();
        personalityService.clearDraft(key);
        const configured = personalityService.isConfiguredSync(key);
        await interaction.editReply({
            content: configured
                ? "已取消本次修改，继续保持当前个性。随时可用 `/personality` 重新设置。"
                : "已取消个性设定（本频道目前仍保持仅 `@我` 时回复，随时可用 `/personality` 重新设置）。",
            embeds: [],
            components: [],
        });
        return true;
    }

    // 7. Pause (anyone) / whitelist (admin only) passive listening without wiping the channel personality
    if (interaction.isButton?.() && (customId === "persona:ambient:off" || customId === "persona:ambient:on")) {
        const enable = customId === "persona:ambient:on";
        if (enable && !canManageChannelListening(interaction)) {
            await interaction.reply({
                content: "❌ 只有拥有「管理服务器」权限的管理员才能开启频道被动监听（开白），也可由管理员在 `/admin` 后台开启。",
                flags: MessageFlags.Ephemeral,
            });
            return true;
        }
        await interaction.deferUpdate();
        if (!enable) services.onPauseAmbient?.(interaction.channelId);
        const result = await personalityService.setAmbientEnabled(key, enable);
        if (!result.ok) {
            await interaction.editReply({
                content: "⚠️ 本频道还没有设定个性，请先挑选预设或自定义个性。",
                embeds: [],
                components: [],
            });
            return true;
        }
        const message = enable
            ? `✅ 已将本频道加入被动监听白名单（个性：**${result.title}**）。${result.globalEnabled ? "" : "\n⚠️ 管理后台总开关目前关闭，需在 `/admin` → Settings 打开后生效。"}`
            : `⏸️ 已暂停本频道的被动监听（个性 **${result.title}** 已保留，现在仅主动 \`@我\` 时回复）。随时可由管理员用 \`/listen on\` 或在管理后台重新开白。`;
        await interaction.editReply({ content: message, embeds: [], components: [] });
        return true;
    }

    // 8. Reset channel back to unconfigured (default-deny, @mention-only)
    if (interaction.isButton?.() && customId === "persona:reset") {
        await interaction.deferUpdate();
        services.onPauseAmbient?.(interaction.channelId);
        await personalityService.clearChannel(key);
        await interaction.editReply({
            content: "🗑️ 已重置本频道个性并移出被动监听白名单，恢复为仅 `@我` 时回复。随时可用 `/personality` 重新设定。",
            embeds: [],
            components: [],
        });
        return true;
    }

    // 8. Custom idea modal submitted -> explore soul via AI
    if (interaction.isModalSubmit?.() && customId === MODAL_CREATE_ID) {
        const idea = interaction.fields.getTextInputValue("idea").trim();
        await interaction.deferReply();
        try {
            const draft = await personalityService.exploreSoul(idea);
            personalityService.saveDraft(key, draft);
            await interaction.editReply(buildDraftPayload(draft));
        } catch (error) {
            await interaction.editReply({
                content: `❌ 生成个性失败：${error.message}\n请再试一次，或运行 \`/personality\` 选择预设。`,
            });
        }
        return true;
    }

    // 9. Tweak modal submitted -> refine soul via AI
    if (interaction.isModalSubmit?.() && customId === MODAL_TWEAK_ID) {
        const feedback = interaction.fields.getTextInputValue("feedback").trim();
        const previousDraft = personalityService.getDraft(key);
        if (!previousDraft) {
            await interaction.reply({ content: "⚠️ 原草稿已过期，请用 `/personality` 重新定制。" });
            return true;
        }
        await interaction.deferReply();
        try {
            const refined = await personalityService.exploreSoul(previousDraft.idea, { previousDraft, feedback });
            personalityService.saveDraft(key, refined);
            await interaction.editReply(buildDraftPayload(refined));
        } catch (error) {
            await interaction.editReply({
                content: `❌ 调整个性失败：${error.message}\n原草稿仍在，你可以再试一次或直接确认。`,
            });
        }
        return true;
    }

    return false;
}
