import { randomUUID } from "node:crypto";
import { GoogleGenAI } from "@google/genai";

/** Fallback when a 429 carries no retryDelay. */
const DEFAULT_COOLDOWN_MS = 60_000;
/** A per-day quota will not come back in a minute. */
const DAILY_QUOTA_COOLDOWN_MS = 60 * 60_000;
/** Invalid / revoked key: stop trying it for a while. */
const BAD_KEY_COOLDOWN_MS = 10 * 60_000;

/**
 * Stateless wrapper around the Gemini API.
 * Conversation history is owned by the caller (see core/conversationStore.js),
 * so one instance can safely serve every platform and conversation.
 *
 * Every request walks a model chain. For each model it tries the API keys in
 * order (first key first); only when every key is rate-limited or failing for
 * that model does it step down to the next model in the chain.
 */
export class GeminiService {
    /**
     * @param {object} options
     * @param {{name: string, key: string}[]} [options.apiKeys] tried in this order for every model
     * @param {string} [options.apiKey]          single key (same as apiKeys with one entry)
     * @param {string} options.model             simple-tier model when getSettings gives none
     * @param {string} [options.hardModel]       first model for hard requests
     * @param {string} [options.hardThinkingLevel] thinking level for hardModel (minimal|low|medium|high)
     * @param {string[]} [options.fallbackModels] tried in order after the tier's first model
     * @param {number} options.maxOutputTokens   used when getSettings gives no limit
     * @param {() => Promise<{model?: string, temperature?: number, maxOutputTokens?: number} | null>} [options.getSettings]
     *        read before every request, so settings edited in the admin panel apply immediately
     * @param {(attempt: object) => void} [options.onAttempt] called after every API attempt (see geminiUsage.js)
     * @param {(apiKey: string) => object} [options.createClient] for tests
     * @param {() => number} [options.now]
     * @param {Console} [options.logger]
     */
    constructor({
        apiKeys,
        apiKey,
        model,
        hardModel = null,
        hardThinkingLevel = null,
        fallbackModels = [],
        maxOutputTokens,
        getSettings = async () => null,
        onAttempt = () => {},
        createClient = defaultClient,
        now = () => Date.now(),
        logger = console,
    }) {
        const keys = apiKeys?.length ? apiKeys : [{ name: "key1", key: apiKey }];
        this.keys = keys.map(({ name, key }) => ({ name, client: createClient(key) }));
        this.model = model;
        this.hardModel = hardModel;
        this.hardThinkingLevel = hardThinkingLevel;
        this.fallbackModels = fallbackModels;
        this.maxOutputTokens = maxOutputTokens;
        this.getSettings = getSettings;
        this.onAttempt = onAttempt;
        this.now = now;
        this.logger = logger;
        // `${keyName}|${model}` (or `${keyName}|*` for a bad key) -> retry-after timestamp
        this.cooldowns = new Map();
    }

    async settings() {
        const current = (await this.getSettings()) ?? {};
        return {
            model: current.model || this.model,
            temperature: current.temperature ?? 0.9,
            maxOutputTokens: current.maxOutputTokens || this.maxOutputTokens,
        };
    }

    /** Models to try, best first, without duplicates. */
    modelChain(tier, simpleModel) {
        const first = tier === "hard" && this.hardModel ? this.hardModel : simpleModel;
        return [...new Set([first, ...this.fallbackModels].filter(Boolean))];
    }

    /**
     * @param {object} input
     * @param {string} [input.system] system prompt
     * @param {{role: "user"|"model", text: string}[]} [input.history] earlier turns, oldest first
     * @param {string} [input.text] the new user message
     * @param {{mimeType: string, data: Buffer}[]} [input.images]
     * @param {"simple"|"hard"} [input.tier] "hard" starts the chain at the hard model
     * @param {string} [input.conversation] conversation key, only recorded in the usage log
     * @returns {Promise<string>}
     */
    async generate({ system, history = [], text, images = [], tier = "simple", conversation = null }) {
        const contents = [
            ...history.map((turn) => ({ role: turn.role, parts: [{ text: turn.text }] })),
            { role: "user", parts: toParts(text, images) },
        ];

        const { model, temperature, maxOutputTokens } = await this.settings();
        const response = await this.request(this.modelChain(tier, model), (modelId) => {
            const config = { temperature, topK: 40, topP: 0.95, maxOutputTokens };
            if (modelId === this.hardModel && this.hardThinkingLevel) {
                config.thinkingConfig = { thinkingLevel: this.hardThinkingLevel.toUpperCase() };
            }
            return withSystem(modelId, system, contents, config);
        }, { tier, conversation });
        return response.text ?? "";
    }

