import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Sequelize, DataTypes } from "sequelize";
import { downloadBuffer, AttachmentTooLargeError } from "../src/utils/download.js";
import { createWhatsAppAlertMonitor } from "../src/services/alert.js";
import { runRollingBackup, listBackups } from "../src/services/backup.js";
import { createBillSkill } from "../src/skills/bills/index.js";
import { createTestDb, silentLogger } from "./helpers.js";

test("downloadBuffer enforces maxBytes via Content-Length and streaming without retrying", async () => {
    const origFetch = globalThis.fetch;
    try {
        let attempts = 0;
        globalThis.fetch = async () => {
            attempts++;
            return new Response(new Uint8Array(100), { headers: { "content-length": "5000" } });
        };
        await assert.rejects(
            () => downloadBuffer("https://example.com/big.pdf", { maxBytes: 1024, retries: 3 }),
            { code: "ATTACHMENT_TOO_LARGE" },
        );
        assert.equal(attempts, 1, "oversized files must fail fast without retrying");

        // Streaming chunked body with no Content-Length header
        attempts = 0;
        globalThis.fetch = async () => {
            attempts++;
            const stream = new ReadableStream({
                start(controller) {
                    controller.enqueue(new Uint8Array(600));
                    controller.enqueue(new Uint8Array(600));
                    controller.close();
                },
            });
            return new Response(stream);
        };
        await assert.rejects(
            () => downloadBuffer("https://example.com/chunked.pdf", { maxBytes: 1024, retries: 3 }),
            { code: "ATTACHMENT_TOO_LARGE" },
        );
        assert.equal(attempts, 1);
    } finally {
        globalThis.fetch = origFetch;
    }
});

test("WhatsApp alert monitor alerts immediately on terminal states, debounces transient drops, and sends recovery", async () => {
    const sent = [];
    let clock = 1_000_000;
    const monitor = createWhatsAppAlertMonitor({
        getAlertChannelId: async () => "ops-chan",
        sendAlert: async (channelId, text) => { sent.push({ channelId, text }); },
        graceMs: 30,
        now: () => clock,
        logger: silentLogger,
    });

    // 515 restartRequired stays quiet
    monitor.handleState({ connected: false, state: "reconnecting", lastDisconnect: { statusCode: 515, reason: "restartRequired" } });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(sent.length, 0);

    // Transient 408 recovers before graceMs -> no alert
    monitor.handleState({ connected: false, state: "reconnecting", lastDisconnect: { statusCode: 408, reason: "timedOut", label: "408 超时" } });
    monitor.handleState({ connected: true, state: "connected", version: "2.3000.1057536656 (wa-web)" });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(sent.length, 0);

    // Sustained 405 beyond graceMs -> 1 deduplicated outage alert, then 1 recovery alert
    monitor.handleState({ connected: false, state: "reconnecting", lastDisconnect: { statusCode: 405, reason: "clientVersionOutdated", label: "405 版本过旧" } });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].channelId, "ops-chan");
    assert.match(sent[0].text, /掉线告警.*405/);

    // Repeated 405 during same outage does not spam
    monitor.handleState({ connected: false, state: "reconnecting", lastDisconnect: { statusCode: 405, reason: "clientVersionOutdated", label: "405 版本过旧" } });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(sent.length, 1);

    clock += 120_000;
    monitor.handleState({ connected: true, state: "connected", version: "2.3000.1057536656 (wa-web)" });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sent.length, 2);
    assert.match(sent[1].text, /已恢复在线/);

    // Terminal 401 loggedOut alerts immediately without waiting graceMs
    monitor.handleState({ connected: false, state: "logged_out", lastDisconnect: { statusCode: 401, reason: "loggedOut", label: "401 已登出" } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sent.length, 3);
    assert.match(sent[2].text, /401/);

    monitor.stop();
});

