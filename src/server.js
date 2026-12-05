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
 * - ADMIN_PASSWORD set: HTTP Basic auth.
 * - not set: only direct requests from this machine (anything that came through
 *   a tunnel or reverse proxy carries a forwarding header and is rejected).
 */
export function adminGuard({ user, password }) {
    return (req, res, next) => {
        if (password) {
            const header = req.headers.authorization ?? "";
            const [scheme, encoded] = header.split(" ");
            const [name, ...rest] = Buffer.from(encoded ?? "", "base64").toString().split(":");
            if (scheme === "Basic" && safeEqual(name, user) && safeEqual(rest.join(":"), password)) {
                return next();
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
 * @param {object} [options.whatsapp] WhatsAppAdapter instance for quick reconnect / re-pair in /admin
 * @param {(channelId: string) => void} [options.onPauseAmbient]
 * @param {() => void} [options.onPauseAllAmbient]
 * @param {() => Promise<object>} [options.getStatus] enables the / and /status pages
 * @returns {import("node:http").Server}
 */
export default function startServer({ routes = [], models, listModels, whatsapp, onPauseAmbient, onPauseAllAmbient, getStatus } = {}) {
    const app = express();

    app.get("/health", (req, res) => {
        res.json({ status: "healthy", uptime: process.uptime() });
    });

    // Webhook routers are mounted before any body parser so they can verify raw-body signatures
    for (const { path, router } of routes) app.use(path, router);

    const guard = adminGuard({ user: config.ADMIN_USER, password: config.ADMIN_PASSWORD });
    if (getStatus) {
        app.use(statusRoutes({ getStatus, guard: config.STATUS_REQUIRE_AUTH ? guard : undefined }));
    }
    if (models) app.use("/admin", guard, adminRoutes({ models, listModels, whatsapp, onPauseAmbient, onPauseAllAmbient }));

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