    /**
     * Structured extraction: the model must answer with JSON matching `schema`.
     * Used for reading numbers off images, so temperature is 0.
     * Gemma models are skipped: they do not support JSON-schema output.
     * @returns {Promise<any>} the parsed JSON
     */
    async extractJson({ system, text, images = [], schema }) {
        const { model } = await this.settings();
        const chain = this.modelChain("simple", model).filter((id) => !isGemma(id));
        const contents = [{ role: "user", parts: toParts(text, images) }];
        const response = await this.request(chain, () => ({
            contents,
            config: {
                systemInstruction: system,
                temperature: 0,
                responseMimeType: "application/json",
                responseJsonSchema: schema,
            },
        }), { tier: "extract" });
        return JSON.parse(response.text ?? "null");
    }

    /**
     * Runs one generateContent call, walking models (outer) and keys (inner).
     * @param {string[]} chain
     * @param {(model: string) => {contents: object[], config: object}} build
     * @param {{tier: string, conversation?: string|null}} meta recorded with every attempt
     */
    async request(chain, build, { tier, conversation = null }) {
        const requestId = randomUUID().slice(0, 8);
        let attempt = 0;
        let lastError = null;
        const report = (fields) => {
            try {
                this.onAttempt({ requestId, tier, conversation, attempt, at: new Date(this.now()), ...fields });
            } catch (error) {
                this.logger.warn?.("⚠️ Gemini usage recording failed:", error.message);
            }
        };
        for (const model of chain) {
            const { contents, config } = build(model);
            for (const key of this.keys) {
                if (this.coolingDown(key.name, model)) continue;
                attempt++;
                const startedAt = this.now();
                try {
                    const response = await key.client.models.generateContent({ model, contents, config });
                    const usage = response.usageMetadata ?? {};
                    report({
                        model,
                        keyName: key.name,
                        outcome: "ok",
                        status: 200,
                        latencyMs: this.now() - startedAt,
                        inputTokens: usage.promptTokenCount ?? null,
                        outputTokens: usage.candidatesTokenCount ?? null,
                        thinkingTokens: usage.thoughtsTokenCount ?? null,
                    });
                    return response;
                } catch (error) {
                    lastError = error;
                    const action = classify(error);
                    report({
                        model,
                        keyName: key.name,
                        outcome: OUTCOMES[action],
                        status: error.status ?? null,
                        latencyMs: this.now() - startedAt,
                        error: String(error.message ?? error).slice(0, 200),
                    });
                    this.logger.warn?.(`⚠️ Gemini ${model} via ${key.name} failed (${error.status ?? error.name}): ${action}`);
                    if (action === "fail") throw error;
                    if (action === "next-model") break;
                    if (action === "bad-key") {
                        this.cooldowns.set(`${key.name}|*`, this.now() + BAD_KEY_COOLDOWN_MS);
                    } else {
                        this.cooldowns.set(`${key.name}|${model}`, this.now() + cooldownFor(error));
                    }
                }
            }
        }
        throw lastError ?? new Error("All Gemini keys are cooling down for every model");
    }

    /**
     * Live key state for the admin panel. Key values are never included.
     * @returns {{name: string, disabledUntil: string|null, models: {model: string, until: string}[]}[]}
     */
    keyStatus() {
        const now = this.now();
        return this.keys.map(({ name }) => {
            const models = [];
            let disabledUntil = null;
            for (const [id, until] of this.cooldowns) {
                if (until <= now) continue;
                const [keyName, model] = splitCooldownId(id);
                if (keyName !== name) continue;
                if (model === "*") disabledUntil = new Date(until).toISOString();
                else models.push({ model, until: new Date(until).toISOString() });
            }
            return { name, disabledUntil, models };
        });
    }

    coolingDown(keyName, model) {
        const now = this.now();
        return [`${keyName}|*`, `${keyName}|${model}`].some((id) => {
            const until = this.cooldowns.get(id);
            if (until === undefined) return false;
            if (until > now) return true;
            this.cooldowns.delete(id);
            return false;
        });
    }

