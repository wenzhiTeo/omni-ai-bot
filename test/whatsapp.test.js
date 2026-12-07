import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DisconnectReason, proto } from "@whiskeysockets/baileys";

process.env.GEMINI_API_KEY ||= "test-key";
const {
    WhatsAppAdapter,
    describeDisconnect,
    isOwnSelfChatMessage,
    messageText,
    shouldIgnoreWhatsAppJid,
    shouldSyncWhatsAppHistory,
    toJid,
} = await import("../src/adapters/whatsapp/index.js");

const me = { id: "60123456789:12@s.whatsapp.net", lid: "98765432101234:12@lid" };

test("only messages you send to your own chat count, by phone number or LID", () => {
    assert.equal(isOwnSelfChatMessage({ fromMe: true, remoteJid: "60123456789@s.whatsapp.net" }, me), true);
    assert.equal(isOwnSelfChatMessage({ fromMe: true, remoteJid: "98765432101234@lid" }, me), true);
    assert.equal(isOwnSelfChatMessage({ fromMe: true, remoteJid: "111@lid", remoteJidAlt: "60123456789@s.whatsapp.net" }, me), true);

    // A friend writing to you, you writing to a friend, groups, status
    assert.equal(isOwnSelfChatMessage({ fromMe: false, remoteJid: "60123456789@s.whatsapp.net" }, me), false);
    assert.equal(isOwnSelfChatMessage({ fromMe: true, remoteJid: "60199999999@s.whatsapp.net" }, me), false);
    assert.equal(isOwnSelfChatMessage({ fromMe: true, remoteJid: "120363000000@g.us" }, me), false);
    assert.equal(isOwnSelfChatMessage({ fromMe: true, remoteJid: "status@broadcast" }, me), false);
    assert.equal(isOwnSelfChatMessage({ fromMe: true, remoteJid: "60123456789@s.whatsapp.net" }, undefined), false);
});

test("text comes from plain text, extended text or captions", () => {
    assert.equal(messageText({ conversation: " hi " }), "hi");
    assert.equal(messageText({ extendedTextMessage: { text: "link" } }), "link");
    assert.equal(messageText({ imageMessage: { caption: "水电费" } }), "水电费");
    assert.equal(messageText({}), "");
});

test("phone numbers become JIDs, JIDs are kept", () => {
    assert.equal(toJid("+60 12-345 6789"), "60123456789@s.whatsapp.net");
    assert.equal(toJid("120363000000@g.us"), "120363000000@g.us");
});

function adapter() {
    const a = new WhatsAppAdapter({ config: { WHATSAPP_AUTH_DIR: "unused", WHATSAPP_PHONE: "60123456789" } });
    a.sock = { user: me };
    return a;
}

const own = (message) => ({ key: { fromMe: true, remoteJid: "60123456789@s.whatsapp.net", id: "X" }, message });

test("normalize: self-chat text and images become IncomingMessages", () => {
    const a = adapter();
    const text = a.normalize(own({ conversation: "水电费 wifi 100" }));
    assert.equal(text.platform, "whatsapp");
    assert.equal(text.text, "水电费 wifi 100");
    assert.equal(text.isGroup, false);

    const image = a.normalize(own({ imageMessage: { mimetype: "image/jpeg", caption: "水电费" } }));
    assert.equal(image.images.length, 1);
    assert.equal(image.images[0].mimeType, "image/jpeg");

    const pdf = a.normalize(own({ documentMessage: { mimetype: "application/pdf" } }));
    assert.equal(pdf.images[0].mimeType, "application/pdf");
});

test("normalize ignores other chats, the bot's own replies, and empty or unsupported messages", () => {
    const a = adapter();
    assert.equal(a.normalize({ key: { fromMe: false, remoteJid: "60199999999@s.whatsapp.net" }, message: { conversation: "hi" } }), null);
    assert.equal(a.normalize(own({ conversation: "🤖 📝 草稿" })), null);
    assert.equal(a.normalize(own({ stickerMessage: { mimetype: "image/webp" } })), null);
    assert.equal(a.normalize(own({ documentMessage: { mimetype: "application/zip" } })), null);
    assert.equal(a.normalize(own(null)), null);
});

