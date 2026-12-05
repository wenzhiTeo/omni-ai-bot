import { duration } from "../utils/format.js";

const DEFAULT_GRACE_MS = 5 * 60 * 1000;

/**
 * Watches WhatsApp connection transitions and sends deduplicated outage/recovery
 * notifications to a configured Discord channel (via /admin Settings or DISCORD_ALERT_CHANNEL_ID).
 *
 * - Terminal / conflict states (401, 403, 411, 440 conflict): alert immediately.
 * - Transient drops (405, 408, 428, 500, 503): wait `graceMs` before alerting so brief blips stay quiet.
 * - Recovery after an alert was sent: send one "back online" notice with downtime duration.
 */
export function createWhatsAppAlertMonitor({
    getAlertChannelId,
    sendAlert,
    graceMs = DEFAULT_GRACE_MS,
    now = () => Date.now(),
    logger = console,
}) {
    let graceTimer = null;
    let outageStartedAt = null;
    let outageAlerted = false;
    let lastAlertKey = null;
    let latestInfo = null;

    function clearGraceTimer() {
        if (graceTimer) {
            clearTimeout(graceTimer);
            graceTimer = null;
        }
    }

    async function dispatch(text) {
        try {
            const channelId = String((await getAlertChannelId?.()) ?? "").trim();
            if (!channelId) return false;
            await sendAlert(channelId, text);
            return true;
        } catch (error) {
            logger.error("❌ Failed to send WhatsApp alert to Discord:", error?.message ?? error);
            return false;
        }
    }

    function formatOutageMessage(info) {
        const last = info.lastDisconnect;
        const code = last?.statusCode ? ` (${last.statusCode})` : "";
        const reason = last?.label || `连接断开 (${info.state})`;
        const elapsedSec = outageStartedAt ? Math.max(0, Math.floor((now() - outageStartedAt) / 1000)) : 0;
        const elapsedLine = elapsedSec >= 5 ? `\n已离线：${duration(elapsedSec)}` : "";
        return [
            `🚨 **WhatsApp 掉线告警**${code}`,
            `原因：${reason}${elapsedLine}`,
            "处理：请打开管理后台 `/admin#whatsapp` 一键刷新重连或重新配对。",
        ].join("\n");
    }

    async function triggerOutageAlert(info, alertKey) {
        outageAlerted = true;
        lastAlertKey = alertKey;
        await dispatch(formatOutageMessage(info));
    }

    function handleState(info) {
        if (!info) return;
        latestInfo = info;

        // Connected: cancel pending grace timer and send recovery notice if we had alerted
        if (info.connected) {
            clearGraceTimer();
            const wasAlerted = outageAlerted;
            const startedAt = outageStartedAt;
            outageStartedAt = null;
            outageAlerted = false;
            lastAlertKey = null;

            if (wasAlerted) {
                const elapsedSec = startedAt ? Math.max(1, Math.floor((now() - startedAt) / 1000)) : 0;
                const versionLine = info.version ? `\n协议版本：\`${info.version}\`` : "";
                void dispatch(`✅ **WhatsApp 已恢复在线**（本次离线约 ${duration(elapsedSec)}）${versionLine}`);
            }
            return;
        }

        // User is actively pairing or normal 515 post-pairing restart: don't alarm
        if (info.state === "pairing" || info.lastDisconnect?.reason === "restartRequired") {
            clearGraceTimer();
            return;
        }

        // Terminal or paused conflict state -> alert immediately (deduplicated per state)
        if (info.state === "logged_out" || info.state === "conflict") {
            clearGraceTimer();
            if (!outageStartedAt) outageStartedAt = now();
            if (!outageAlerted || lastAlertKey !== info.state) {
                void triggerOutageAlert(info, info.state);
            }
            return;
        }

        // Transient disconnect / reconnecting -> wait graceMs before alarming
        if (info.state === "reconnecting" || info.state === "disconnected") {
            if (!outageStartedAt) outageStartedAt = now();
            if (outageAlerted || graceTimer) return;

            graceTimer = setTimeout(() => {
                graceTimer = null;
                if (!latestInfo || latestInfo.connected || latestInfo.state === "pairing" || outageAlerted) return;
                const key = latestInfo.lastDisconnect?.reason ?? latestInfo.state;
                void triggerOutageAlert(latestInfo, key);
            }, graceMs);
            graceTimer.unref?.();
        }
    }

    return {
        handleState,
        stop() {
            clearGraceTimer();
        },
        state() {
            return { outageStartedAt, outageAlerted, lastAlertKey };
        },
    };
}
