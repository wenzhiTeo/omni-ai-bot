import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import express from "express";
import config from "./config/index.js";
import { adminRoutes } from "./adminRoutes.js";

const safeEqual = (a, b) => {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * Protects the admin panel and status page.
 * - ADMIN_PASSWORD set: HTTP Basic auth with per-IP brute-force rate limiting.
 * - not set: only direct requests from this machine (anything that came through
 *   a tunnel or reverse proxy carries a forwarding header and is rejected).
 */
export function adminGuard({
    user,
    password,
    maxFailures = 10,
    windowMs = 15 * 60 * 1000,
    now = () => Date.now(),
}) {
    const failures = new Map();

    function clientIp(req) {
        const forwarded = req.headers?.["x-forwarded-for"];
        if (typeof forwarded === "string" && forwarded.trim()) {
            return forwarded.split(",")[0].trim();
        }
        return req.socket?.remoteAddress ?? "unknown";
    }

    function pruneFailures(ts) {
        if (failures.size <= 500) return;
        for (const [ip, entry] of failures) {
            if (ts >= entry.resetAt) failures.delete(ip);
        }
    }

    return (req, res, next) => {
        if (password) {
            const ip = clientIp(req);
            const ts = now();
            const record = failures.get(ip);
            if (record && ts >= record.resetAt) failures.delete(ip);

            const active = failures.get(ip);
            if (active && active.count >= maxFailures) {
                const retryAfterSec = Math.max(1, Math.ceil((active.resetAt - ts) / 1000));
                res.set("Retry-After", String(retryAfterSec));
                return res.status(429).send("Too many failed login attempts. Try again later.");
            }

            const header = req.headers.authorization ?? "";
            const [scheme, encoded] = header.split(" ");
            const [name, ...rest] = Buffer.from(encoded ?? "", "base64").toString().split(":");
            if (scheme === "Basic" && safeEqual(name, user) && safeEqual(rest.join(":"), password)) {
                failures.delete(ip);
                return next();
            }

            // Only count wrong credentials, not the browser's initial unauthenticated challenge probe
            if (header) {
                pruneFailures(ts);
                const nextEntry = active
                    ? { count: active.count + 1, resetAt: active.resetAt }
                    : { count: 1, resetAt: ts + windowMs };
                failures.set(ip, nextEntry);
            }
            res.set("WWW-Authenticate", 'Basic realm="admin"');
            return res.status(401).send("Authentication required");
        }

        const address = req.socket.remoteAddress ?? "";
        const isLocal = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address);
        const isForwarded = req.headers["x-forwarded-for"] || req.headers.forwarded;
        if (isLocal && !isForwarded) return next();
        return res.status(403).send("Admin panel is local-only. Set ADMIN_PASSWORD to enable remote access.");
    };
}

const STATUS_PAGE = fileURLToPath(new URL("./web/status.html", import.meta.url));
const BILL_PAGE = fileURLToPath(new URL("./web/bill.html", import.meta.url));

/**
 * GET /bill (lightweight copy-paste bill template generator) and GET /bill/config.json.
 */
export function billRoutes({ getBillConfig, guard } = {}) {
    const router = express.Router();
    const middleware = guard ? [guard] : [];
    router.get("/bill", ...middleware, (req, res) => res.sendFile(BILL_PAGE));
    router.get("/bill/config.json", ...middleware, async (req, res, next) => {
        try {
            const cfg = (await getBillConfig?.()) ?? { people: config.BILL_SPLIT, defaults: config.BILL_DEFAULTS || "" };
            res.set("Cache-Control", "no-store").json({
                people: cfg.people ?? 2,
                defaults: cfg.defaults ?? "",
            });
        } catch (error) {
            next(error);
        }
    });
    return router;
}

/**
 * GET / and GET /status (the status page) plus GET /status.json (what it polls).
 * Pass `guard` to protect them, or omit `guard` for public read-only access.
 * @param {{ getStatus: () => Promise<object>, guard?: express.RequestHandler }} options
 */
export function statusRoutes({ getStatus, guard }) {
    const router = express.Router();
    const middleware = guard ? [guard] : [];
    const sendPage = (req, res) => res.sendFile(STATUS_PAGE);
    router.get("/", ...middleware, sendPage);
    router.get("/status", ...middleware, sendPage);
    router.get("/status.json", ...middleware, async (req, res, next) => {
        try {
            res.set("Cache-Control", "no-store").json(await getStatus());
        } catch (error) {
            next(error);
        }
    });
    return router;
}

/**
 * Starts the lightweight Express web server (/health, /, /status, /admin).
 *
 * @param {object} [options]
 * @param {{path: string, router: express.Router}[]} [options.routes] extra routers, e.g. platform webhooks
 * @param {{ Setting, ChannelPersonality, Prompt, Message, Reminder, Bill }} [options.models]
 * @param {() => Promise<object[]>} [options.listModels]
 * @param {object} [options.geminiUsage] see adminRoutes
 * @param {object} [options.whatsapp] WhatsAppAdapter instance for quick reconnect / re-pair in /admin
 * @param {(channelId: string) => Promise<{channelName?: string, guildName?: string}|null>} [options.resolveChannelMeta]
 * @param {(targetPath: string) => Promise<string>} [options.createBackup]
 * @param {(channelId: string) => void} [options.onPauseAmbient]
 * @param {() => void} [options.onPauseAllAmbient]
 * @param {() => Promise<object>} [options.getStatus] enables the / and /status pages
 * @returns {import("node:http").Server}
 */
export default function startServer({
    routes = [],
    models,
    memoService,
    listModels,
    geminiUsage,
    whatsapp,
    resolveChannelMeta,
    createBackup,
    onPauseAmbient,
    onPauseAllAmbient,
    getStatus,
} = {}) {
    const app = express();

    app.get("/health", (req, res) => {
        res.json({ status: "healthy", uptime: process.uptime() });
    });

    // Webhook routers are mounted before any body parser so they can verify raw-body signatures
    for (const { path, router } of routes) app.use(path, router);

    const guard = adminGuard({ user: config.ADMIN_USER, password: config.ADMIN_PASSWORD });
    app.use(billRoutes({
        getBillConfig: models?.Setting
            ? async () => {
                const s = await models.Setting.current();
                return {
                    people: s?.billSplit ?? config.BILL_SPLIT,
                    defaults: s?.billDefaults ?? config.BILL_DEFAULTS ?? "",
                };
            }
            : undefined,
        guard: config.STATUS_REQUIRE_AUTH ? guard : undefined,
    }));
    if (getStatus) {
        app.use(statusRoutes({ getStatus, guard: config.STATUS_REQUIRE_AUTH ? guard : undefined }));
    }
    if (models) {
        app.use("/admin", guard, adminRoutes({
            models,
            memoService,
            listModels,
            geminiUsage,
            whatsapp,
            resolveChannelMeta,
            createBackup,
            onPauseAmbient,
            onPauseAllAmbient,
        }));
    }

    return app.listen(config.ADMIN_PORT, () => {
        console.log(`✅ Express server running on port ${config.ADMIN_PORT}`);
        const access = config.ADMIN_PASSWORD ? "" : " (local-only, set ADMIN_PASSWORD for remote access)";
        if (models) console.log(`📊 Admin: http://localhost:${config.ADMIN_PORT}/admin${access}`);
        if (getStatus) {
            const statusAccess = config.STATUS_REQUIRE_AUTH ? access : " (public)";
            console.log(`🩺 Status: http://localhost:${config.ADMIN_PORT}/${statusAccess}`);
        }
    });
}
