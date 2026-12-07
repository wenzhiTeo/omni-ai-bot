import { chmod, mkdir, rm } from "node:fs/promises";
import makeWASocket, {
    DEFAULT_CONNECTION_CONFIG,
    DisconnectReason,
    areJidsSameUser,
    downloadMediaMessage,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    isJidGroup,
    makeCacheableSignalKeyStore,
    normalizeMessageContent,
    proto,
    useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import pino from "pino";
import { AttachmentTooLargeError, DEFAULT_MAX_BYTES } from "../../utils/download.js";
import { isGeneratedBillTemplate } from "../../skills/bills/calc.js";
import { WHATSAPP_WELCOME_TEXT } from "../../skills/whatsappCommands/index.js";

/** Every message the bot writes into your own chat starts with this (except raw copy-paste templates), so it never answers itself. */
export const BOT_PREFIX = "🤖 ";
const MAX_TRACKED_SENT_IDS = 200;

/** Merges rapid multi-photo self-chat bursts into a single IncomingMessage. */
export function mergeWhatsAppBatch(items) {
    if (items.length === 1) return items[0];
    const last = items.at(-1);
    const lines = items.map((item) => item.text?.trim() ?? "").filter(Boolean);
    return {
        ...last,
        text: lines.join("\n"),
        images: items.flatMap((item) => item.images ?? []),
    };
}

const SUPPORTED_ATTACHMENT = /^(image\/(jpeg|png|webp)|application\/pdf)/;
const MAX_RECONNECT_DELAY_MS = 60_000;
const CONFLICT_RETRY_DELAY_MS = 30_000;
const MAX_CONSECUTIVE_CONFLICTS = 2;
const KEEP_ALIVE_INTERVAL_MS = 25_000;
const CONNECT_TIMEOUT_MS = 30_000;
const CONNECT_WATCHDOG_MS = 60_000;
const VERSION_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const VERSION_FETCH_TIMEOUT_MS = 10_000;
const CLIENT_VERSION_OUTDATED_CODE = 405;

/** "60123456789" / "+60 12-345 6789" -> "60123456789@s.whatsapp.net"; full JIDs are kept. */
export function toJid(id) {
    const value = String(id).trim();
    return value.includes("@") ? value : `${value.replace(/\D/g, "")}@s.whatsapp.net`;
}

/**
 * Is this message something you sent to your own "Message yourself" chat?
 * WhatsApp may address that chat by phone number or by LID, so both are checked.
 */
export function isOwnSelfChatMessage(key, me) {
    if (!key?.fromMe || !me) return false;
    const myIds = [me.id, me.lid].filter(Boolean);
    const chatIds = [key.remoteJid, key.remoteJidAlt].filter(Boolean);
    return chatIds.some((chat) => !isJidGroup(chat) && myIds.some((mine) => areJidsSameUser(chat, mine)));
}

/** Text of a message: plain text, extended text, or a media caption. */
export function messageText(content) {
    return (
        content?.conversation ??
        content?.extendedTextMessage?.text ??
        content?.imageMessage?.caption ??
        content?.documentMessage?.caption ??
        ""
    ).trim();
}

/**
 * Baileys v7 requires INITIAL_BOOTSTRAP history sync to receive initial LID mappings;
 * skipping FULL/RECENT/ON_DEMAND avoids downloading old chat history while staying stable.
 */
export function shouldSyncWhatsAppHistory({ syncType } = {}) {
    return syncType === proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP;
}

/**
 * Ignore WhatsApp groups, status broadcasts, and newsletters so Baileys skips unnecessary
 * group sender-key traffic and avoids group-notification parser bugs.
 * Keeps `allowedRecipient` if the user explicitly routes bills to a group JID.
 */
export function shouldIgnoreWhatsAppJid(jid, allowedRecipient = null) {
    if (!jid) return false;
    if (allowedRecipient) {
        const target = toJid(allowedRecipient);
        if (jid === target || areJidsSameUser(jid, target)) return false;
    }
    return isJidGroup(jid) || jid === "status@broadcast" || jid.endsWith("@broadcast") || jid.endsWith("@newsletter");
}

/** Maps Baileys disconnect status codes to clear behavior and user-facing explanations. */
export function describeDisconnect(statusCode) {
    switch (statusCode) {
        case DisconnectReason.loggedOut:
            return {
                reason: "loggedOut",
                label: "401 已登出（手机端移除了设备或会话失效），请在 /admin 重新配对",
                terminal: true,
            };
        case DisconnectReason.forbidden:
            return {
                reason: "forbidden",
                label: "403 连接被拒（账号受限或风控），请检查账号后再在 /admin 重连",
                terminal: true,
            };
        case DisconnectReason.multideviceMismatch:
            return {
                reason: "multideviceMismatch",
                label: "411 多设备版本不匹配，请在 /admin 重新配对",
                terminal: true,
            };
        case CLIENT_VERSION_OUTDATED_CODE:
            return {
                reason: "clientVersionOutdated",
                label: "405 客户端版本过旧，正在自动拉取最新 WA Web 版本重连",
                refreshVersion: true,
            };
        case DisconnectReason.connectionReplaced:
            return {
                reason: "connectionReplaced",
                label: "440 多端冲突（另一台设备或本机进程使用了同一份 whatsapp-auth）",
                conflict: true,
            };
        case DisconnectReason.restartRequired:
            return {
                reason: "restartRequired",
                label: "515 服务端要求重启连接",
                immediate: true,
            };
        case DisconnectReason.connectionLost: // also timedOut (408)
            return {
                reason: "timedOut",
                label: "408 连接超时或心跳丢失，正在自动重连",
            };
        case DisconnectReason.connectionClosed:
            return {
                reason: "connectionClosed",
                label: "428 连接已关闭，正在自动重连",
            };
        case DisconnectReason.badSession:
            return {
                reason: "badSession",
                label: "500 会话异常，尝试重连中（若持续失败请在 /admin 重新配对）",
            };
        case DisconnectReason.unavailableService:
            return {
                reason: "unavailableService",
                label: "503 WhatsApp 服务暂时不可用，正在自动重连",
            };
        default:
            return {
                reason: "unknown",
                label: `${statusCode ?? "未知"} 连接断开，正在自动重连`,
            };
    }
}

/**
 * Fetches the live WhatsApp Web client revision with fallback to Baileys master and bundled default.
 * Prevents Meta from rejecting connections with HTTP 405 once the bundled revision expires.
 */
export async function fetchCurrentWaVersion({ timeoutMs = VERSION_FETCH_TIMEOUT_MS } = {}) {
    const withSignal = () => (typeof AbortSignal?.timeout === "function" ? { signal: AbortSignal.timeout(timeoutMs) } : {});

    try {
        const web = await fetchLatestWaWebVersion(withSignal());
        if (web?.isLatest && Array.isArray(web.version)) {
            return { version: web.version, source: "wa-web" };
        }
    } catch {
        // Fall through to Baileys master fallback
    }

    try {
        const master = await fetchLatestBaileysVersion(withSignal());
        if (master?.isLatest && Array.isArray(master.version)) {
            return { version: master.version, source: "baileys-master" };
        }
    } catch {
        // Fall through to bundled default
    }

    return { version: DEFAULT_CONNECTION_CONFIG.version, source: "bundled" };
}

/**
 * WhatsApp via Baileys, logged in as a linked device of YOUR number.
 *
 * Because the bot is you, it must not react to anyone else's messages: it only
 * listens to your own "Message yourself" chat. Messages to other people are
 * sent only through send() (e.g. a confirmed bill).
 *
 * Adapter contract: see src/adapters/discord/index.js.
 */
export class WhatsAppAdapter {
    name = "whatsapp";

    constructor({
        config,
        logger = console,
        fetchVersion = fetchCurrentWaVersion,
        createSocket = makeWASocket,
        loadAuthState = useMultiFileAuthState,
        onStateChange = null,
        getBillRecipient = null,
        now = () => Date.now(),
    }) {
        this.config = config;
        this.logger = logger;
        this.fetchVersion = fetchVersion;
        this.createSocket = createSocket;
        this.loadAuthState = loadAuthState;
        this.onStateChange = onStateChange;
        this.getBillRecipient = getBillRecipient;
        this.now = now;

        this.sock = null;
        this.connected = false;
        this.stopping = false;
        this.state = "disconnected";
        this.reconnectTimer = null;
        this.connectWatchdog = null;
        this.pairingRequested = false;
        this.justPaired = false;
        this.pairingCode = null;
        this.pairingWaiter = null;
        this.repairInProgress = false;
        this.pendingBatches = new Map();
        this.sentMessageIds = new Set();
        this.reconnectAttempts = 0;
        this.consecutiveConflicts = 0;
        this.connectionSeq = 0;
        this.cachedVersion = null;
        this.currentVersion = null;
        this.connectedAt = null;
        this.lastDisconnect = null;
        this.baileysLogger = pino({ level: config.ENABLE_DEBUG_LOGS ? "info" : "error" });
    }

    notifyStateChange() {
        if (!this.onStateChange) return;
        try {
            this.onStateChange(this.getConnectionInfo());
        } catch (error) {
            this.logger.error("❌ WhatsApp state listener failed:", error?.message ?? error);
        }
    }

    /** Returns once the socket is created; connecting (and pairing) continues in the background. */
    async start(onMessage) {
        this.onMessage = onMessage;
        this.stopping = false;
        await this.ensureAuthDir();
        try {
            await this.connect();
        } catch (error) {
            this.logger.error("❌ Initial WhatsApp connect failed, scheduling retry:", error);
            this.lastDisconnect = {
                at: new Date(this.now()).toISOString(),
                statusCode: null,
                reason: "connectError",
                label: `初始连接失败：${error?.message ?? error}`,
                message: String(error?.message ?? error),
                willRetry: true,
                nextRetryAt: null,
            };
            this.scheduleReconnect(this.nextBackoffDelay());
        }
    }

    async ensureAuthDir() {
        const dir = this.config.WHATSAPP_AUTH_DIR;
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await chmod(dir, 0o700).catch(() => {}); // chmod is a no-op / best-effort on Windows
    }

    clearTimers() {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.connectWatchdog) {
            clearTimeout(this.connectWatchdog);
            this.connectWatchdog = null;
        }
        for (const batch of this.pendingBatches.values()) {
            if (batch.timer) clearTimeout(batch.timer);
        }
        this.pendingBatches.clear();
    }

    cleanupSocket(sock) {
        if (!sock) return;
        try {
            sock.ev?.removeAllListeners?.("creds.update");
            sock.ev?.removeAllListeners?.("connection.update");
            sock.ev?.removeAllListeners?.("messages.upsert");
        } catch {
            // ignore cleanup errors
        }
        try {
            if (typeof sock.end === "function") sock.end(undefined);
            else sock.ws?.close?.();
        } catch {
            // ignore close errors
        }
    }

    settlePairingWaiter(error, value) {
        const waiter = this.pairingWaiter;
        if (!waiter) return;
        this.pairingWaiter = null;
        clearTimeout(waiter.timer);
        if (error) waiter.reject(error);
        else waiter.resolve(value);
    }

    async resolveVersion({ forceRefresh = false } = {}) {
        const ageMs = this.cachedVersion ? this.now() - this.cachedVersion.fetchedAt : Infinity;
        if (!forceRefresh && this.cachedVersion && ageMs < VERSION_CACHE_TTL_MS) {
            return this.cachedVersion.version;
        }

        const resolved = await this.fetchVersion();
        const version = Array.isArray(resolved?.version) ? resolved.version : DEFAULT_CONNECTION_CONFIG.version;
        const source = resolved?.source ?? "unknown";
        if (source !== "bundled") {
            this.cachedVersion = { version, source, fetchedAt: this.now() };
        }
        this.currentVersion = `${version.join(".")} (${source})`;
        this.logger.log(`📱 WhatsApp using WA Web v${version.join(".")} (${source})`);
        return version;
    }

    armConnectWatchdog(sock, seq) {
        if (this.connectWatchdog) clearTimeout(this.connectWatchdog);
        this.connectWatchdog = setTimeout(() => {
            this.connectWatchdog = null;
            if (this.stopping || seq !== this.connectionSeq || sock !== this.sock) return;
            if (this.connected || this.state === "pairing") return;

            this.logger.warn(`⚠️ WhatsApp connection timed out after ${CONNECT_WATCHDOG_MS / 1000}s, restarting socket...`);
            this.lastDisconnect = {
                at: new Date(this.now()).toISOString(),
                statusCode: DisconnectReason.timedOut,
                reason: "connectWatchdog",
                label: "连接握手超时（60s 无响应），正在重新拉起连接",
                message: "Connect watchdog timeout",
                willRetry: true,
                nextRetryAt: null,
            };
            this.cleanupSocket(sock);
            if (this.sock === sock) this.sock = null;
            this.scheduleReconnect(this.nextBackoffDelay());
            this.notifyStateChange();
        }, CONNECT_WATCHDOG_MS);
        this.connectWatchdog.unref?.();
    }

    nextBackoffDelay() {
        return Math.min(1000 * 2 ** this.reconnectAttempts++, MAX_RECONNECT_DELAY_MS);
    }

    scheduleReconnect(delay, { forceRefreshVersion = false } = {}) {
        if (this.stopping) return;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.state = "reconnecting";
        if (this.lastDisconnect) {
            this.lastDisconnect.willRetry = true;
            this.lastDisconnect.nextRetryAt = new Date(this.now() + delay).toISOString();
        }

        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (this.stopping) return;
            this.connect({ forceRefreshVersion }).catch((error) => {
                this.logger.error("❌ WhatsApp reconnect attempt failed:", error);
                if (this.stopping) return;
                this.lastDisconnect = {
                    at: new Date(this.now()).toISOString(),
                    statusCode: null,
                    reason: "connectError",
                    label: `重连启动失败：${error?.message ?? error}`,
                    message: String(error?.message ?? error),
                    willRetry: true,
                    nextRetryAt: null,
                };
                this.scheduleReconnect(this.nextBackoffDelay(), { forceRefreshVersion });
            });
        }, delay);
        this.reconnectTimer.unref?.();
    }

    async connect({ forceRefreshVersion = false, pairingPhone = null } = {}) {
        if (this.stopping) return;
        const seq = ++this.connectionSeq;
        this.clearTimers();

        const previous = this.sock;
        this.sock = null;
        this.connected = false;
        this.pairingRequested = false;
        if (previous) this.cleanupSocket(previous);

        this.state = pairingPhone ? "pairing" : "connecting";

        const [version, { state, saveCreds }] = await Promise.all([
            this.resolveVersion({ forceRefresh: forceRefreshVersion }),
            this.loadAuthState(this.config.WHATSAPP_AUTH_DIR),
        ]);

        // Another connect() / reconnect() / stop() superseded this attempt while awaiting async work
        if (this.stopping || seq !== this.connectionSeq) return;

        const cachedKeys = typeof makeCacheableSignalKeyStore === "function" && state?.keys
            ? makeCacheableSignalKeyStore(state.keys, this.baileysLogger)
            : state?.keys;

        const sock = this.createSocket({
            version,
            auth: { creds: state.creds, keys: cachedKeys },
            logger: this.baileysLogger,
            keepAliveIntervalMs: KEEP_ALIVE_INTERVAL_MS,
            connectTimeoutMs: CONNECT_TIMEOUT_MS,
            // Keep notifications on your phone, keep initial LID bootstrap while skipping old chat history
            markOnlineOnConnect: false,
            syncFullHistory: false,
            shouldSyncHistoryMessage: shouldSyncWhatsAppHistory,
            shouldIgnoreJid: (jid) => shouldIgnoreWhatsAppJid(jid, this.getBillRecipient?.() ?? this.config.BILL_RECIPIENT),
            // Don't echo the bot's own sends back as incoming messages
            emitOwnEvents: false,
        });
        this.sock = sock;
        if (pairingPhone) this.activePairingPhone = pairingPhone;
        this.armConnectWatchdog(sock, seq);

        sock.ev.on("creds.update", saveCreds);
        sock.ev.on("connection.update", (update) => this.onConnectionUpdate(sock, update));
        sock.ev.on("messages.upsert", ({ messages, type }) => {
            // "notify" = just arrived. "append" is history, offline backlog or our own sends.
            if (type !== "notify") return;
            for (const raw of messages) {
                const incoming = this.normalize(raw);
                if (incoming) this.dispatch(incoming);
            }
        });
    }

    /**
     * Delivers self-chat messages to `this.onMessage`, coalescing multi-photo bursts
     * (e.g. selecting 3 bill photos from the gallery) within `WHATSAPP_DEBOUNCE_MS`.
     */
    dispatch(incoming) {
        if (!this.onMessage) return;
        const debounceMs = this.config.WHATSAPP_DEBOUNCE_MS ?? 0;
        const chatId = incoming.conversationId;
        const existing = this.pendingBatches.get(chatId);
        const shouldDebounce = debounceMs > 0 && (
            Boolean(existing) ||
            (incoming.images?.length ?? 0) > 0
        );

        if (!shouldDebounce) {
            this.onMessage(incoming);
            return;
        }

        const batch = existing ?? { items: [], timer: null };
        batch.items.push(incoming);
        if (batch.timer) clearTimeout(batch.timer);
        batch.timer = setTimeout(() => {
            this.pendingBatches.delete(chatId);
            this.onMessage?.(mergeWhatsAppBatch(batch.items));
        }, debounceMs);
        batch.timer.unref?.();
        this.pendingBatches.set(chatId, batch);
    }

    async onConnectionUpdate(sock, { connection, lastDisconnect, qr }) {
        if (sock !== this.sock) return; // an old socket we already replaced

        // Not linked yet: the socket is ready to pair as soon as it offers a QR code
        if (qr && !sock.authState?.creds?.registered && !this.pairingRequested) {
            this.pairingRequested = true;
            this.justPaired = true;
            this.state = "pairing";
            if (this.connectWatchdog) {
                clearTimeout(this.connectWatchdog);
                this.connectWatchdog = null;
            }
            await this.requestPairingCode(sock, this.activePairingPhone);
        }

        if (connection === "open") {
            this.clearTimers();
            this.connected = true;
            this.state = "connected";
            this.reconnectAttempts = 0;
            this.consecutiveConflicts = 0;
            this.pairingCode = null;
            this.activePairingPhone = null;
            this.connectedAt = new Date(this.now()).toISOString();
            this.lastDisconnect = null;
            this.settlePairingWaiter(null, null);
            this.logger.log(`✅ WhatsApp connected as ${sock.user?.id}`);
            this.notifyStateChange();

            // Send a one-time usage guide right after a fresh device link completes
            if (this.justPaired) {
                this.justPaired = false;
                if (sock.user?.id && typeof sock.sendMessage === "function") {
                    const selfJid = toJid(sock.user.id.split(":")[0]);
                    sock.sendMessage(selfJid, { text: BOT_PREFIX + WHATSAPP_WELCOME_TEXT }).catch((error) => {
                        this.logger.warn("⚠️ Failed to send WhatsApp welcome guide:", error?.message ?? error);
                    });
                }
            }
            return;
        }

        if (connection === "close") {
            this.clearTimers();
            this.connected = false;
            if (this.stopping) {
                this.state = "disconnected";
                return;
            }

            const err = lastDisconnect?.error;
            const status = err?.output?.statusCode;
            const detail = describeDisconnect(status);
            const message = err?.message ?? "";

            this.lastDisconnect = {
                at: new Date(this.now()).toISOString(),
                statusCode: status ?? null,
                reason: detail.reason,
                label: detail.label,
                message,
                willRetry: false,
                nextRetryAt: null,
            };

            if (detail.terminal) {
                this.state = "logged_out";
                this.justPaired = false;
                this.pairingCode = null;
                this.settlePairingWaiter(new Error(detail.label));
                this.logger.error(`❌ WhatsApp disconnected (${status}): ${detail.label}`);
                this.notifyStateChange();
                return;
            }

            if (detail.conflict) {
                this.consecutiveConflicts++;
                if (this.consecutiveConflicts >= MAX_CONSECUTIVE_CONFLICTS) {
                    this.state = "conflict";
                    this.settlePairingWaiter(new Error(detail.label));
                    this.logger.error(
                        `❌ WhatsApp session conflict (${status}) repeated ${this.consecutiveConflicts} times; ` +
                        "auto-reconnect paused to avoid kick-loop. Stop the other instance and click Reconnect in /admin."
                    );
                    this.notifyStateChange();
                    return;
                }
                this.logger.warn(
                    `⚠️ WhatsApp disconnected (${status}: ${detail.reason}), retrying once in ${CONFLICT_RETRY_DELAY_MS / 1000}s`
                );
                this.scheduleReconnect(CONFLICT_RETRY_DELAY_MS);
                this.notifyStateChange();
                return;
            }

            this.consecutiveConflicts = 0;

            if (detail.refreshVersion) {
                this.cachedVersion = null; // Force live WA Web version fetch on next attempt
            }

            // restartRequired (515) is a normal step right after linking: reconnect immediately
            const delay = detail.immediate ? 0 : this.nextBackoffDelay();
            if (delay || detail.refreshVersion) {
                const suffix = message ? ` — ${message}` : "";
                this.logger.warn(
                    `⚠️ WhatsApp disconnected (${status ?? "unknown"} ${detail.reason}${suffix}), retrying in ${delay / 1000}s`
                );
            }
            this.scheduleReconnect(delay, { forceRefreshVersion: Boolean(detail.refreshVersion) });
            this.notifyStateChange();
        }
    }

    async requestPairingCode(sock, phoneOverride = null) {
        const rawPhone = String(phoneOverride || this.config.WHATSAPP_PHONE || "").replace(/\D/g, "");
        if (!rawPhone) {
            const err = new Error("未配置 WHATSAPP_PHONE，无法申请配对码");
            this.logger.error("❌", err.message);
            this.settlePairingWaiter(err);
            return null;
        }

        try {
            const code = await sock.requestPairingCode(rawPhone);
            const pretty = code.match(/.{1,4}/g).join("-");
            this.pairingCode = {
                code: pretty,
                requestedAt: new Date(this.now()).toISOString(),
            };
            this.settlePairingWaiter(null, this.pairingCode);
            this.logger.log([
                "",
                "📱 WhatsApp pairing code: " + pretty,
                "   On your phone: WhatsApp → Settings → Linked devices → Link a device",
                "   → \"Link with phone number instead\", then enter the code above.",
                "",
            ].join("\n"));
            return this.pairingCode;
        } catch (error) {
            this.logger.error("❌ Could not get a WhatsApp pairing code:", error.message);
            this.settlePairingWaiter(error);
            return null;
        }
    }

    /**
     * Immediately drops any stale socket / backoff timer, refreshes WA Web version,
     * and reconnects using the existing auth folder (no re-pairing required).
     */
    async reconnect({ refreshVersion = true } = {}) {
        if (this.stopping) throw new Error("WhatsApp 适配器正在停止");
        if (this.repairInProgress) throw new Error("正在重新配对中，请稍候");

        this.reconnectAttempts = 0;
        this.consecutiveConflicts = 0;
        this.pairingCode = null;
        this.activePairingPhone = null;
        this.lastDisconnect = null;
        if (refreshVersion) this.cachedVersion = null;

        await this.ensureAuthDir();
        await this.connect({ forceRefreshVersion: refreshVersion });
        return this.getConnectionInfo();
    }

    /**
     * Wipes the saved WhatsApp session, reconnects with the latest WA Web version,
     * and waits for a fresh 8-character pairing code to display in /admin.
     */
    async repair({ phone = null, timeoutMs = 25_000 } = {}) {
        if (this.stopping) throw new Error("WhatsApp 适配器正在停止");
        if (this.repairInProgress) throw new Error("正在重新配对中，请稍候");

        const targetPhone = String(phone || this.config.WHATSAPP_PHONE || "").replace(/\D/g, "");
        if (!targetPhone) throw new Error("请先在 .env 配置 WHATSAPP_PHONE 或输入手机号（含国家码，纯数字）");

        this.repairInProgress = true;
        this.settlePairingWaiter(new Error("已发起新的重新配对请求"));

        try {
            this.connectionSeq++;
            this.clearTimers();
            const previous = this.sock;
            this.sock = null;
            this.connected = false;
            if (previous) this.cleanupSocket(previous);

            this.reconnectAttempts = 0;
            this.consecutiveConflicts = 0;
            this.pairingCode = null;
            this.lastDisconnect = null;
            this.cachedVersion = null;
            this.state = "pairing";

            await rm(this.config.WHATSAPP_AUTH_DIR, { recursive: true, force: true });
            await this.ensureAuthDir();

            const waitForCode = new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    this.pairingWaiter = null;
                    reject(new Error("获取配对码超时（25s），请查看服务器日志或点击重试"));
                }, timeoutMs);
                timer.unref?.();
                this.pairingWaiter = { resolve, reject, timer };
            });

            await this.connect({ forceRefreshVersion: true, pairingPhone: targetPhone });
            const pairingCode = await waitForCode;
            return { pairingCode, status: this.getConnectionInfo() };
        } finally {
            this.repairInProgress = false;
        }
    }

    /** Detailed state for the authenticated /admin WhatsApp control panel. */
    getConnectionInfo() {
        const phone = String(this.config.WHATSAPP_PHONE || "").replace(/\D/g, "");
        const maskedPhone = phone.length >= 6
            ? `${phone.slice(0, 3)}****${phone.slice(-4)}`
            : (phone ? "已配置" : null);

        return {
            enabled: true,
            connected: this.connected,
            state: this.state,
            user: this.sock?.user?.id ?? null,
            version: this.currentVersion,
            connectedAt: this.connectedAt,
            reconnectAttempts: this.reconnectAttempts,
            lastDisconnect: this.lastDisconnect ? { ...this.lastDisconnect } : null,
            pairingCode: this.pairingCode ? { ...this.pairingCode } : null,
            phoneConfigured: Boolean(phone),
            maskedPhone,
        };
    }

    /** Short non-sensitive reason string shown on /status and Discord /status when not connected. */
    getStatusSummary() {
        if (this.connected) return null;
        if (this.state === "pairing") return "等待手机输入配对码（请在 /admin 查看）";
        if (this.lastDisconnect?.label) return this.lastDisconnect.label;
        if (this.state === "connecting") return "正在连接中";
        return null;
    }

    /** Baileys message -> IncomingMessage (see core/router.js), or null to ignore it. */
    normalize(raw) {
        if (!isOwnSelfChatMessage(raw.key, this.sock?.user)) return null;
        if (raw.key?.id && this.sentMessageIds.has(raw.key.id)) return null;

        const content = normalizeMessageContent(raw.message);
        if (!content) return null;

        const text = messageText(content);
        if (text.startsWith(BOT_PREFIX.trim()) || isGeneratedBillTemplate(text)) return null;

        const media = content.imageMessage ?? content.documentMessage;
        const mimeType = media?.mimetype ?? "";
        const maxBytes = this.config.MAX_ATTACHMENT_BYTES ?? DEFAULT_MAX_BYTES;
        const mediaBytes = Number(media?.fileLength?.low ?? media?.fileLength ?? 0);
        const images = SUPPORTED_ATTACHMENT.test(mimeType)
            ? [{
                mimeType: mimeType.split(";")[0],
                load: () => {
                    if (maxBytes > 0 && Number.isFinite(mediaBytes) && mediaBytes > maxBytes) {
                        return Promise.reject(new AttachmentTooLargeError(maxBytes, mediaBytes));
                    }
                    return downloadMediaMessage(raw, "buffer", {}, {
                        logger: this.baileysLogger,
                        reuploadRequest: this.sock.updateMediaMessage,
                    }).then((buf) => {
                        if (maxBytes > 0 && buf.byteLength > maxBytes) {
                            throw new AttachmentTooLargeError(maxBytes, buf.byteLength);
                        }
                        return buf;
                    });
                },
            }]
            : [];

        if (!text && images.length === 0) return null;

        const chat = raw.key.remoteJid;
        return {
            platform: this.name,
            conversationId: chat,
            userId: chat,
            isGroup: false,
            text,
            images,
            reply: (reply, opts) => this.sendText(chat, opts?.raw ? reply : BOT_PREFIX + reply),
        };
    }

    trackSentId(id) {
        if (!id) return;
        this.sentMessageIds.add(id);
        if (this.sentMessageIds.size > MAX_TRACKED_SENT_IDS) {
            const oldest = this.sentMessageIds.values().next().value;
            this.sentMessageIds.delete(oldest);
        }
    }

    async sendText(jid, text) {
        if (!this.connected) throw new Error("WhatsApp is not connected");
        const sent = await this.sock.sendMessage(jid, { text });
        this.trackSentId(sent?.key?.id);
        return sent;
    }

    /** Send to anyone: a phone number with country code ("60123456789") or a full JID. */
    async send(conversationId, text) {
        const jid = toJid(conversationId);
        const isSelf = isOwnSelfChatMessage({ fromMe: true, remoteJid: jid }, this.sock?.user);
        const content = isSelf && !String(text).startsWith(BOT_PREFIX.trim()) ? BOT_PREFIX + text : text;
        return this.sendText(jid, content);
    }

    mention() {
        return "";
    }

    /** Cleanly closes the WhatsApp socket during shutdown without triggering reconnects. */
    stop() {
        this.stopping = true;
        this.connectionSeq++;
        this.connected = false;
        this.state = "disconnected";
        this.pairingCode = null;
        this.activePairingPhone = null;
        this.settlePairingWaiter(new Error("WhatsApp 适配器已停止"));
        this.clearTimers();
        const sock = this.sock;
        this.sock = null;
        this.cleanupSocket(sock);
    }
}
