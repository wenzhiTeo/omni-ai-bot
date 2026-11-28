import { fileURLToPath } from "node:url";
import express from "express";

const ADMIN_PAGE = fileURLToPath(new URL("./web/admin.html", import.meta.url));

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const parseId = (raw) => {
    const id = Number(raw);
    return Number.isInteger(id) && id > 0 ? id : null;
};

const channelIdFromKey = (key) => (key?.startsWith("discord:") ? key.slice("discord:".length) : null);

/**
 * Lightweight zero-dependency replacement for AdminJS.
 * Serves /admin (single vanilla HTML page) and /admin/api/* JSON endpoints behind `adminGuard`.
 *
 * @param {object} deps
 * @param {{ Setting, ChannelPersonality, Prompt, Message, Reminder, Bill }} deps.models
 * @param {() => Promise<object[]>} [deps.listModels] on-demand Gemini model catalog query
 * @param {(channelId: string) => void} [deps.onPauseAmbient]
 * @param {() => void} [deps.onPauseAllAmbient]
 */
export function adminRoutes({ models, listModels, onPauseAmbient, onPauseAllAmbient }) {
    const { Setting, ChannelPersonality, Prompt, Message, Reminder, Bill } = models;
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

        await row.update(patch);
        if (patch.ambient_listening_enabled === false) onPauseAllAmbient?.();
        res.json(row);
    }));

    // --- ChannelPersonalities (per-channel Discord bindings & ambient brake) ---
    api.get("/channels", asyncRoute(async (req, res) => {
        const rows = await ChannelPersonality.findAll({ order: [["updatedAt", "DESC"], ["id", "DESC"]] });
        res.json(rows);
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

    // --- Bills ---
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
