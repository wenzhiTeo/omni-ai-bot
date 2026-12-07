import { once } from "node:events";
import { Client, Events, GatewayIntentBits, Partials } from "discord.js";
import CommandHandler from "./commandHandler.js";
import { buildOnboardingPayload, findOnboardingChannel } from "./personalityFlow.js";
import { splitMessage } from "../../utils/text.js";
import { AttachmentTooLargeError, DEFAULT_MAX_BYTES, downloadBuffer } from "../../utils/download.js";

const SUPPORTED_ATTACHMENT = /^(image\/(jpe?g|png|gif|webp)|application\/pdf)/i;

/**
 * Merges a burst of rapid messages from one channel into a single IncomingMessage,
 * combining text lines and all image/PDF attachments in order.
 */
export function mergeDiscordBatch(items) {
    if (items.length === 1) return items[0];

    const last = items.at(-1);
    const direct = items.some((item) => item.direct);
    const directItem = [...items].reverse().find((item) => item.direct) ?? last;
    const distinctUsers = new Set(items.map((item) => item.userId));
    const multiSpeaker = last.isGroup && distinctUsers.size > 1;

    const lines = items
        .map((item) => {
            const text = item.text?.trim() ?? "";
            if (!text) return "";
            return multiSpeaker && item.userName ? `${item.userName}: ${text}` : text;
        })
        .filter(Boolean);

    return {
        platform: last.platform,
        conversationId: last.conversationId,
        userId: directItem.userId,
        userName: directItem.userName,
        isGroup: last.isGroup,
        direct,
        addressedToOthers: !direct && items.every((item) => item.addressedToOthers),
        prefixedText: multiSpeaker,
        replyTo: directItem.replyTo ?? items.find((item) => item.replyTo)?.replyTo ?? null,
        text: lines.join("\n"),
        images: items.flatMap((item) => item.images ?? []),
        typing: last.typing,
        react: directItem.react ?? last.react,
        reply: last.reply,
    };
}

/**
 * Everything Discord-specific lives in this folder.
 *
 * Adapter contract (the same for every platform):
 *   name                          unique platform name
 *   start(onMessage)              connect and call onMessage(IncomingMessage) for each user message
 *   send(conversationId, text)    post a message that is not a reply (reminders, announcements)
 *   mention(userId)               platform syntax for pinging a user
 */
export class DiscordAdapter {
    name = "discord";

