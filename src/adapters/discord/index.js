import { once } from "node:events";
import { Client, Events, GatewayIntentBits, Partials } from "discord.js";
import CommandHandler from "./commandHandler.js";
import { buildOnboardingPayload, findOnboardingChannel } from "./personalityFlow.js";
import { splitMessage } from "../../utils/text.js";
import { downloadBuffer } from "../../utils/download.js";
import { BILL_KEYWORDS } from "../../skills/bills/calc.js";

const SUPPORTED_ATTACHMENT = /^(image\/(jpe?g|png|gif|webp)|application\/pdf)/i;

const startsWithBillKeyword = (text) => BILL_KEYWORDS.some((keyword) => text.trim().startsWith(keyword));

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
        text: lines.join("\n"),
        images: items.flatMap((item) => item.images ?? []),
        typing: last.typing,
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

    isAmbientChannel(channelId) {
        if (!this.config.DISCORD_AMBIENT_MODE) return false;
        const allowed = this.config.DISCORD_AMBIENT_CHANNEL_IDS ?? [];
        if (allowed.length > 0 && !allowed.includes(channelId)) return false;
        // Group channels stay @mention-only until personality is confirmed and passive listening is enabled
        const ps = this.services?.personalityService;
        if (ps) {
            const check = ps.isAmbientEnabledSync ?? ps.isConfiguredSync;
            if (check && !check(`discord:${channelId}`)) return false;
        }
        return true;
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
        await this.client.login(this.config.DISCORD_TOKEN);
        await ready;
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
                const incoming = this.normalize(message);
                if (!incoming) return;
                if (!incoming.direct && listeningState && !listeningState.effectiveAmbientEnabled) return;
                this.dispatch(incoming, onMessage);
            } catch (error) {
                console.error("❌ Failed to process Discord message:", error);
            }
        });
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
            (incoming.images?.length ?? 0) > 0 ||
            startsWithBillKeyword(incoming.text ?? "")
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
    normalize(message) {
        const { config, client } = this;
        if (message.author.bot || message.system) return null;
        if (config.BLACKLISTED_CHANNEL_IDS.includes(message.channel.id)) return null;

        const isGroup = message.inGuild();
        const mentionedBot = message.mentions.has(client.user);
        const mentionedUsers = [...(message.mentions.users?.values?.() ?? [])];
        const addressedToOthers = isGroup && !mentionedBot &&
            mentionedUsers.some((user) => !user.bot && user.id !== client.user.id);

        const ambient = isGroup && this.isAmbientChannel(message.channel.id);
        const direct = !isGroup || mentionedBot || (!config.IS_MENTION_ONLY && !ambient);
        if (!direct && !ambient) return null;

        const text = message.content
            .replaceAll(new RegExp(`<@!?${client.user.id}>`, "g"), "")
            .trim();

        const images = [...message.attachments.values()]
            .filter((attachment) => SUPPORTED_ATTACHMENT.test(attachment.contentType ?? ""))
            .map((attachment) => ({
                mimeType: attachment.contentType.split(";")[0].trim().toLowerCase().replace("image/jpg", "image/jpeg"),
                load: () => downloadBuffer(attachment.url, {
                    timeout: config.IMAGE_DOWNLOAD_TIMEOUT,
                    retries: config.IMAGE_DOWNLOAD_RETRIES,
                }),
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
            text,
            images,
            typing: () => message.channel.sendTyping(),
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
