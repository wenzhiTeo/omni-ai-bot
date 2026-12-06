import { Op } from "sequelize";

const DAY_MS = 24 * 60 * 60 * 1000;

/** YYYY-MM-DD in the process timezone (TZ). */
const dayFormatter = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" });
export const localDay = (date) => dayFormatter.format(date);

/**
 * Persists Gemini attempts for /admin, without letting the log grow without limit
 * on a small server:
 * - Writes are batched: attempts wait in memory and are written every `flushIntervalMs`
 *   in one transaction, not one INSERT per API call.
 * - The in-memory queue holds at most `maxBuffer` per-call rows; past that, rows are
 *   dropped (and counted) but the daily totals still count them.
 * - gemini_calls (per call) keeps `retentionDays` days and at most `maxRows` rows;
 *   the oldest rows go first. SQLite reuses the freed pages, so the file stops growing.
 * - gemini_usage_daily (one row per day x model x key x tier) keeps `dailyRetentionDays`.
 *
 * @param {object} deps
 * @param {import("sequelize").Sequelize} deps.sequelize
 * @param {object} deps.GeminiCall
 * @param {object} deps.GeminiUsageDaily
 */
export function createGeminiUsageRecorder({
    sequelize,
    GeminiCall,
    GeminiUsageDaily,
    retentionDays = 14,
    maxRows = 50_000,
    dailyRetentionDays = 365,
    flushIntervalMs = 30_000,
    maxBuffer = 1000,
    now = () => Date.now(),
    logger = console,
}) {
    let calls = [];
    let daily = new Map();
    let dropped = 0;
    let timer = null;
    let flushing = null;
    let lastFlushAt = null;
    let lastError = null;

    /** @param {object} a an attempt reported by GeminiService */
    function record(a) {
        if (calls.length < maxBuffer) {
            calls.push({
                request_id: a.requestId,
                tier: a.tier,
                attempt: a.attempt,
                model: a.model,
                key_name: a.keyName,
                outcome: a.outcome,
                status: a.status ?? null,
                latency_ms: Math.max(0, Math.round(a.latencyMs ?? 0)),
                input_tokens: a.inputTokens ?? null,
                output_tokens: a.outputTokens ?? null,
                thinking_tokens: a.thinkingTokens ?? null,
                error: a.error ? String(a.error).slice(0, 200) : null,
                conversation: a.conversation ? String(a.conversation).slice(0, 96) : null,
                createdAt: a.at ?? new Date(now()),
            });
        } else {
            dropped++;
        }

        const day = localDay(a.at ?? new Date(now()));
        const id = [day, a.model, a.keyName, a.tier].join("|");
        const row = daily.get(id) ?? {
            day, model: a.model, key_name: a.keyName, tier: a.tier,
            calls: 0, ok: 0, rate_limited: 0, failed: 0, fallback_ok: 0,
            input_tokens: 0, output_tokens: 0, thinking_tokens: 0, latency_ms: 0,
        };
        row.calls++;
        if (a.outcome === "ok") {
            row.ok++;
            if (a.attempt > 1) row.fallback_ok++;
        } else if (a.outcome === "rate_limited") {
            row.rate_limited++;
        } else {
            row.failed++;
        }
        row.input_tokens += a.inputTokens ?? 0;
        row.output_tokens += a.outputTokens ?? 0;
        row.thinking_tokens += a.thinkingTokens ?? 0;
        row.latency_ms += Math.max(0, Math.round(a.latencyMs ?? 0));
        daily.set(id, row);
    }

    async function writeBatch(batch, totals) {
        const updatedAt = new Date(now());
        await sequelize.transaction(async (transaction) => {
            if (batch.length) await GeminiCall.bulkCreate(batch, { transaction, validate: false });
            for (const row of totals) {
                await sequelize.query(
                    `INSERT INTO gemini_usage_daily
                        (day, model, key_name, tier, calls, ok, rate_limited, failed, fallback_ok,
                         input_tokens, output_tokens, thinking_tokens, latency_ms, updatedAt)
                     VALUES (:day, :model, :key_name, :tier, :calls, :ok, :rate_limited, :failed, :fallback_ok,
                         :input_tokens, :output_tokens, :thinking_tokens, :latency_ms, :updatedAt)
                     ON CONFLICT(day, model, key_name, tier) DO UPDATE SET
                        calls = calls + excluded.calls,
                        ok = ok + excluded.ok,
                        rate_limited = rate_limited + excluded.rate_limited,
                        failed = failed + excluded.failed,
                        fallback_ok = fallback_ok + excluded.fallback_ok,
                        input_tokens = input_tokens + excluded.input_tokens,
                        output_tokens = output_tokens + excluded.output_tokens,
                        thinking_tokens = thinking_tokens + excluded.thinking_tokens,
                        latency_ms = latency_ms + excluded.latency_ms,
                        updatedAt = excluded.updatedAt`,
                    { replacements: { ...row, updatedAt }, transaction },
                );
            }
        });
        await enforceRowCap();
    }

    /** Writes everything queued so far. Safe to call concurrently. */
    async function flush() {
        if (flushing) return flushing;
        if (calls.length === 0 && daily.size === 0) return;
        const batch = calls;
        const totals = daily;
        calls = [];
        daily = new Map();
        flushing = writeBatch(batch, [...totals.values()])
            .then(() => {
                lastFlushAt = new Date(now()).toISOString();
                lastError = null;
            })
            .catch((error) => {
                // Per-call rows of a failed batch are dropped so memory stays bounded;
                // the daily totals are merged back (they are only a few rows).
                dropped += batch.length;
                for (const [id, row] of totals) {
                    const current = daily.get(id);
                    if (!current) { daily.set(id, row); continue; }
                    for (const field of Object.keys(row)) {
                        if (typeof row[field] === "number") current[field] += row[field];
                    }
                }
                lastError = { at: new Date(now()).toISOString(), message: error.message };
                logger.error("❌ Gemini usage flush failed:", error.message);
            })
            .finally(() => { flushing = null; });
        return flushing;
    }

    /** Keeps at most `maxRows` per-call rows, deleting the oldest. */
    async function enforceRowCap() {
        if (!maxRows) return 0;
        const total = await GeminiCall.count();
        if (total <= maxRows) return 0;
        const [[edge]] = await sequelize.query(
            "SELECT id FROM gemini_calls ORDER BY id DESC LIMIT 1 OFFSET :maxRows",
            { replacements: { maxRows } },
        );
        if (!edge) return 0;
        return GeminiCall.destroy({ where: { id: { [Op.lte]: edge.id } } });
    }

    /** Daily cleanup: retention by age for both tables, plus the row cap. */
    async function prune() {
        const current = now();
        let removedCalls = 0;
        let removedDays = 0;
        if (retentionDays) {
            removedCalls += await GeminiCall.destroy({
                where: { createdAt: { [Op.lt]: new Date(current - retentionDays * DAY_MS) } },
            });
        }
        removedCalls += await enforceRowCap();
        if (dailyRetentionDays) {
            removedDays = await GeminiUsageDaily.destroy({
                where: { day: { [Op.lt]: localDay(new Date(current - dailyRetentionDays * DAY_MS)) } },
            });
        }
        if (removedCalls || removedDays) {
            logger.log?.(`🧹 Removed ${removedCalls} Gemini call logs and ${removedDays} daily usage rows`);
        }
        return { removedCalls, removedDays };
    }

    return {
        record,
        flush,
        prune,
        start() {
            if (timer || !flushIntervalMs) return;
            timer = setInterval(() => { flush(); }, flushIntervalMs);
            timer.unref?.();
        },
        async stop() {
            if (timer) clearInterval(timer);
            timer = null;
            await flush();
            await flush(); // whatever arrived while an earlier flush was running
        },
        stats() {
            return {
                pending: calls.length,
                dropped,
                lastFlushAt,
                lastError,
                retentionDays,
                maxRows,
                dailyRetentionDays,
                flushIntervalMs,
            };
        },
    };
}

