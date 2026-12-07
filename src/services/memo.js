export const MAX_MEMOS_PER_CHANNEL = 30;
export const MAX_MEMO_LENGTH = 240;

function sanitizeLine(value, maxLen = MAX_MEMO_LENGTH) {
    return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

/**
 * Per-channel member impressions and inside-joke memos for Discord group chats.
 * Caches formatted prompt blocks in memory so normal messages incur zero extra DB queries once warm.
 *
 * @param {object} deps
 * @param {import("sequelize").ModelStatic<any>} deps.ChannelMemo
 * @param {number} [deps.maxPerChannel]
 */
export function createMemoService({ ChannelMemo, maxPerChannel = MAX_MEMOS_PER_CHANNEL }) {
    const promptCache = new Map();

    function invalidate(conversationKey) {
        if (conversationKey) promptCache.delete(conversationKey);
        else promptCache.clear();
    }

    async function listMemos(conversationKey, { targetUserId = null } = {}) {
        const where = { conversationKey };
        if (targetUserId) where.targetUserId = String(targetUserId);
        return await ChannelMemo.findAll({
            where,
            order: [["id", "ASC"]],
        });
    }

    async function addMemo({ conversationKey, targetUserId = null, targetUserName = null, content, authorName = null }) {
        const cleanContent = sanitizeLine(content, MAX_MEMO_LENGTH);
        if (!cleanContent) {
            throw new Error("印象/梗内容不能为空");
        }

        const count = await ChannelMemo.count({ where: { conversationKey } });
        if (count >= maxPerChannel) {
            throw new Error(`本频道印象簿已达上限（${maxPerChannel} 条），请先用 \`/memo remove\` 删除旧条目`);
        }

        const row = await ChannelMemo.create({
            conversationKey,
            targetUserId: targetUserId ? String(targetUserId) : null,
            targetUserName: targetUserName ? sanitizeLine(targetUserName, 60) : null,
            content: cleanContent,
            authorName: authorName ? sanitizeLine(authorName, 60) : null,
        });
        invalidate(conversationKey);
        return row;
    }

    async function removeMemo(conversationKey, id) {
        const numericId = Number(id);
        if (!Number.isInteger(numericId) || numericId <= 0) return null;

        let target = await ChannelMemo.findOne({ where: { id: numericId, conversationKey } });
        if (!target) {
            // Also accept 1-based list position if no exact primary key matched in this channel
            const all = await listMemos(conversationKey);
            if (numericId <= all.length) target = all[numericId - 1];
        }
        if (!target) return null;

        await target.destroy();
        invalidate(conversationKey);
        return target;
    }

    async function removeMemoById(id) {
        const row = await ChannelMemo.findByPk(Number(id));
        if (!row) return null;
        const key = row.conversationKey;
        await row.destroy();
        invalidate(key);
        return row;
    }

    async function clearMemos(conversationKey) {
        const deleted = await ChannelMemo.destroy({ where: { conversationKey } });
        invalidate(conversationKey);
        return deleted;
    }

    async function getPromptBlock(conversationKey) {
        if (!conversationKey?.startsWith("discord:")) return "";
        if (promptCache.has(conversationKey)) return promptCache.get(conversationKey);

        const rows = await listMemos(conversationKey);
        if (rows.length === 0) {
            promptCache.set(conversationKey, "");
            return "";
        }

        const lines = rows.map((row) => {
            const label = row.targetUserName ? `群友「${row.targetUserName}」` : "[本群梗]";
            return `- ${label}：${row.content}`;
        });
        const block = [
            "【本频道群友印象与群内梗（聊天互动时自然参考，契合时用来接梗，不要生硬逐条背诵）】",
            ...lines,
        ].join("\n");

        promptCache.set(conversationKey, block);
        return block;
    }

    return {
        listMemos,
        addMemo,
        removeMemo,
        removeMemoById,
        clearMemos,
        getPromptBlock,
        invalidate,
    };
}
