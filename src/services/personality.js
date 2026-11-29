/**
 * Per-channel personality management and AI-assisted "soul exploration".
 *
 * Passive group listening on Discord is default-deny: every channel starts @mention-only.
 * Setting a channel personality via /personality binds the persona while keeping passive
 * listening off until an admin explicitly whitelists the channel (/listen on or /admin).
 * WhatsApp is unaffected and keeps using the global active Prompt.
 */

const DRAFT_TTL_MS = 60 * 60 * 1000;

const SOUL_EXPLORE_SYSTEM = `You are a character designer crafting a soul and system prompt for a Discord group chat AI bot.
Match the language the user wrote in (Chinese if they wrote Chinese, English if English, or mixed if mixed).
Given the user's idea (and optional tweak feedback), flesh out a vivid, memorable, natural group-chat personality:
- title: a short catchy persona name (at most 24 characters)
- summary: a concise, friendly 3-4 bullet summary for the user to confirm (core vibe, speaking style, quirks, group-chat behavior)
- greeting: one short in-character hello message (1-2 sentences) the bot will say once activated
- systemPrompt: a rich, ready-to-use system prompt defining the character's voice, mindset, quirks, conversational brevity in group chats, and healthy boundaries (stay helpful, never cruel or offensive).`;

const SOUL_SCHEMA = {
    type: "object",
    properties: {
        title: { type: "string" },
        summary: { type: "string" },
        greeting: { type: "string" },
        systemPrompt: { type: "string" },
    },
    required: ["title", "summary", "greeting", "systemPrompt"],
};

/**
 * @param {object} deps
 * @param {{ extractJson: Function }} deps.ai
 * @param {import("sequelize").ModelStatic<any>} deps.Prompt
 * @param {import("sequelize").ModelStatic<any>} deps.ChannelPersonality
 * @param {import("sequelize").ModelStatic<any>} [deps.Setting]
 * @param {string} deps.defaultPrompt  neutral fallback when a Discord channel is not configured yet
 * @param {() => number} [deps.now]
 */