    /**
     * Queries the Gemini API for chat-capable models available to the first API key.
     * Only invoked on demand (e.g. from /admin "拉取可用模型").
     * @returns {Promise<{id: string, displayName: string, description: string, inputTokenLimit: number|null, outputTokenLimit: number|null}[]>}
     */
    async listModels() {
        const pager = await this.keys[0].client.models.list({ config: { pageSize: 100 } });
        const models = [];
        for await (const m of pager) {
            if (!m.supportedActions?.includes("generateContent")) continue;
            const id = String(m.name ?? "").replace(/^models\//, "");
            if (!id || /(?:^|-)(?:tts|embedding|imagen|veo|robotics|computer-use)(?:-|$)/i.test(id)) continue;
            models.push({
                id,
                displayName: m.displayName || id,
                description: m.description || "",
                inputTokenLimit: m.inputTokenLimit ?? null,
                outputTokenLimit: m.outputTokenLimit ?? null,
            });
        }
        models.sort((a, b) => {
            const aGem = a.id.startsWith("gemini-") ? 0 : 1;
            const bGem = b.id.startsWith("gemini-") ? 0 : 1;
            if (aGem !== bGem) return aGem - bGem;
            return a.id.localeCompare(b.id);
        });
        return models;
    }
}

function defaultClient(apiKey) {
    // No SDK retries: on 429 we move straight to the next key instead of waiting
    return new GoogleGenAI({
        apiKey,
        httpOptions: { timeout: 30_000, retryOptions: { attempts: 1 } },
    });
}

const isGemma = (model) => /^gemma-/i.test(model);

/** Key names may not contain "|", model ids never do; split on the last one to be safe. */
function splitCooldownId(id) {
    const at = id.lastIndexOf("|");
    return [id.slice(0, at), id.slice(at + 1)];
}

/** classify() action -> outcome stored in the usage log */
const OUTCOMES = {
    "next-key": "rate_limited",
    "bad-key": "bad_key",
    "next-model": "model_unavailable",
    fail: "error",
};

/** Gemma rejects systemInstruction, so its system prompt goes in front of the first user turn. */
function withSystem(model, system, contents, config) {
    if (!system) return { contents, config };
    if (!isGemma(model)) return { contents, config: { ...config, systemInstruction: system } };
    const [first, ...rest] = contents;
    const folded = first.role === "user"
        ? { ...first, parts: [{ text: `${system}\n\n` }, ...first.parts] }
        : first;
    return {
        contents: first.role === "user" ? [folded, ...rest] : [{ role: "user", parts: [{ text: system }] }, ...contents],
        config,
    };
}

/**
 * What to do after a failed call:
 * - "next-key":   rate limit / overload for this key+model, try the next key
 * - "bad-key":    the key itself is invalid or out of credit, skip it for every model for a while
 * - "next-model": this model is unusable (unknown, unsupported, timing out) on every key
 * - "fail":       our request is wrong, retrying elsewhere will not help
 */
function classify(error) {
    const status = error?.status;
    const message = String(error?.message ?? "");
    if (status === 429 || status >= 500) return "next-key";
    // 402: the account's prepaid credits ran out
    if (status === 401 || status === 402 || status === 403) return "bad-key";
    if (status === 400 && /api key|API_KEY_INVALID|credential/i.test(message)) return "bad-key";
    if (status === 404) return "next-model";
    if (status === 400 && /not (?:found|supported)|unsupported|not enabled/i.test(message)) return "next-model";
    if (status === undefined) return "next-model"; // timeout / network
    return "fail";
}

/** Uses the server's retryDelay hint when present. */
function cooldownFor(error) {
    const message = String(error?.message ?? "");
    if (/PerDay/i.test(message)) return DAILY_QUOTA_COOLDOWN_MS;
    const match = message.match(/retryDelay"?\s*:\s*"?(\d+(?:\.\d+)?)s/);
    return match ? Math.ceil(Number(match[1]) * 1000) : DEFAULT_COOLDOWN_MS;
}

/** Text + images (or PDFs) -> Gemini parts. `images` are { mimeType, data: Buffer }. */
function toParts(text, images) {
    const parts = [];
    if (text?.trim()) parts.push({ text });
    for (const image of images) {
        parts.push({ inlineData: { mimeType: image.mimeType, data: image.data.toString("base64") } });
    }
    if (parts.length === 0) throw new Error("No content provided");
    return parts;
}
