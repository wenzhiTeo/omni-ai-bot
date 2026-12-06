import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createGeminiUsageRecorder, createGeminiUsageQueries, localDay } from "../src/services/geminiUsage.js";
import { GeminiService } from "../src/services/gemini.js";
import { adminRoutes } from "../src/adminRoutes.js";
import { createTestDb, silentLogger } from "./helpers.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = new Date("2026-12-06T10:00:00").getTime();

function attempt(overrides = {}) {
    return {
        requestId: "r1", tier: "simple", attempt: 1, model: "lite", keyName: "main",
        outcome: "ok", status: 200, latencyMs: 100, inputTokens: 10, outputTokens: 5, thinkingTokens: null,
        conversation: "discord:1", at: new Date(T0),
        ...overrides,
    };
}

async function setup(options = {}) {
    const db = await createTestDb();
    let clock = T0;
    const recorder = createGeminiUsageRecorder({
        sequelize: db.sequelize, GeminiCall: db.GeminiCall, GeminiUsageDaily: db.GeminiUsageDaily,
        flushIntervalMs: 0, now: () => clock, logger: silentLogger, ...options,
    });
    return { ...db, recorder, setClock: (t) => { clock = t; } };
}

test("nothing is written until flush, then all attempts go in one batch", async () => {
    const { recorder, GeminiCall } = await setup();
    recorder.record(attempt());
    recorder.record(attempt({ attempt: 2 }));
    assert.equal(await GeminiCall.count(), 0);
    assert.equal(recorder.stats().pending, 2);
    await recorder.flush();
    assert.equal(await GeminiCall.count(), 2);
    assert.equal(recorder.stats().pending, 0);
});

test("daily totals add up across flushes in one row per day x model x key x tier", async () => {
    const { recorder, GeminiUsageDaily } = await setup();
    recorder.record(attempt());
    recorder.record(attempt({ outcome: "rate_limited", status: 429, inputTokens: null, outputTokens: null }));
    await recorder.flush();
    recorder.record(attempt({ attempt: 2, keyName: "main", thinkingTokens: 7 }));
    recorder.record(attempt({ outcome: "error", status: 400 }));
    recorder.record(attempt({ keyName: "backup" }));
    await recorder.flush();

    const rows = await GeminiUsageDaily.findAll({ raw: true, order: [["key_name", "ASC"]] });
    assert.equal(rows.length, 2);
    const main = rows.find((r) => r.key_name === "main");
    assert.equal(main.day, localDay(new Date(T0)));
    assert.equal(main.calls, 4);
    assert.equal(main.ok, 2);
    assert.equal(main.fallback_ok, 1);
    assert.equal(main.rate_limited, 1);
    assert.equal(main.failed, 1);
    assert.equal(main.input_tokens, 30);
    assert.equal(main.thinking_tokens, 7);
    assert.equal(main.latency_ms, 400);
});

test("the in-memory queue is capped: extra rows are dropped but still counted daily", async () => {
    const { recorder, GeminiCall, GeminiUsageDaily } = await setup({ maxBuffer: 3 });
    for (let i = 0; i < 5; i++) recorder.record(attempt());
    assert.equal(recorder.stats().pending, 3);
    assert.equal(recorder.stats().dropped, 2);
    await recorder.flush();
    assert.equal(await GeminiCall.count(), 3);
    assert.equal((await GeminiUsageDaily.findOne({ raw: true })).calls, 5);
});

test("per-call rows are capped at maxRows, oldest deleted first", async () => {
    const { recorder, GeminiCall } = await setup({ maxRows: 5 });
    for (let i = 1; i <= 8; i++) recorder.record(attempt({ requestId: `r${i}` }));
    await recorder.flush();
    const left = await GeminiCall.findAll({ order: [["id", "ASC"]], raw: true });
    assert.deepEqual(left.map((r) => r.request_id), ["r4", "r5", "r6", "r7", "r8"]);
});

test("prune removes per-call rows past retention and old daily rows", async () => {
    const { recorder, GeminiCall, GeminiUsageDaily, setClock } = await setup({ retentionDays: 14, dailyRetentionDays: 30 });
    recorder.record(attempt({ requestId: "old", at: new Date(T0 - 40 * DAY_MS) }));
    recorder.record(attempt({ requestId: "mid", at: new Date(T0 - 20 * DAY_MS) }));
    recorder.record(attempt({ requestId: "new", at: new Date(T0 - DAY_MS) }));
    await recorder.flush();
    setClock(T0);
    const result = await recorder.prune();
    assert.deepEqual((await GeminiCall.findAll({ raw: true })).map((r) => r.request_id), ["new"]);
    assert.equal(await GeminiUsageDaily.count(), 2, "the 40-day-old daily row is gone, the 20-day one stays");
    assert.deepEqual(result, { removedCalls: 2, removedDays: 1 });
});

