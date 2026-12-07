import { isHardRequest } from "../services/difficulty.js";

/**
 * Platform-independent message handling.
 *
 * Every adapter turns its native event into an IncomingMessage and hands it to
 * router.handle(). Nothing in here may touch a platform SDK.
 *
 * @typedef {object} IncomingImage
 * @property {string} mimeType
 * @property {() => Promise<Buffer>} load  downloads the image (adapter knows how to authenticate)
 *
 * @typedef {object} ReplyContext
 * @property {string} [userName]
 * @property {string} [text]
 * @property {boolean} [hasAttachments]
 * @property {boolean} [isSelf]
 *
 * @typedef {object} IncomingMessage
 * @property {string} platform        adapter name, e.g. "discord"
 * @property {string} conversationId  channel / chat id on that platform
 * @property {string} userId
 * @property {string} [userName]
 * @property {boolean} [isGroup]      several people share this conversation
 * @property {boolean} [direct]       false for unsolicited ambient group chatter (defaults to true)
 * @property {boolean} [addressedToOthers] true when explicitly mentioning other members without the bot
 * @property {boolean} [prefixedText] true when `text` already carries speaker prefixes
 * @property {ReplyContext | null} [replyTo] quoted / replied-to message metadata
 * @property {string} [text]
 * @property {IncomingImage[]} [images]
 * @property {(text: string, opts?: { raw?: boolean }) => Promise<unknown>} reply
 * @property {(emoji: string) => Promise<unknown>} [react]
 * @property {() => Promise<unknown>} [typing]
 */

const ERROR_REPLIES = [
    "呜呜，现在有点呆萌，想不出来说什么了啦... 🥺",
    "抱歉，我的大脑暂时短路了一下 🤖💭",
    "哎呀，遇到了一点小问题，请稍后再试试吧~ 😅",
];

const IMAGE_FAILED_REPLY = "图片没能下载下来，可以再发一次吗？🥺";
const IMAGE_TOO_LARGE_REPLY = "附件太大啦（超过大小限制），可以压缩后再发吗？🥺";
const UNCONFIGURED_TIP = "\n\n_💡 本频道尚未设定我的个性，目前只在 `@我` 时回复；发送 `/personality` 可挑选或定制个性（如需开启免 `@` 旁听，需由管理员再发 `/listen on` 或在 `/admin` 开白）。_";

const AMBIENT_GUIDANCE = [
    "你现在在一个群聊频道里，这条最新消息没有专门 @ 你。",
    "请像群里的普通真人朋友一样自然决定怎么互动（三选一）：",
    "- 搭话：如果大家在聊适合你接梗、吐槽、回答或关心的话题（或刚才正在和你连续聊天），就简短自然地回复（保持你原本的个性，不要长篇大论；想顺手给原消息点表情可在开头加 [REACT:😂]）。",
    "- 只点表情：如果这句话好笑、离谱或值得表态，但没必要专门打字插话，请只回复 [REACT:😂]（可换成 💀 👀 👍 🔥 ❤️ 🤔 🫡 等单个契合的 Emoji，不刷屏又有活人感）。",
    "- 保持安静：如果大家只是在互相交代私事、闲聊无关内容、或没什么需要你接话的，请只回复 [SKIP]（不要带其他任何文字）。",
].join("\n");

const isSkipReply = (text) => /^\[?SKIP\]?$/i.test(text.replace(/[。.!！\s]/g, ""));
const REACT_TAG_RE = /\[REACT:\s*([^\]]+?)\s*\]/gi;

/**
 * Extracts `[SKIP]` and `[REACT:emoji]` directives from a model response.
 * Returns clean user-facing `text` with directive tags stripped.
 */
export function parseModelDirectives(rawAnswer) {
    const raw = String(rawAnswer ?? "").trim();
    if (!raw) return { skip: false, reactions: [], text: "" };
    if (isSkipReply(raw)) return { skip: true, reactions: [], text: "" };

    const reactions = [];
    const stripped = raw.replace(REACT_TAG_RE, (_, token) => {
        const emoji = token.trim();
        if (emoji && emoji.length <= 16 && !/\s/.test(emoji) && reactions.length < 2 && !reactions.includes(emoji)) {
            reactions.push(emoji);
        }
        return "";
    }).trim();

    if (stripped && isSkipReply(stripped) && reactions.length === 0) {
        return { skip: true, reactions: [], text: "" };
    }
    return { skip: false, reactions, text: stripped };
}