test("runRollingBackup creates consistent VACUUM INTO SQLite snapshot and prunes beyond retentionDays", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "backup-test-"));
    const dbPath = path.join(dir, "live.sqlite");
    const backupDir = path.join(dir, "backups");
    const seq = new Sequelize({ dialect: "sqlite", storage: dbPath, logging: false });
    try {
        const Note = seq.define("Note", { text: DataTypes.STRING });
        await seq.query("PRAGMA journal_mode = WAL;");
        await seq.sync();
        await Note.create({ text: "hello backup" });

        await runRollingBackup({ sequelize: seq, backupDir, retentionDays: 2, now: new Date(2026, 11, 1), logger: silentLogger });
        await runRollingBackup({ sequelize: seq, backupDir, retentionDays: 2, now: new Date(2026, 11, 2), logger: silentLogger });
        const latest = await runRollingBackup({ sequelize: seq, backupDir, retentionDays: 2, now: new Date(2026, 11, 3), logger: silentLogger });

        assert.equal(latest.pruned, 1);
        const backups = await listBackups(backupDir);
        assert.deepEqual(backups.map((b) => b.name), ["database-2026-12-03.sqlite", "database-2026-12-02.sqlite"]);

        // Verify snapshot is a valid SQLite database containing our row
        const verifySeq = new Sequelize({ dialect: "sqlite", storage: latest.path, logging: false });
        try {
            const [rows] = await verifySeq.query("SELECT text FROM Notes");
            assert.equal(rows[0].text, "hello backup");
        } finally {
            await verifySeq.close();
        }
    } finally {
        await seq.close();
        await rm(dir, { recursive: true, force: true });
    }
});

test("bill skill reads live /admin billSplit & billDefaults and router reports oversized chat attachments clearly", async () => {
    const { Message } = await createTestDb();
    const { createRouter } = await import("../src/core/router.js");
    const { createConversationStore } = await import("../src/core/conversationStore.js");

    let liveConfig = { people: 3, defaultItemsText: "Wi-Fi 90" };
    const skill = createBillSkill({
        people: 2,
        getConfig: async () => liveConfig,
        platforms: ["whatsapp"],
        now: () => new Date(2026, 11, 5),
    });

    const replies = [];
    await skill.handle({
        platform: "whatsapp",
        conversationId: "me",
        userId: "me",
        text: "水电费 水 6 电 24",
        reply: async (t, opts) => replies.push({ text: t, raw: Boolean(opts?.raw) }),
    });
    assert.equal(replies[0].raw, true, "bill template must request raw unprefixed delivery");
    assert.match(replies[0].text, /Wi-Fi = 90\.00 \/ 3 = 30\.00/);
    assert.match(replies[0].text, /水费 = 6\.00 \/ 3 = 2\.00/);
    assert.match(replies[0].text, /总计 RM40\.00/);

    // Live /admin update applies on the very next message without restart
    liveConfig = { people: 2, defaultItemsText: "Wi-Fi 100" };
    await skill.handle({
        platform: "whatsapp",
        conversationId: "me",
        userId: "me",
        text: "水电费 6 24",
        reply: async (t) => replies.push({ text: t }),
    });
    assert.match(replies[1].text, /Wi-Fi = 100\.00 \/ 2 = 50\.00/);
    assert.match(replies[1].text, /总计 RM65\.00/);

    // Oversized chat attachment in router gives clear size limit message without calling AI
    const router = createRouter({
        ai: { async generate() { throw new Error("should not call AI"); } },
        store: createConversationStore(Message),
        getSystemPrompt: async () => "SYS",
        logger: silentLogger,
    });
    const bigReplies = [];
    await router.handle({
        platform: "discord",
        conversationId: "c1",
        userId: "u1",
        text: "",
        images: [{ mimeType: "application/pdf", load: async () => { throw new AttachmentTooLargeError(15 * 1024 * 1024); } }],
        reply: async (t) => bigReplies.push(t),
    });
    assert.match(bigReplies[0], /附件太大/);
});
