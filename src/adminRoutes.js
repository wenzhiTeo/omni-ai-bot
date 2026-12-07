import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { summarizePromptContent } from "./services/personality.js";
import { formatBackupDate } from "./services/backup.js";

const ADMIN_PAGE = fileURLToPath(new URL("./web/admin.html", import.meta.url));

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const parseId = (raw) => {
    const id = Number(raw);
    return Number.isInteger(id) && id > 0 ? id : null;
};

const channelIdFromKey = (key) => (key?.startsWith("discord:") ? key.slice("discord:".length) : null);

const normalizeDiscordChannelKey = (raw) => {
    const cleaned = String(raw ?? "").trim().replace(/^discord:/i, "").replace(/^#/, "").trim();
    if (!/^\d{5,32}$/.test(cleaned)) return null;
    return `discord:${cleaned}`;
};

/**
 * Lightweight zero-dependency replacement for AdminJS.
 * Serves /admin (single vanilla HTML page) and /admin/api/* JSON endpoints behind `adminGuard`.
 *
 * @param {object} deps
 * @param {{ Setting, ChannelPersonality, Prompt, Message, Reminder, Bill }} deps.models
 * @param {() => Promise<object[]>} [deps.listModels] on-demand Gemini model catalog query
 * @param {{
 *   recorder: {flush: () => Promise<void>, stats: () => object},
 *   queries: {daily: (days: number) => Promise<object[]>, calls: (filters: object) => Promise<{total: number, rows: object[]}>},
 *   keyStatus: () => object[],
 *   chain?: {hardModel?: string, fallbacks?: string[]},
 * }} [deps.geminiUsage] Gemini call log and live key state
 * @param {object} [deps.whatsapp] WhatsAppAdapter instance for status / quick reconnect / re-pair
 * @param {(channelId: string) => Promise<{channelName?: string, guildName?: string}|null>} [deps.resolveChannelMeta]
 * @param {(targetPath: string) => Promise<string>} [deps.createBackup]
 * @param {(channelId: string) => void} [deps.onPauseAmbient]
 * @param {() => void} [deps.onPauseAllAmbient]
 */
export function adminRoutes({
    models,
    memoService,
    listModels,
    geminiUsage,
    whatsapp,
    resolveChannelMeta,
    createBackup,
    onPauseAmbient,
    onPauseAllAmbient,
}) {
    const { Setting, ChannelPersonality, ChannelMemo, Prompt, Message, Reminder, Bill } = models;
    const router = express.Router();

    router.get("/", (req, res) => {
        res.set("Cache-Control", "no-store").sendFile(ADMIN_PAGE);
    });

    const api = express.Router();
    api.use(express.json({ limit: "256kb" }));
    api.use((req, res, next) => {
        res.set("Cache-Control", "no-store");
        next();
    });

    // --- Available Gemini Models (on-demand query) ---
    api.get("/models", asyncRoute(async (req, res) => {
        if (!listModels) return res.status(501).json({ error: "未配置可用模型查询接口" });
        const list = await listModels();
        res.json({ models: list, fetchedAt: new Date().toISOString() });
    }));

    // --- WhatsApp Connection Control (quick reconnect & re-pair) ---
    api.get("/whatsapp", asyncRoute(async (req, res) => {
        if (!whatsapp?.getConnectionInfo) {
            return res.json({ enabled: false, connected: false, state: "disabled" });
        }
        res.json(whatsapp.getConnectionInfo());
    }));

    api.post("/whatsapp/reconnect", asyncRoute(async (req, res) => {
        if (!whatsapp?.reconnect) {
            return res.status(501).json({ error: "未启用 WhatsApp（请先在 .env 配置 WHATSAPP_PHONE）" });
        }
        const refreshVersion = req.body?.refreshVersion !== false;
        const info = await whatsapp.reconnect({ refreshVersion });
        res.json(info);
    }));

    api.post("/whatsapp/repair", asyncRoute(async (req, res) => {
        if (!whatsapp?.repair) {
            return res.status(501).json({ error: "未启用 WhatsApp（请先在 .env 配置 WHATSAPP_PHONE）" });
        }
        const phone = typeof req.body?.phone === "string" && req.body.phone.trim() ? req.body.phone.trim() : null;
        const result = await whatsapp.repair({ phone });
        res.json(result);
    }));

    // --- Database Backup Download ---
    api.get("/backup", asyncRoute(async (req, res) => {
        if (!createBackup) return res.status(501).json({ error: "未配置数据库备份接口" });
        const filename = `simple-ai-bot-${formatBackupDate(new Date())}.sqlite`;
        const tmpFile = path.join(tmpdir(), `backup-${randomUUID()}.sqlite`);
        await createBackup(tmpFile);
        res.set("Cache-Control", "no-store");
        res.download(tmpFile, filename, (err) => {
            void rm(tmpFile, { force: true }).catch(() => {});
            if (err && !res.headersSent) {
                res.status(500).json({ error: "备份下载失败" });
            }
        });
    }));

    // --- Settings (single row id = 1) ---
    api.get("/settings", asyncRoute(async (req, res) => {
        const row = await Setting.findByPk(1);
        res.json(row ?? null);
    }));

    api.put("/settings", asyncRoute(async (req, res) => {
        const row = await Setting.findByPk(1);
        if (!row) return res.status(404).json({ error: "设置记录不存在" });

        const patch = {};
        if (req.body.model_name !== undefined) patch.model_name = String(req.body.model_name).trim();
        if (req.body.temperature !== undefined) patch.temperature = Number(req.body.temperature);
        if (req.body.max_output_tokens !== undefined) patch.max_output_tokens = Number(req.body.max_output_tokens);
        if (req.body.history_limit !== undefined) patch.history_limit = Number(req.body.history_limit);
        if (req.body.ambient_listening_enabled !== undefined) {
            patch.ambient_listening_enabled = Boolean(req.body.ambient_listening_enabled);
        }
        if (req.body.bill_split !== undefined) patch.bill_split = Number(req.body.bill_split);
        if (req.body.bill_recipient !== undefined) {
            const val = String(req.body.bill_recipient ?? "").trim();
            patch.bill_recipient = val || null;
        }
        if (req.body.bill_defaults !== undefined) {
            const val = String(req.body.bill_defaults ?? "").trim();
            patch.bill_defaults = val || null;
        }
        if (req.body.alert_channel_id !== undefined) {
            const raw = String(req.body.alert_channel_id ?? "").trim().replace(/^discord:/i, "");
            if (raw && !/^\d{5,32}$/.test(raw)) {
                return res.status(400).json({ error: "告警 Discord 频道 ID 必须为纯数字（或留空关闭）" });
            }
            patch.alert_channel_id = raw || null;
        }

        await row.update(patch);
        if (patch.ambient_listening_enabled === false) onPauseAllAmbient?.();
        res.json(row);
    }));

    // --- ChannelPersonalities (per-channel Discord bindings & passive listening whitelist) ---
    api.get("/channels", asyncRoute(async (req, res) => {
        const rows = await ChannelPersonality.findAll({ order: [["updatedAt", "DESC"], ["id", "DESC"]] });
        if (!resolveChannelMeta) return res.json(rows);

        const enriched = await Promise.all(rows.map(async (row) => {
            const plain = row.toJSON();
            const channelId = channelIdFromKey(plain.conversationKey);
            if (!channelId) return plain;
            const meta = await Promise.resolve(resolveChannelMeta(channelId)).catch(() => null);
            return meta ? { ...plain, channelName: meta.channelName ?? null, guildName: meta.guildName ?? null } : plain;
        }));
        res.json(enriched);
    }));

    api.post("/channels", asyncRoute(async (req, res) => {
        const conversationKey = normalizeDiscordChannelKey(req.body.channelId ?? req.body.conversationKey);
        if (!conversationKey) {
            return res.status(400).json({ error: "请输入有效的 Discord 频道 ID（纯数字，例如 1420345550582317088）" });
        }

        const existing = await ChannelPersonality.findOne({ where: { conversationKey } });
        if (existing) {
            return res.status(409).json({ error: `频道 ${conversationKey} 已存在，请在列表中直接编辑或切换开关` });
        }

        const rawPromptId = req.body.promptId;
        const hasPromptId = rawPromptId !== undefined && rawPromptId !== null && rawPromptId !== "";
        const promptId = hasPromptId ? parseId(rawPromptId) : null;
        if (hasPromptId && !promptId) {
            return res.status(400).json({ error: "无效的个性预设 ID" });
        }

        let linked = null;
        if (promptId !== null) {
            linked = await Prompt.findByPk(promptId);
            if (!linked) return res.status(400).json({ error: `个性预设 #${promptId} 不存在` });
        }

        const title = String(req.body.title ?? linked?.title ?? "").trim();
        const systemPrompt = String(req.body.systemPrompt ?? linked?.content ?? "").trim();
        if (!title || !systemPrompt) {
            return res.status(400).json({ error: "请选择个性预设，或填写个性名称与系统提示词" });
        }

        const summary = req.body.summary !== undefined && String(req.body.summary).trim()
            ? String(req.body.summary).trim()
            : summarizePromptContent(systemPrompt);
        const ambientEnabled = req.body.ambient_enabled !== undefined ? Boolean(req.body.ambient_enabled) : true;

        if (linked?.incrementUsage) await linked.incrementUsage();
        const created = await ChannelPersonality.create({
            conversationKey,
            promptId: linked ? linked.id : null,
            title,
            summary,
            systemPrompt,
            configured: true,
            ambient_enabled: ambientEnabled,
        });
        res.status(201).json(created);
    }));

    api.put("/channels/:id", asyncRoute(async (req, res) => {
        const id = parseId(req.params.id);
        if (!id) return res.status(400).json({ error: "无效的 ID" });
        const row = await ChannelPersonality.findByPk(id);
        if (!row) return res.status(404).json({ error: "频道配置不存在" });

        const patch = {};
        if (req.body.title !== undefined) {
            const title = String(req.body.title).trim();
            if (!title) return res.status(400).json({ error: "个性名称不能为空" });
            patch.title = title;
        }
        if (req.body.summary !== undefined) patch.summary = req.body.summary === null ? null : String(req.body.summary);
        if (req.body.systemPrompt !== undefined) {
            const prompt = String(req.body.systemPrompt).trim();
            if (!prompt) return res.status(400).json({ error: "系统提示词不能为空" });
            patch.systemPrompt = prompt;
        }
        if (req.body.promptId !== undefined) {
            patch.promptId = req.body.promptId === null || req.body.promptId === "" ? null : parseId(req.body.promptId);
        }
        if (req.body.configured !== undefined) patch.configured = Boolean(req.body.configured);
        if (req.body.ambient_enabled !== undefined) patch.ambient_enabled = Boolean(req.body.ambient_enabled);

        await row.update(patch);
        if (patch.ambient_enabled === false || patch.configured === false) {
            const channelId = channelIdFromKey(row.conversationKey);
            if (channelId) onPauseAmbient?.(channelId);
        }
        res.json(row);
    }));

    api.delete("/channels/:id", asyncRoute(async (req, res) => {
        const id = parseId(req.params.id);
        if (!id) return res.status(400).json({ error: "无效的 ID" });
        const row = await ChannelPersonality.findByPk(id);
        if (!row) return res.status(404).json({ error: "频道配置不存在" });

        const channelId = channelIdFromKey(row.conversationKey);
        await row.destroy();
        if (channelId) onPauseAmbient?.(channelId);
        res.json({ deleted: true });
    }));

    // --- Prompts ---
    api.get("/prompts", asyncRoute(async (req, res) => {
        const rows = await Prompt.findAll({ order: [["is_active", "DESC"], ["usage_count", "DESC"], ["id", "ASC"]] });
        res.json(rows);
    }));

    api.post("/prompts", asyncRoute(async (req, res) => {
        const title = String(req.body.title ?? "").trim();
        const content = String(req.body.content ?? "").trim();
        if (!title || !content) return res.status(400).json({ error: "标题和提示词内容都不能为空" });

        const created = await Prompt.create({
            title,
            content,
            is_active: Boolean(req.body.is_active),
        });
        res.status(201).json(created);
    }));

    api.put("/prompts/:id", asyncRoute(async (req, res) => {
        const id = parseId(req.params.id);
        if (!id) return res.status(400).json({ error: "无效的 ID" });
        const row = await Prompt.findByPk(id);
        if (!row) return res.status(404).json({ error: "个性提示词不存在" });

        if (req.body.title !== undefined) {
            const title = String(req.body.title).trim();
            if (!title) return res.status(400).json({ error: "标题不能为空" });
            row.title = title;
        }
        if (req.body.content !== undefined) {
            const content = String(req.body.content).trim();
            if (!content) return res.status(400).json({ error: "内容不能为空" });
            row.content = content;
        }
        if (req.body.is_active !== undefined) row.is_active = Boolean(req.body.is_active);

        await row.save();
        res.json(row);
    }));

    api.delete("/prompts/:id", asyncRoute(async (req, res) => {
        const id = parseId(req.params.id);
        if (!id) return res.status(400).json({ error: "无效的 ID" });
        const row = await Prompt.findByPk(id);
        if (!row) return res.status(404).json({ error: "个性提示词不存在" });

        await row.destroy();
        res.json({ deleted: true });
    }));

    // --- Gemini usage (live key state + persisted call log) ---
    const requireUsage = (res) => {
        if (geminiUsage) return true;
        res.status(501).json({ error: "未配置 Gemini 调用记录" });
        return false;
    };
    const queryText = (value, max = 64) => (typeof value === "string" ? value.trim().slice(0, max) : "");

    api.get("/gemini/usage", asyncRoute(async (req, res) => {
        if (!requireUsage(res)) return;
        const days = Math.min(365, Math.max(1, Number(req.query.days) || 7));
        // Write queued attempts first so the page shows calls from the last few seconds too
        await geminiUsage.recorder.flush();
        const [daily, settings] = await Promise.all([geminiUsage.queries.daily(days), Setting.current()]);
        res.json({
            days,
            daily,
            keys: geminiUsage.keyStatus(),
            recorder: geminiUsage.recorder.stats(),
            chain: {
                simpleModel: settings?.model ?? null,
                hardModel: geminiUsage.chain?.hardModel ?? null,
                fallbacks: geminiUsage.chain?.fallbacks ?? [],
            },
        });
    }));

    api.get("/gemini/calls", asyncRoute(async (req, res) => {
        if (!requireUsage(res)) return;
        await geminiUsage.recorder.flush();
        const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
        const offset = Math.max(0, Number(req.query.offset) || 0);
        const result = await geminiUsage.queries.calls({
            limit,
            offset,
            failuresOnly: req.query.failuresOnly === "1" || req.query.failuresOnly === "true",
            model: queryText(req.query.model),
            keyName: queryText(req.query.key),
            requestId: queryText(req.query.requestId, 16),
        });
        res.json({ limit, offset, ...result });
    }));

    // --- Messages ---
    api.get("/messages", asyncRoute(async (req, res) => {
        const conversationKey = typeof req.query.conversationKey === "string" ? req.query.conversationKey.trim() : "";
        const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
        const offset = Math.max(0, Number(req.query.offset) || 0);
        const where = conversationKey ? { conversationKey } : {};

        const [{ count, rows }, allKeys] = await Promise.all([
            Message.findAndCountAll({ where, order: [["id", "DESC"]], limit, offset }),
            Message.findAll({
                attributes: [
                    "conversationKey",
                    [Message.sequelize.fn("COUNT", Message.sequelize.col("id")), "count"],
                ],
                group: ["conversationKey"],
                order: [["conversationKey", "ASC"]],
                raw: true,
            }),
        ]);

        res.json({
            total: count,
            limit,
            offset,
            conversations: allKeys.map((item) => ({ key: item.conversationKey, count: Number(item.count) })),
            rows,
        });
    }));

    api.delete("/messages", asyncRoute(async (req, res) => {
        const conversationKey = typeof req.query.conversationKey === "string" ? req.query.conversationKey.trim() : "";
        if (!conversationKey) return res.status(400).json({ error: "必须指定要清空的 conversationKey" });
        const deleted = await Message.destroy({ where: { conversationKey } });
        res.json({ deleted });
    }));

    api.delete("/messages/:id", asyncRoute(async (req, res) => {
        const id = parseId(req.params.id);
        if (!id) return res.status(400).json({ error: "无效的 ID" });
        const deleted = await Message.destroy({ where: { id } });
        if (!deleted) return res.status(404).json({ error: "消息不存在" });
        res.json({ deleted: true });
    }));

    // --- Reminders ---
    api.get("/reminders", asyncRoute(async (req, res) => {
        const rows = await Reminder.findAll({ order: [["dueAt", "ASC"], ["id", "ASC"]] });
        res.json(rows);
    }));

    api.delete("/reminders/:id", asyncRoute(async (req, res) => {
        const id = parseId(req.params.id);
        if (!id) return res.status(400).json({ error: "无效的 ID" });
        const deleted = await Reminder.destroy({ where: { id } });
        if (!deleted) return res.status(404).json({ error: "提醒不存在" });
        res.json({ deleted: true });
    }));

    // --- ChannelMemos (per-channel Discord member impressions & inside jokes) ---
    api.get("/memos", asyncRoute(async (req, res) => {
        if (!ChannelMemo) return res.json({ conversations: [], rows: [] });
        const conversationKey = typeof req.query.conversationKey === "string" ? req.query.conversationKey.trim() : "";
        const where = conversationKey ? { conversationKey } : {};
        const [rows, grouped] = await Promise.all([
            ChannelMemo.findAll({ where, order: [["id", "DESC"]] }),
            ChannelMemo.findAll({
                attributes: [
                    "conversationKey",
                    [ChannelMemo.sequelize.fn("COUNT", ChannelMemo.sequelize.col("id")), "count"],
                ],
                group: ["conversationKey"],
                order: [["conversationKey", "ASC"]],
                raw: true,
            }),
        ]);

        const metaCache = new Map();
        const resolveMeta = async (key) => {
            if (!resolveChannelMeta) return null;
            const channelId = channelIdFromKey(key);
            if (!channelId) return null;
            if (!metaCache.has(channelId)) {
                metaCache.set(channelId, await Promise.resolve(resolveChannelMeta(channelId)).catch(() => null));
            }
            return metaCache.get(channelId);
        };

        const enrichedRows = await Promise.all(rows.map(async (row) => {
            const plain = row.toJSON();
            const meta = await resolveMeta(plain.conversationKey);
            return meta ? { ...plain, channelName: meta.channelName ?? null, guildName: meta.guildName ?? null } : plain;
        }));

        res.json({
            conversations: grouped.map((g) => ({ key: g.conversationKey, count: Number(g.count) })),
            rows: enrichedRows,
        });
    }));

    api.post("/memos", asyncRoute(async (req, res) => {
        if (!ChannelMemo) return res.status(501).json({ error: "未初始化 ChannelMemo 模型" });
        const conversationKey = normalizeDiscordChannelKey(req.body.channelId ?? req.body.conversationKey);
        if (!conversationKey) {
            return res.status(400).json({ error: "请输入有效的 Discord 频道 ID（纯数字）" });
        }
        const content = String(req.body.content ?? "").replace(/\s+/g, " ").trim().slice(0, 240);
        if (!content) return res.status(400).json({ error: "印象或群梗内容不能为空" });
        const targetUserName = String(req.body.targetUserName ?? "").replace(/\s+/g, " ").trim().slice(0, 60) || null;

        const created = await ChannelMemo.create({
            conversationKey,
            targetUserName,
            content,
            authorName: "admin",
        });
        memoService?.invalidate?.(conversationKey);
        res.status(201).json(created);
    }));

    api.delete("/memos/:id", asyncRoute(async (req, res) => {
        if (!ChannelMemo) return res.status(501).json({ error: "未初始化 ChannelMemo 模型" });
        const id = parseId(req.params.id);
        if (!id) return res.status(400).json({ error: "无效的 ID" });
        const row = await ChannelMemo.findByPk(id);
        if (!row) return res.status(404).json({ error: "印象记录不存在" });
        const key = row.conversationKey;
        await row.destroy();
        memoService?.invalidate?.(key);
        res.json({ deleted: true });
    }));

    // --- Bills (legacy read/delete API kept for backward compatibility) ---
    api.get("/bills", asyncRoute(async (req, res) => {
        const rows = await Bill.findAll({ order: [["createdAt", "DESC"], ["id", "DESC"]] });
        res.json(rows);
    }));

    api.delete("/bills/:id", asyncRoute(async (req, res) => {
        const id = parseId(req.params.id);
        if (!id) return res.status(400).json({ error: "无效的 ID" });
        const deleted = await Bill.destroy({ where: { id } });
        if (!deleted) return res.status(404).json({ error: "账单不存在" });
        res.json({ deleted: true });
    }));

    // Validation & unexpected errors -> JSON
    api.use((error, req, res, next) => {
        if (error?.name === "SequelizeValidationError" || error?.name === "SequelizeUniqueConstraintError") {
            const msg = error.errors?.map((e) => e.message).join("；") || error.message;
            return res.status(400).json({ error: msg });
        }
        if (error?.type === "entity.parse.failed") {
            return res.status(400).json({ error: "JSON 格式错误" });
        }
        console.error("❌ Admin API error:", error);
        return res.status(500).json({ error: error?.message || "服务器内部错误" });
    });

    router.use("/api", api);

    // Redirect legacy /admin/resources/* bookmarks to /admin
    router.get("*", (req, res) => {
        res.redirect("/admin");
    });

    return router;
}