function formatReplyQuote(replyTo) {
    if (!replyTo) return "";
    const snippet = String(replyTo.text ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
    const body = snippet || (replyTo.hasAttachments ? "[图片/附件]" : "");
    if (!body) return "";
    const speaker = replyTo.isSelf ? "你之前的发言" : (replyTo.userName || "群友");
    return `「回复 ${speaker}: "${body}"」`;
}

/**
 * A skill gets first look at each message, before AI chat.
 * @typedef {object} Skill
 * @property {string} name
 * @property {(message: IncomingMessage, ctx: { key: string }) => Promise<boolean | "silent">} handle
 *           resolve true when handled (counted in stats), "silent" to quietly drop without counting, or false to pass through
 */

/**
 * @param {object} options
 * @param {(key: string) => Promise<string>} options.getSystemPrompt
 * @param {(key: string) => boolean | Promise<boolean>} [options.isPersonalityConfigured]
 * @param {(key: string) => boolean | Promise<boolean>} [options.canListenAmbient]
 * @param {() => Promise<{historyLimit?: number} | null>} [options.getSettings]
 *        read on every message; historyLimit overrides the store's default
 * @param {Skill[]} [options.skills]
 * @param {{ maxBuffer?: number, activeWindowMs?: number, cooldownMs?: number }} [options.ambient]
 * @param {() => number} [options.now]
 */
export function createRouter({
    ai,
    store,
    getSystemPrompt,
    isPersonalityConfigured = () => true,
    canListenAmbient = (key) => isPersonalityConfigured(key),
    getSettings = async () => null,
    skills = [],
    ambient = {},
    now = () => Date.now(),
    logger = console,
}) {
    const maxBuffer = ambient.maxBuffer ?? 15;
    const activeWindowMs = ambient.activeWindowMs ?? 120_000;
    const cooldownMs = ambient.cooldownMs ?? 90_000;

    // One message at a time per conversation, so history stays in order.
    const queues = new Map();
    // In-memory passive group context (zero disk I/O, never downloads images).
    const ambientBuffers = new Map();
    const lastActiveAt = new Map();
    const lastAmbientReplyAt = new Map();
    // Since this process started, shown on the /status page
    const stats = { handled: 0, failed: 0, lastError: null };

    function bufferAmbient(key, message, text, extraSuffix = "") {
        const count = message.images?.length ?? 0;
        const marker = count > 1 ? `[${count}张图片]` : count === 1 ? "[图片]" : "";
        const raw = [text, marker, extraSuffix].filter(Boolean).join(" ");
        if (!raw) return;
        const line = message.isGroup && !message.prefixedText && message.userName
            ? `${message.userName}: ${raw}`
            : raw;
        const list = ambientBuffers.get(key) ?? [];
        list.push(line);
        if (list.length > maxBuffer) list.splice(0, list.length - maxBuffer);
        ambientBuffers.set(key, list);
    }

    function enqueue(key, task) {
        const previous = queues.get(key) ?? Promise.resolve();
        const next = previous.then(task, task);
        queues.set(key, next);
        next.finally(() => {
            if (queues.get(key) === next) queues.delete(key);
        });
        return next;
    }

    async function process(message, key) {
        for (const skill of skills) {
            const outcome = await skill.handle(message, { key });
            if (outcome) return outcome !== "silent";
        }

        const isDirect = message.direct !== false;
        const text = message.text?.trim() ?? "";
        const ts = now();
        const inActiveWindow = lastActiveAt.has(key) && ts - lastActiveAt.get(key) <= activeWindowMs;

        if (!isDirect) {
            // Defense in depth: never passively listen or reply when paused or unconfigured
            if (!(await canListenAmbient(key))) return false;
            if (message.addressedToOthers) {
                bufferAmbient(key, message, text);
                return false;
            }
            const inCooldown = lastAmbientReplyAt.has(key) && ts - lastAmbientReplyAt.get(key) < cooldownMs;
            if (!inActiveWindow && inCooldown) {
                bufferAmbient(key, message, text);
                return false;
            }
        }

        const configured = Boolean(await isPersonalityConfigured(key));

        if (isDirect) await message.typing?.().catch(() => {});

        const images = [];
        let oversizedCount = 0;
        for (const image of message.images ?? []) {
            try {
                images.push({ mimeType: image.mimeType, data: await image.load() });
            } catch (error) {
                if (error?.code === "ATTACHMENT_TOO_LARGE") oversizedCount++;
                logger.error("❌ Image download failed:", error.message);
            }
        }

        if (!text && images.length === 0) {
            if (isDirect && message.images?.length) {
                await message.reply(oversizedCount === message.images.length ? IMAGE_TOO_LARGE_REPLY : IMAGE_FAILED_REPLY);
            }
            return isDirect && Boolean(message.images?.length);
        }

        const quote = formatReplyQuote(message.replyTo);
        const speakerLine = message.isGroup && text && message.userName && !message.prefixedText
            ? `${message.userName}: ${text}`
            : text;
        const userText = [quote, speakerLine].filter(Boolean).join("\n");

        const buffered = ambientBuffers.get(key) ?? [];
        const promptText = buffered.length
            ? `（以下是频道里刚才的群聊上下文，你当时没有打字发言）：\n${buffered.join("\n")}\n\n（最新消息）：\n${userText}`
            : userText;

        const [baseSystem, settings] = await Promise.all([getSystemPrompt(key), getSettings()]);
        const system = isDirect
            ? baseSystem
            : [baseSystem, AMBIENT_GUIDANCE].filter(Boolean).join("\n\n");
        const history = await store.history(key, settings?.historyLimit);

        // Unsolicited group chatter always stays on the cheap model
        const tier = isDirect && isHardRequest(text) ? "hard" : "simple";
        const rawAnswer = (await ai.generate({ system, history, text: promptText, images, tier, conversation: key })).trim();
        if (!rawAnswer) throw new Error("Model returned an empty response");

        const { skip, reactions, text: answer } = parseModelDirectives(rawAnswer);

        if (!isDirect && skip) {
            bufferAmbient(key, message, text);
            return false;
        }

        for (const emoji of reactions) {
            await Promise.resolve(message.react?.(emoji)).catch(() => {});
        }

        // Reaction-only response (no text reply needed)
        if (!answer) {
            if (reactions.length === 0) return false;
            if (!isDirect) {
                bufferAmbient(key, message, text, `[你点了表情 ${reactions.join("")}]`);
                lastAmbientReplyAt.set(key, now());
                return true;
            }
            if (!message.react) {
                await message.reply(reactions.join(" "));
            }
            lastActiveAt.set(key, now());
            return true;
        }

        ambientBuffers.delete(key);

        // Images are not kept in history, only a marker that one was sent.
        const imageMarker = images.length > 1 ? `[${images.length}张图片]` : images.length === 1 ? "[图片]" : "";
        const turnText = [userText, imageMarker].filter(Boolean).join(" ");
        const historyText = buffered.length ? `${buffered.join("\n")}\n${turnText}` : turnText;
        await store.append(key, historyText, answer);
        const outgoing = message.isGroup && !configured ? `${answer}${UNCONFIGURED_TIP}` : answer;
        await message.reply(outgoing);

        const repliedAt = now();
        if (isDirect || inActiveWindow) lastActiveAt.set(key, repliedAt);
        else lastAmbientReplyAt.set(key, repliedAt);
        return true;
    }

    return {
        /** @param {IncomingMessage} message */
        handle(message) {
            const key = `${message.platform}:${message.conversationId}`;
            return enqueue(key, async () => {
                try {
                    const handled = await process(message, key);
                    if (handled) stats.handled++;
                } catch (error) {
                    stats.failed++;
                    stats.lastError = { at: new Date().toISOString(), message: errorSummary(error) };
                    logger.error("❌ Message handling failed:", error);
                    if (message.direct !== false) {
                        const fallback = ERROR_REPLIES[Math.floor(Math.random() * ERROR_REPLIES.length)];
                        await message.reply(fallback).catch(() => {});
                    }
                }
            });
        },

        /** @returns {{handled: number, failed: number, lastError: {at: string, message: string} | null}} */
        stats() {
            return { ...stats };
        },

        /** Clears buffered passive context and active window for a channel (e.g. when pausing ambient listening). */
        clearAmbientBuffer(key) {
            ambientBuffers.delete(key);
            lastActiveAt.delete(key);
        },

        /** Clears buffered passive context and active windows across all channels (global brake). */
        clearAllAmbientBuffers() {
            ambientBuffers.clear();
            lastActiveAt.clear();
        },
    };
}

/**
 * One readable line for an error. Gemini SDK errors carry the API's JSON body as their
 * message; pull the human part out of it ("API key not valid...", "model not found...").
 */
export function errorSummary(error) {
    const text = String(error?.message ?? error);
    try {
        // The JSON body is either the whole message or follows a "got status: 400 ..." prefix
        const parsed = JSON.parse(text.slice(Math.max(0, text.indexOf("{"))));
        if (parsed?.error?.message) return `${parsed.error.code ?? ""} ${parsed.error.message}`.trim().slice(0, 300);
    } catch {
        // not JSON
    }
    return text.slice(0, 300);
}