export function createPersonalityService({
    ai,
    Prompt,
    ChannelPersonality,
    Setting = null,
    defaultPrompt = "你是一个友好、简洁、乐于助人的 AI 助手。",
    now = () => Date.now(),
}) {
    const configuredKeys = new Set();
    const ambientEnabledKeys = new Set();
    const drafts = new Map();
    let globalAmbientEnabled = true;

    /** Load all already-confirmed channels and global switch into the fast sync cache on startup. */
    async function hydrate() {
        configuredKeys.clear();
        ambientEnabledKeys.clear();
        const [globalOn, rows] = await Promise.all([
            Setting?.isAmbientListeningEnabled ? Setting.isAmbientListeningEnabled() : true,
            ChannelPersonality.findAll({
                where: { configured: true },
                attributes: ["conversationKey", "ambient_enabled"],
            }),
        ]);
        globalAmbientEnabled = Boolean(globalOn);
        for (const row of rows) {
            configuredKeys.add(row.conversationKey);
            if (row.ambient_enabled) ambientEnabledKeys.add(row.conversationKey);
        }
    }

    /** Fast O(1) check used by synchronous helpers. */
    function isConfiguredSync(conversationKey) {
        return configuredKeys.has(conversationKey);
    }

    /** Fast O(1) check for effective passive listening (live DB check runs in getListeningState/canListenAmbient). */
    function isAmbientEnabledSync(conversationKey) {
        return globalAmbientEnabled && configuredKeys.has(conversationKey) && ambientEnabledKeys.has(conversationKey);
    }

    /**
     * Live DB check combining global /admin switch (settings.ambient_listening_enabled)
     * and per-channel whitelist (channel_personalities.configured & ambient_enabled).
     * Edits made in /admin or via Discord /listen take effect immediately on the next message.
     */
    async function getListeningState(conversationKey) {
        const [globalEnabled, row] = await Promise.all([
            Setting?.isAmbientListeningEnabled ? Setting.isAmbientListeningEnabled() : true,
            ChannelPersonality.findOne({ where: { conversationKey } }),
        ]);

        globalAmbientEnabled = Boolean(globalEnabled);
        const configured = Boolean(row?.configured);
        const channelAmbientEnabled = configured && Boolean(row.ambient_enabled);

        if (configured) configuredKeys.add(conversationKey);
        else configuredKeys.delete(conversationKey);
        if (channelAmbientEnabled) ambientEnabledKeys.add(conversationKey);
        else ambientEnabledKeys.delete(conversationKey);

        return {
            globalEnabled: globalAmbientEnabled,
            configured,
            channelAmbientEnabled,
            effectiveAmbientEnabled: Boolean(globalAmbientEnabled && channelAmbientEnabled),
            title: configured ? row.title : null,
        };
    }

    async function canListenAmbient(conversationKey) {
        return (await getListeningState(conversationKey)).effectiveAmbientEnabled;
    }

    /** Whitelist (enable) or pause passive listening for a single channel while preserving its personality. */
    async function setAmbientEnabled(conversationKey, enabled) {
        const row = await ChannelPersonality.findOne({ where: { conversationKey, configured: true } });
        if (!row) return { ok: false, reason: "unconfigured" };

        const value = Boolean(enabled);
        await row.update({ ambient_enabled: value });
        configuredKeys.add(conversationKey);
        if (value) ambientEnabledKeys.add(conversationKey);
        else ambientEnabledKeys.delete(conversationKey);

        const globalEnabled = Setting?.isAmbientListeningEnabled ? await Setting.isAmbientListeningEnabled() : true;
        globalAmbientEnabled = Boolean(globalEnabled);
        return { ok: true, title: row.title, channelAmbientEnabled: value, globalEnabled: globalAmbientEnabled };
    }

    async function getTopPresets(limit = 3) {
        return await Prompt.topPresets(limit);
    }

    async function getChannelPersonality(conversationKey) {
        const row = await ChannelPersonality.findOne({ where: { conversationKey, configured: true } });
        if (!row) {
            configuredKeys.delete(conversationKey);
            ambientEnabledKeys.delete(conversationKey);
            return null;
        }
        const ambientEnabled = Boolean(row.ambient_enabled);
        configuredKeys.add(conversationKey);
        if (ambientEnabled) ambientEnabledKeys.add(conversationKey);
        else ambientEnabledKeys.delete(conversationKey);

        const linked = row.promptId ? await Prompt.findByPk(row.promptId) : null;
        return {
            conversationKey: row.conversationKey,
            promptId: linked ? linked.id : row.promptId,
            title: linked ? linked.title : row.title,
            summary: row.summary,
            systemPrompt: linked ? linked.content : row.systemPrompt,
            configured: true,
            ambientEnabled,
        };
    }

    /**
     * Resolves the system prompt for a conversation.
     * - Discord guild channels use their confirmed channel personality, or `defaultPrompt` when unconfigured.
     * - Other platforms (e.g. WhatsApp) keep using the global active Prompt untouched.
     */
    async function getSystemPrompt(conversationKey) {
        if (conversationKey?.startsWith("discord:")) {
            const channel = await getChannelPersonality(conversationKey);
            if (channel) {
                configuredKeys.add(conversationKey);
                return channel.systemPrompt;
            }
            return defaultPrompt;
        }
        return (await Prompt.getActive())?.content ?? defaultPrompt;
    }

    /** Expand a brief user idea (or refine an existing draft with feedback) via Gemini. */
    async function exploreSoul(userIdea, { previousDraft = null, feedback = "" } = {}) {
        const idea = String(userIdea ?? "").trim();
        if (!idea && !previousDraft) throw new Error("Personality description is empty");

        const userText = previousDraft
            ? [
                `Original user idea:\n${previousDraft.idea}`,
                `Previous draft:\nTitle: ${previousDraft.title}\nSummary:\n${previousDraft.summary}\nSystem Prompt:\n${previousDraft.systemPrompt}`,
                `User requested adjustments:\n${String(feedback).trim()}`,
                "Please update the soul (title, summary, greeting, systemPrompt) to apply these adjustments.",
            ].join("\n\n")
            : `User's expected AI personality:\n${idea}`;

        const result = await ai.extractJson({
            system: SOUL_EXPLORE_SYSTEM,
            text: userText,
            schema: SOUL_SCHEMA,
        });

        const title = String(result?.title ?? "").trim().slice(0, 60);
        const summary = String(result?.summary ?? "").trim();
        const greeting = String(result?.greeting ?? "").trim();
        const systemPrompt = String(result?.systemPrompt ?? "").trim();
        if (!title || !summary || !systemPrompt) {
            throw new Error("Model returned an incomplete personality draft");
        }

        return {
            idea: previousDraft ? previousDraft.idea : idea,
            title,
            summary,
            greeting: greeting || `嗨，我是 ${title}，很高兴加入聊天！`,
            systemPrompt,
        };
    }

    function saveDraft(conversationKey, draft) {
        const entry = { ...draft, updatedAt: now() };
        drafts.set(conversationKey, entry);
        return entry;
    }

    function getDraft(conversationKey) {
        const draft = drafts.get(conversationKey);
        if (!draft) return null;
        if (now() - draft.updatedAt > DRAFT_TTL_MS) {
            drafts.delete(conversationKey);
            return null;
        }
        return draft;
    }

    function clearDraft(conversationKey) {
        drafts.delete(conversationKey);
    }

    async function upsertBinding(conversationKey, { promptId, title, summary, systemPrompt }) {
        const existing = await ChannelPersonality.findOne({ where: { conversationKey } });
        // Default-deny: new channels stay off passive listening until explicitly whitelisted.
        // Changing persona on an already-whitelisted channel keeps its whitelist status intact.
        const ambientEnabled = Boolean(existing?.ambient_enabled);
        if (existing) {
            await existing.update({ promptId, title, summary, systemPrompt, configured: true, ambient_enabled: ambientEnabled });
        } else {
            await ChannelPersonality.create({
                conversationKey,
                promptId,
                title,
                summary,
                systemPrompt,
                configured: true,
                ambient_enabled: false,
            });
        }
        configuredKeys.add(conversationKey);
        if (ambientEnabled) ambientEnabledKeys.add(conversationKey);
        else ambientEnabledKeys.delete(conversationKey);
        drafts.delete(conversationKey);
        return ambientEnabled;
    }

    /** Bind one of the existing Prompt presets to a channel (preserves whitelist state; new channels stay off). */
    async function activatePreset(conversationKey, promptId) {
        const prompt = await Prompt.findByPk(promptId);
        if (!prompt) throw new Error(`Preset prompt #${promptId} not found`);

        await prompt.incrementUsage();
        const summary = summarizePromptContent(prompt.content);
        const ambientEnabled = await upsertBinding(conversationKey, {
            promptId: prompt.id,
            title: prompt.title,
            summary,
            systemPrompt: prompt.content,
        });
        return { prompt, title: prompt.title, summary, systemPrompt: prompt.content, ambientEnabled };
    }

    /** Persist the pending custom draft into `prompts` (for /admin) and bind it to the channel. */
    async function confirmCustomDraft(conversationKey) {
        const draft = getDraft(conversationKey);
        if (!draft) return null;

        // Saved with is_active: false so WhatsApp's global active Prompt is never overwritten.
        const prompt = await Prompt.create({
            title: draft.title,
            content: draft.systemPrompt,
            is_active: false,
            usage_count: 1,
        });

        const ambientEnabled = await upsertBinding(conversationKey, {
            promptId: prompt.id,
            title: draft.title,
            summary: draft.summary,
            systemPrompt: draft.systemPrompt,
        });
        return { prompt, draft, ambientEnabled };
    }

    /** Clear a channel's personality binding, returning it to @mention-only mode. */
    async function clearChannel(conversationKey) {
        await ChannelPersonality.destroy({ where: { conversationKey } });
        configuredKeys.delete(conversationKey);
        ambientEnabledKeys.delete(conversationKey);
        drafts.delete(conversationKey);
    }

    return {
        hydrate,
        isConfiguredSync,
        isAmbientEnabledSync,
        getListeningState,
        canListenAmbient,
        setAmbientEnabled,
        getTopPresets,
        getChannelPersonality,
        getSystemPrompt,
        exploreSoul,
        saveDraft,
        getDraft,
        clearDraft,
        activatePreset,
        confirmCustomDraft,
        clearChannel,
    };
}

/** First 1-2 sentences / 120 chars of a prompt, for preset previews. */
export function summarizePromptContent(content, maxLen = 120) {
    const clean = String(content ?? "").replace(/\s+/g, " ").trim();
    return clean.length <= maxLen ? clean : clean.slice(0, maxLen - 1) + "…";
}