/**
 * Read side for /admin.
 * @param {{ GeminiCall: object, GeminiUsageDaily: object }} models
 */
export function createGeminiUsageQueries({ GeminiCall, GeminiUsageDaily }, { now = () => Date.now() } = {}) {
    return {
        /** Daily rows for the last `days` days (today included), newest first. */
        async daily(days) {
            const since = localDay(new Date(now() - (days - 1) * DAY_MS));
            return GeminiUsageDaily.findAll({
                where: { day: { [Op.gte]: since } },
                order: [["day", "DESC"], ["calls", "DESC"]],
                raw: true,
            });
        },

        /**
         * Per-call log, newest first.
         * @param {{limit?: number, offset?: number, outcome?: string, failuresOnly?: boolean, model?: string, keyName?: string, requestId?: string}} filters
         */
        async calls({ limit = 50, offset = 0, failuresOnly = false, model, keyName, requestId } = {}) {
            const where = {};
            if (failuresOnly) where.outcome = { [Op.ne]: "ok" };
            if (model) where.model = model;
            if (keyName) where.key_name = keyName;
            if (requestId) where.request_id = requestId;
            const { count, rows } = await GeminiCall.findAndCountAll({
                where,
                order: [["id", "DESC"]],
                limit,
                offset,
                raw: true,
            });
            return { total: count, rows };
        },
    };
}