    constructor({ config, services }) {
        this.config = config;
        this.services = services;
        this.pendingBatches = new Map();
        this.lastError = null;
        this.client = new Client({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.DirectMessages,
                GatewayIntentBits.MessageContent,
                GatewayIntentBits.GuildMembers,
            ],
            partials: [Partials.Channel],
        });
    }

    /** True while logged in to Discord (shown on the /status page). */
    get connected() {
        return this.client.isReady();
    }

    /** Short non-sensitive reason shown on /status when Discord failed to start or is offline. */
    getStatusSummary() {
        return this.connected ? null : (this.lastError ?? null);
    }

    /** Resolves human-readable Discord channel & guild names for the /admin channels panel. */
    async resolveChannelMeta(channelId) {
        if (!channelId || !this.connected) return null;
        try {
            const channel = this.client.channels?.cache?.get?.(channelId)
                ?? await this.client.channels?.fetch?.(channelId).catch(() => null);
            if (!channel) return null;
            return {
                channelName: channel.name ?? null,
                guildName: channel.guild?.name ?? null,
            };
        } catch {
            return null;
        }
    }

    isAmbientChannel(channelId) {
        // Default-deny: group channels stay @mention-only unless explicitly whitelisted
        // in the database (configured personality + ambient_enabled = true) and global switch is on.
        const ps = this.services?.personalityService;
        if (!ps) return false;
        const check = ps.isAmbientEnabledSync ?? ps.isConfiguredSync;
        return Boolean(check && check(`discord:${channelId}`));
    }

    /** Immediately drops any queued debounce burst for a channel (e.g. when pausing passive listening). */
    cancelPending(channelId) {
        const batch = this.pendingBatches.get(channelId);
        if (!batch) return;
        if (batch.timer) clearTimeout(batch.timer);
        this.pendingBatches.delete(channelId);
    }

    /** Immediately drops all queued debounce bursts across every channel (global emergency brake). */
    cancelAllPending() {
        for (const batch of this.pendingBatches.values()) {
            if (batch.timer) clearTimeout(batch.timer);
        }
        this.pendingBatches.clear();
    }

    /** Cleanly disconnects from Discord during shutdown. */
    stop() {
        this.cancelAllPending();
        this.client.destroy();
    }

    /** Sends the personality selection card into a Discord channel. */
    async sendOnboarding(channelId) {
        const personalityService = this.services?.personalityService;
        if (!personalityService) return;
        const channel = await this.client.channels.fetch(channelId);
        if (!channel?.isTextBased?.()) return;
        const key = `discord:${channelId}`;
        const [presets, current] = await Promise.all([
            personalityService.getTopPresets(3),
            personalityService.getChannelPersonality(key),
        ]);
        await channel.send(buildOnboardingPayload({ presets, current }));
    }

    /** Resolves once the bot is logged in and ready. */
    async start(onMessage) {
        const ready = once(this.client, Events.ClientReady);
        try {
            await this.client.login(this.config.DISCORD_TOKEN);
            await ready;
            this.lastError = null;
        } catch (error) {
            this.lastError = error?.message ?? String(error);
            throw error;
        }
        console.log(`✅ Discord bot ready: ${this.client.user.tag}`);

        const commandHandler = new CommandHandler(this.client, this.config.DISCORD_TOKEN);
        commandHandler.setupListeners(this.services);
        await commandHandler.registerCommands().catch(() => {});

        this.client.on(Events.GuildCreate, async (guild) => {
            const personalityService = this.services?.personalityService;
            if (!personalityService) return;
            const channel = findOnboardingChannel(guild);
            if (!channel || personalityService.isConfiguredSync(`discord:${channel.id}`)) return;
            await this.sendOnboarding(channel.id).catch((error) => {
                console.error("❌ Failed to send guild onboarding prompt:", error.message);
            });
        });

        this.client.on(Events.MessageCreate, async (message) => {
            try {
                let listeningState = null;
                if (message.inGuild?.() && !message.author?.bot && !message.system && this.services?.personalityService?.getListeningState) {
                    // Sync live DB toggles so edits made in /admin take effect immediately without restart
                    listeningState = await this.services.personalityService.getListeningState(`discord:${message.channel.id}`);
                }
                const referencedMessage = await this.resolveReferencedMessage(message);
                const incoming = this.normalize(message, { referencedMessage });
                if (!incoming) return;
                if (!incoming.direct && listeningState && !listeningState.effectiveAmbientEnabled) return;
                this.dispatch(incoming, onMessage);
            } catch (error) {
                console.error("❌ Failed to process Discord message:", error);
            }
        });
    }

    /** Resolves a replied-to Discord message from cache first, falling back to fetchReference when needed. */
    async resolveReferencedMessage(message) {
        if (!message || message.author?.bot || message.system) return null;
        if (this.config.BLACKLISTED_CHANNEL_IDS.includes(message.channel?.id)) return null;
        const refId = message.reference?.messageId;
        if (!refId) return message.referencedMessage ?? null;
        const cached = message.referencedMessage ?? message.channel?.messages?.cache?.get?.(refId);
        if (cached) return cached;

        // Skip network fetch in non-ambient guild channels when clearly replying to another human without @bot
        const isGroup = Boolean(message.inGuild?.());
        const botId = this.client?.user?.id;
        const mentionedBot = Boolean(botId && message.mentions?.has?.(this.client.user));
        const repliedUser = message.mentions?.repliedUser;
        const ambient = isGroup && this.isAmbientChannel(message.channel?.id);
        if (isGroup && !mentionedBot && !ambient && repliedUser && repliedUser.id !== botId) {
            return null;
        }

        if (typeof message.fetchReference === "function") {
            return await message.fetchReference().catch(() => null);
        }
        return null;
    }

    /**
     * Dispatches an IncomingMessage to `onMessage`, debouncing rapid bursts and multi-photo
     * uploads into one combined turn. Direct plain-text mentions are delivered immediately.
     */
    dispatch(incoming, onMessage) {
        const debounceMs = this.config.DISCORD_DEBOUNCE_MS ?? 0;
        const channelId = incoming.conversationId;
        const existing = this.pendingBatches.get(channelId);
        const shouldDebounce = debounceMs > 0 && (
            Boolean(existing) ||
            !incoming.direct ||
            (incoming.images?.length ?? 0) > 0
        );

        if (!shouldDebounce) {
            onMessage(incoming);
            return;
        }

        const batch = existing ?? { items: [], timer: null };
        batch.items.push(incoming);
        if (batch.timer) clearTimeout(batch.timer);
        batch.timer = setTimeout(() => {
            this.pendingBatches.delete(channelId);
            onMessage(mergeDiscordBatch(batch.items));
        }, debounceMs);
        batch.timer.unref?.();
        this.pendingBatches.set(channelId, batch);
    }

    /** Discord message -> IncomingMessage (see core/router.js), or null to ignore it. */
    normalize(message, { referencedMessage = null } = {}) {
        const { config, client } = this;
        if (message.author.bot || message.system) return null;
        if (config.BLACKLISTED_CHANNEL_IDS.includes(message.channel.id)) return null;

        const refId = message.reference?.messageId;
        const ref = referencedMessage ?? message.referencedMessage ?? (refId ? message.channel?.messages?.cache?.get?.(refId) : null) ?? null;
        const repliedToBot = Boolean(ref?.author?.id && ref.author.id === client.user?.id);

        const isGroup = message.inGuild();
        const mentionedBot = message.mentions.has(client.user);
        const mentionedUsers = [...(message.mentions.users?.values?.() ?? [])];
        const addressedToOthers = isGroup && !mentionedBot && !repliedToBot &&
            mentionedUsers.some((user) => !user.bot && user.id !== client.user.id);

        const ambient = isGroup && this.isAmbientChannel(message.channel.id);
        const direct = !isGroup || mentionedBot || repliedToBot || (!config.IS_MENTION_ONLY && !ambient);
        if (!direct && !ambient) return null;

        const stripBotMention = (raw) => String(raw ?? "").replaceAll(new RegExp(`<@!?${client.user.id}>`, "g"), "").trim();
        const text = stripBotMention(message.content);

        let replyTo = null;
        if (ref) {
            const refText = stripBotMention(ref.content);
            const hasAttachments = Boolean((ref.attachments?.size ?? 0) > 0);
            if (refText || hasAttachments) {
                replyTo = {
                    userName: ref.member?.displayName ?? ref.author?.displayName ?? ref.author?.username ?? "群友",
                    text: refText,
                    hasAttachments,
                    isSelf: repliedToBot,
                };
            }
        }

        const maxBytes = config.MAX_ATTACHMENT_BYTES ?? DEFAULT_MAX_BYTES;
        const images = [...message.attachments.values()]
            .filter((attachment) => SUPPORTED_ATTACHMENT.test(attachment.contentType ?? ""))
            .map((attachment) => ({
                mimeType: attachment.contentType.split(";")[0].trim().toLowerCase().replace("image/jpg", "image/jpeg"),
                load: () => {
                    if (maxBytes > 0 && Number.isFinite(attachment.size) && attachment.size > maxBytes) {
                        return Promise.reject(new AttachmentTooLargeError(maxBytes, attachment.size));
                    }
                    return downloadBuffer(attachment.url, {
                        timeout: config.IMAGE_DOWNLOAD_TIMEOUT,
                        retries: config.IMAGE_DOWNLOAD_RETRIES,
                        maxBytes,
                    });
                },
            }));

        if (!text && images.length === 0) return null;

        return {
            platform: this.name,
            conversationId: message.channel.id,
            userId: message.author.id,
            userName: message.member?.displayName ?? message.author.username,
            isGroup,
            direct,
            addressedToOthers,
            replyTo,
            text,
            images,
            typing: () => message.channel.sendTyping(),
            react: (emoji) => Promise.resolve(message.react?.(emoji)).catch(() => {}),
            reply: (content) => this.reply(message, content),
        };
    }

    async reply(message, content) {
        const [first, ...rest] = splitMessage(content, this.config.MAX_MESSAGE_LENGTH);
        if (!first) return;
        await message.reply({ content: first, allowedMentions: { repliedUser: false } });
        for (const chunk of rest) await message.channel.send(chunk);
    }

    async send(conversationId, content) {
        const channel = await this.client.channels.fetch(conversationId);
        for (const chunk of splitMessage(content, this.config.MAX_MESSAGE_LENGTH)) {
            await channel.send(chunk);
        }
    }

    mention(userId) {
        return `<@${userId}>`;
    }
}