test("a failed write drops the per-call rows but keeps the daily totals for the next flush", async () => {
    const { recorder, GeminiCall, GeminiUsageDaily } = await setup();
    const realBulkCreate = GeminiCall.bulkCreate.bind(GeminiCall);
    GeminiCall.bulkCreate = async () => { throw new Error("disk full"); };
    recorder.record(attempt());
    recorder.record(attempt());
    await recorder.flush();
    assert.equal(recorder.stats().dropped, 2);
    assert.equal(recorder.stats().lastError.message, "disk full");

    GeminiCall.bulkCreate = realBulkCreate;
    recorder.record(attempt());
    await recorder.flush();
    assert.equal(await GeminiCall.count(), 1);
    assert.equal((await GeminiUsageDaily.findOne({ raw: true })).calls, 3);
    assert.equal(recorder.stats().lastError, null);
});

test("GeminiService reports every attempt of a fallback with one request id", async () => {
    const attempts = [];
    const service = new GeminiService({
        apiKeys: [{ name: "a", key: "ka" }, { name: "b", key: "kb" }],
        model: "lite",
        maxOutputTokens: 100,
        onAttempt: (a) => attempts.push(a),
        logger: silentLogger,
        createClient: (key) => ({
            models: {
                async generateContent() {
                    if (key === "ka") throw Object.assign(new Error("quota"), { status: 429 });
                    return { text: "hi", usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, thoughtsTokenCount: 4 } };
                },
            },
        }),
    });
    await service.generate({ text: "x", conversation: "whatsapp:me" });
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].requestId, attempts[1].requestId);
    assert.deepEqual(attempts.map((a) => [a.attempt, a.keyName, a.outcome, a.status]), [[1, "a", "rate_limited", 429], [2, "b", "ok", 200]]);
    assert.deepEqual([attempts[1].inputTokens, attempts[1].outputTokens, attempts[1].thinkingTokens], [12, 3, 4]);
    assert.equal(attempts[1].conversation, "whatsapp:me");

    const [a, b] = service.keyStatus();
    assert.equal(a.models[0].model, "lite");
    assert.equal(b.models.length, 0);
    assert.ok(!JSON.stringify(service.keyStatus()).includes("ka"), "key values are never exposed");
});

test("admin API returns daily usage, live key state and filtered call log", async () => {
    const db = await setup();
    await db.Setting.seedDefaults({ model: "lite", maxOutputTokens: 100, historyLimit: 10 });
    db.recorder.record(attempt({ requestId: "aaa", outcome: "rate_limited", status: 429 }));
    db.recorder.record(attempt({ requestId: "aaa", attempt: 2, keyName: "backup" }));
    db.recorder.record(attempt({ requestId: "bbb" }));

    const app = express();
    app.use("/admin", adminRoutes({
        models: db,
        geminiUsage: {
            recorder: db.recorder,
            queries: createGeminiUsageQueries(db, { now: () => T0 }),
            keyStatus: () => [{ name: "main", disabledUntil: null, models: [] }],
            chain: { hardModel: "hydrogen", fallbacks: ["flash"] },
        },
    }));
    const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}/admin/api`;
    try {
        const usage = await (await fetch(`${base}/gemini/usage?days=7`)).json();
        assert.equal(usage.daily.reduce((n, r) => n + r.calls, 0), 3, "queued attempts are flushed before reading");
        assert.deepEqual(usage.chain, { simpleModel: "lite", hardModel: "hydrogen", fallbacks: ["flash"] });
        assert.equal(usage.keys[0].name, "main");
        assert.equal(usage.recorder.pending, 0);

        const failures = await (await fetch(`${base}/gemini/calls?failuresOnly=1`)).json();
        assert.equal(failures.total, 1);
        assert.equal(failures.rows[0].status, 429);

        const one = await (await fetch(`${base}/gemini/calls?requestId=aaa`)).json();
        assert.deepEqual(one.rows.map((r) => r.attempt), [2, 1]);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});