test("replies in your own chat are prefixed unless raw:true, and sent IDs / bill templates never self-echo", async () => {
    const a = adapter();
    const sent = [];
    a.connected = true;
    a.sock.sendMessage = async (jid, content) => {
        sent.push({ jid, content });
        return { key: { id: `SENT_${sent.length}` } };
    };
    await a.normalize(own({ conversation: "hi" })).reply("hello");
    const rawBill = "水电费\n2026 年 9 月\n水费 = 6.50 / 2 = 3.25\n总计 RM3.25";
    await a.normalize(own({ conversation: "水电费 水 6.5" })).reply(rawBill, { raw: true });
    await a.send("60111111111", "bill");
    assert.deepEqual(sent, [
        { jid: "60123456789@s.whatsapp.net", content: { text: "🤖 hello" } },
        { jid: "60123456789@s.whatsapp.net", content: { text: rawBill } },
        { jid: "60111111111@s.whatsapp.net", content: { text: "bill" } },
    ]);

    // Echo protection: both tracked sent message IDs and raw bill templates are ignored by normalize()
    assert.equal(a.normalize({ key: { fromMe: true, remoteJid: "60123456789@s.whatsapp.net", id: "SENT_2" }, message: { conversation: "anything" } }), null);
    assert.equal(a.normalize(own({ conversation: rawBill })), null);
});

test("history sync allows INITIAL_BOOTSTRAP for LID mappings while skipping old chats", () => {
    assert.equal(shouldSyncWhatsAppHistory({ syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP }), true);
    assert.equal(shouldSyncWhatsAppHistory({ syncType: proto.HistorySync.HistorySyncType.FULL }), false);
    assert.equal(shouldSyncWhatsAppHistory({ syncType: proto.HistorySync.HistorySyncType.RECENT }), false);
    assert.equal(shouldSyncWhatsAppHistory({ syncType: proto.HistorySync.HistorySyncType.ON_DEMAND }), false);
});

test("shouldIgnoreWhatsAppJid filters groups, status broadcasts, and newsletters unless explicitly targeted", () => {
    assert.equal(shouldIgnoreWhatsAppJid("120363000000@g.us"), true);
    assert.equal(shouldIgnoreWhatsAppJid("status@broadcast"), true);
    assert.equal(shouldIgnoreWhatsAppJid("12345@newsletter"), true);
    assert.equal(shouldIgnoreWhatsAppJid("60123456789@s.whatsapp.net"), false);
    assert.equal(shouldIgnoreWhatsAppJid("120363000000@g.us", "120363000000@g.us"), false);
});

test("normalize rejects oversized WhatsApp media before downloading", async () => {
    const a = new WhatsAppAdapter({
        config: { WHATSAPP_AUTH_DIR: "unused", WHATSAPP_PHONE: "60123456789", MAX_ATTACHMENT_BYTES: 1024 },
    });
    a.sock = { user: me };
    const msg = a.normalize(own({
        documentMessage: { mimetype: "application/pdf", fileLength: 2048 },
    }));
    await assert.rejects(() => msg.images[0].load(), { code: "ATTACHMENT_TOO_LARGE" });
});

test("describeDisconnect classifies 405, 401, 440, 515 and transient codes", () => {
    assert.equal(describeDisconnect(405).refreshVersion, true);
    assert.equal(describeDisconnect(DisconnectReason.loggedOut).terminal, true);
    assert.equal(describeDisconnect(DisconnectReason.connectionReplaced).conflict, true);
    assert.equal(describeDisconnect(DisconnectReason.restartRequired).immediate, true);
    assert.equal(describeDisconnect(DisconnectReason.connectionClosed).reason, "connectionClosed");
});

function makeMockSocketFactory({ registered = true, pairingCode = "ABCDEFGH" } = {}) {
    const sockets = [];
    const createSocket = (opts) => {
        const ev = new EventEmitter();
        const sock = {
            opts,
            ev,
            user: { id: "60123456789:12@s.whatsapp.net" },
            authState: { creds: { registered } },
            ended: false,
            end() { this.ended = true; },
            ws: { close() { sock.ended = true; } },
            async requestPairingCode(phone) {
                sock.pairedPhone = phone;
                return pairingCode;
            },
        };
        sockets.push(sock);
        return sock;
    };
    const loadAuthState = async () => ({
        state: { creds: { registered }, keys: { get: async () => ({}), set: async () => {} } },
        saveCreds: async () => {},
    });
    return { sockets, createSocket, loadAuthState };
}

const quietLogger = { log() {}, warn() {}, error() {} };

test("405 disconnect invalidates cached WA version and reconnects with fresh version", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "wa-405-"));
    try {
        const mock = makeMockSocketFactory();
        let versionCalls = 0;
        const a = new WhatsAppAdapter({
            config: { WHATSAPP_AUTH_DIR: dir, WHATSAPP_PHONE: "60123456789" },
            logger: quietLogger,
            fetchVersion: async () => {
                versionCalls++;
                return versionCalls === 1
                    ? { version: [2, 3000, 1043857760], source: "wa-web" }
                    : { version: [2, 3000, 1057536656], source: "wa-web" };
            },
            createSocket: mock.createSocket,
            loadAuthState: mock.loadAuthState,
        });

        await a.start(() => {});
        assert.deepEqual(mock.sockets[0].opts.version, [2, 3000, 1043857760]);
        assert.equal(versionCalls, 1);

        // Routine connect while cache is warm reuses cached version
        await a.connect();
        assert.equal(versionCalls, 1);

        // Simulate 405 Method Not Allowed (outdated WA Web version)
        const current = mock.sockets.at(-1);
        await a.onConnectionUpdate(current, {
            connection: "close",
            lastDisconnect: { error: { output: { statusCode: 405 }, message: "Connection Failure" } },
        });
        assert.equal(a.cachedVersion, null, "405 must invalidate cached WA version");
        assert.match(a.getStatusSummary(), /405/);

        // Manual quick reconnect pulls fresh version immediately
        await a.reconnect();
        assert.equal(versionCalls, 2);
        assert.deepEqual(mock.sockets.at(-1).opts.version, [2, 3000, 1057536656]);
        a.stop();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("401 loggedOut and repeated 440 conflict pause auto-reconnect and expose clear status", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "wa-codes-"));
    try {
        const mock = makeMockSocketFactory();
        const a = new WhatsAppAdapter({
            config: { WHATSAPP_AUTH_DIR: dir, WHATSAPP_PHONE: "60123456789" },
            logger: quietLogger,
            fetchVersion: async () => ({ version: [2, 3000, 1057536656], source: "wa-web" }),
            createSocket: mock.createSocket,
            loadAuthState: mock.loadAuthState,
        });

        await a.start(() => {});
        const s1 = mock.sockets[0];
        await a.onConnectionUpdate(s1, {
            connection: "close",
            lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } },
        });
        assert.equal(a.state, "logged_out");
        assert.equal(a.reconnectTimer, null, "loggedOut must not schedule reconnect");
        assert.match(a.getStatusSummary(), /401/);

        // Manual reconnect resets state; simulate two consecutive 440 conflicts
        await a.reconnect();
        const s2 = mock.sockets.at(-1);
        await a.onConnectionUpdate(s2, {
            connection: "close",
            lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionReplaced } } },
        });
        assert.ok(a.reconnectTimer, "first 440 schedules one delayed retry");

        await a.connect();
        const s3 = mock.sockets.at(-1);
        await a.onConnectionUpdate(s3, {
            connection: "close",
            lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionReplaced } } },
        });
        assert.equal(a.state, "conflict");
        assert.equal(a.reconnectTimer, null, "repeated 440 must stop auto-reconnect loop");
        assert.match(a.getStatusSummary(), /440/);
        a.stop();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("repair wipes auth dir, generates formatted pairing code, and clears it once connected", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "wa-repair-"));
    try {
        await writeFile(path.join(dir, "stale-creds.json"), "{}");
        const mock = makeMockSocketFactory({ registered: false, pairingCode: "ABCD1234" });
        const a = new WhatsAppAdapter({
            config: { WHATSAPP_AUTH_DIR: dir, WHATSAPP_PHONE: "+60 12-345 6789" },
            logger: quietLogger,
            fetchVersion: async () => ({ version: [2, 3000, 1057536656], source: "wa-web" }),
            createSocket: (opts) => {
                const sock = mock.createSocket(opts);
                // Simulate Baileys emitting QR shortly after connect when unregistered
                queueMicrotask(() => {
                    sock.ev.emit("connection.update", { qr: "mock-qr-data" });
                });
                return sock;
            },
            loadAuthState: mock.loadAuthState,
        });

        const res = await a.repair({ timeoutMs: 2000 });
        assert.equal(res.pairingCode.code, "ABCD-1234");
        assert.equal(a.state, "pairing");
        assert.equal(mock.sockets[0].pairedPhone, "60123456789");
        assert.deepEqual(await readdir(dir), [], "stale auth files must be wiped before re-pairing");
        assert.match(a.getStatusSummary(), /配对码/);

        // Once paired & opened, pairingCode clears, status summary becomes null, and a one-time welcome guide is sent
        const sentMessages = [];
        mock.sockets[0].sendMessage = async (jid, content) => { sentMessages.push({ jid, content }); };
        mock.sockets[0].ev.emit("connection.update", { connection: "open" });
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(a.connected, true);
        assert.equal(a.state, "connected");
        assert.equal(a.pairingCode, null);
        assert.equal(a.getStatusSummary(), null);
        assert.equal(sentMessages.length, 1, "fresh pairing sends one-time welcome guide to self-chat");
        assert.equal(sentMessages[0].jid, "60123456789@s.whatsapp.net");
        assert.match(sentMessages[0].content.text, /^🤖 🎉 WhatsApp 已成功关联/);

        // Subsequent reconnect open does NOT resend the welcome guide
        mock.sockets[0].ev.emit("connection.update", { connection: "open" });
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(sentMessages.length, 1);
        a.stop();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("WhatsApp multi-photo burst coalescing and self-chat BOT_PREFIX on send()", async () => {
    const a = new WhatsAppAdapter({
        config: { WHATSAPP_AUTH_DIR: "unused", WHATSAPP_PHONE: "60123456789", WHATSAPP_DEBOUNCE_MS: 25 },
    });
    a.sock = { user: me };
    a.connected = true;

    const delivered = [];
    a.onMessage = (msg) => { delivered.push(msg); };

    // Plain text command dispatches immediately (0ms wait)
    a.dispatch(a.normalize(own({ conversation: "帮助" })));
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].text, "帮助");

    // Multi-photo bill upload coalesces into a single turn
    a.dispatch(a.normalize(own({ imageMessage: { mimetype: "image/jpeg", caption: "水电费" } })));
    a.dispatch(a.normalize(own({ imageMessage: { mimetype: "image/png" } })));
    a.dispatch(a.normalize(own({ documentMessage: { mimetype: "application/pdf" } })));
    assert.equal(delivered.length, 1, "photos wait for burst window");

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(delivered.length, 2);
    assert.equal(delivered[1].text, "水电费");
    assert.deepEqual(delivered[1].images.map((i) => i.mimeType), ["image/jpeg", "image/png", "application/pdf"]);

    // send() prefixes BOT_PREFIX for self-chat reminders, but NOT for external recipients
    const sent = [];
    a.sock.sendMessage = async (jid, content) => { sent.push({ jid, content }); };
    await a.send("60123456789@s.whatsapp.net", "⏰ 提醒：算水电费");
    await a.send("60111111111", "水电费账单正文");
    assert.deepEqual(sent, [
        { jid: "60123456789@s.whatsapp.net", content: { text: "🤖 ⏰ 提醒：算水电费" } },
        { jid: "60111111111@s.whatsapp.net", content: { text: "水电费账单正文" } },
    ]);
    a.stop();
});
