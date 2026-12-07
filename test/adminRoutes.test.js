import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { adminRoutes } from "../src/adminRoutes.js";
import { createTestDb } from "./helpers.js";

async function serve({ guard = (req, res, next) => next(), listModels, whatsapp, resolveChannelMeta, createBackup } = {}) {
    const models = await createTestDb();
    await models.Prompt.seedDefaults();
    await models.Setting.seedDefaults({ model: "gemini-2.5-flash", maxOutputTokens: 4096, historyLimit: 20 });

    const pausedChannels = [];
    let pausedAllCount = 0;

    const app = express();
    app.use("/admin", guard, adminRoutes({
        models,
        listModels,
        whatsapp,
        resolveChannelMeta,
        createBackup,
        onPauseAmbient: (id) => pausedChannels.push(id),
        onPauseAllAmbient: () => { pausedAllCount++; },
    }));

    const server = await new Promise((resolve) => {
        const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const close = () => new Promise((resolve) => server.close(resolve));
    return { base, models, pausedChannels, getPausedAllCount: () => pausedAllCount, close };
}

test("admin page serves HTML behind guard and redirects legacy AdminJS URLs", async () => {
    const open = await serve();
    const page = await fetch(`${open.base}/admin`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /AI Bot 管理后台/);

    const legacy = await fetch(`${open.base}/admin/resources/prompts`, { redirect: "manual" });
    assert.equal(legacy.status, 302);
    assert.equal(legacy.headers.get("location"), "/admin");
    await open.close();

    const closed = await serve({ guard: (req, res) => res.status(403).send("blocked") });
    assert.equal((await fetch(`${closed.base}/admin`)).status, 403);
    assert.equal((await fetch(`${closed.base}/admin/api/settings`)).status, 403);
    await closed.close();
});

test("settings API reads, validates, updates, and triggers global brake callback", async () => {
    const { base, getPausedAllCount, close } = await serve();

    const initial = await (await fetch(`${base}/admin/api/settings`)).json();
    assert.equal(initial.model_name, "gemini-2.5-flash");
    assert.equal(initial.ambient_listening_enabled, true);

    // Invalid temperature rejected with 400
    const bad = await fetch(`${base}/admin/api/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ temperature: 9 }),
    });
    assert.equal(bad.status, 400);

    // Turn off global ambient listening
    const updated = await (await fetch(`${base}/admin/api/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model_name: "gemini-2.5-pro", ambient_listening_enabled: false }),
    })).json();
    assert.equal(updated.model_name, "gemini-2.5-pro");
    assert.equal(updated.ambient_listening_enabled, false);
    assert.equal(getPausedAllCount(), 1);

    await close();
});

test("channels API creates whitelisted channels, validates duplicates, toggles switch, triggers brake, and resets", async () => {
    const { base, models, pausedChannels, close } = await serve();
    const presets = await models.Prompt.topPresets(3);

    // Invalid channel ID rejected
    const badId = await fetch(`${base}/admin/api/channels`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channelId: "#general", promptId: presets[0].id }),
    });
    assert.equal(badId.status, 400);

    // Create whitelisted channel from preset
    const createdRes = await fetch(`${base}/admin/api/channels`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channelId: "1420345550582317088", promptId: presets[1].id, ambient_enabled: true }),
    });
    assert.equal(createdRes.status, 201);
    const ch = await createdRes.json();
    assert.equal(ch.conversationKey, "discord:1420345550582317088");
    assert.equal(ch.promptId, presets[1].id);
    assert.equal(ch.title, presets[1].title);
    assert.equal(ch.configured, true);
    assert.equal(ch.ambient_enabled, true);

    // Duplicate channel rejected with 409
    const dupRes = await fetch(`${base}/admin/api/channels`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channelId: "discord:1420345550582317088", promptId: presets[0].id }),
    });
    assert.equal(dupRes.status, 409);

    // Create custom channel with ambient_enabled: false
    const customRes = await fetch(`${base}/admin/api/channels`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            channelId: "999888777666",
            title: "定制频道",
            systemPrompt: "你是测试定制助手",
            ambient_enabled: false,
        }),
    });
    assert.equal(customRes.status, 201);
    const customCh = await customRes.json();
    assert.equal(customCh.ambient_enabled, false);

    const list = await (await fetch(`${base}/admin/api/channels`)).json();
    assert.equal(list.length, 2);

    const toggled = await (await fetch(`${base}/admin/api/channels/${ch.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ambient_enabled: false }),
    })).json();
    assert.equal(toggled.ambient_enabled, false);
    assert.deepEqual(pausedChannels, ["1420345550582317088"]);

    const del = await fetch(`${base}/admin/api/channels/${ch.id}`, { method: "DELETE" });
    assert.equal(del.status, 200);
    assert.equal(await models.ChannelPersonality.count(), 1);
    await close();
});

test("prompts, messages, reminders and bills APIs support full CRUD", async () => {
    const { base, models, close } = await serve();

    // Prompts: create & activate
    const created = await (await fetch(`${base}/admin/api/prompts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "新个性", content: "测试内容", is_active: true }),
    })).json();
    assert.equal(created.title, "新个性");
    assert.equal(created.is_active, true);
    const active = await models.Prompt.getActive();
    assert.equal(active.id, created.id);

    // Messages: filter & clear one conversation (unscoped DELETE rejected)
    await models.Message.bulkCreate([
        { conversationKey: "discord:a", role: "user", text: "hi" },
        { conversationKey: "discord:a", role: "model", text: "hello" },
        { conversationKey: "whatsapp:b", role: "user", text: "yo" },
    ]);
    const filtered = await (await fetch(`${base}/admin/api/messages?conversationKey=discord:a`)).json();
    assert.equal(filtered.total, 2);
    assert.equal(filtered.conversations.length, 2);
    assert.equal((await fetch(`${base}/admin/api/messages`, { method: "DELETE" })).status, 400);
    const cleared = await (await fetch(`${base}/admin/api/messages?conversationKey=discord:a`, { method: "DELETE" })).json();
    assert.equal(cleared.deleted, 2);
    assert.equal(await models.Message.count(), 1);

    // Reminders & Bills: list & delete
    const rem = await models.Reminder.create({ platform: "discord", conversationId: "a", userId: "u", text: "喝水", dueAt: new Date() });
    assert.equal((await (await fetch(`${base}/admin/api/reminders`)).json()).length, 1);
    assert.equal((await fetch(`${base}/admin/api/reminders/${rem.id}`, { method: "DELETE" })).status, 200);

    const bill = await models.Bill.create({
        platform: "discord", year: 2026, month: 11, items: [{ name: "电费", cents: 2000 }],
        people: 2, totalCents: 1000, recipient: "c1", text: "水电费",
    });
    assert.equal((await (await fetch(`${base}/admin/api/bills`)).json()).length, 1);
    assert.equal((await fetch(`${base}/admin/api/bills/${bill.id}`, { method: "DELETE" })).status, 200);

    await close();
});

test("models API queries available Gemini models on demand", async () => {
    let calls = 0;
    const { base, close } = await serve({
        listModels: async () => {
            calls++;
            return [{ id: "gemini-2.5-flash", displayName: "Gemini 2.5 Flash", outputTokenLimit: 65536 }];
        },
    });

    assert.equal(calls, 0, "does not query Gemini until requested");
    const res = await fetch(`${base}/admin/api/models`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(calls, 1);
    assert.equal(body.models.length, 1);
    assert.equal(body.models[0].id, "gemini-2.5-flash");
    assert.ok(Date.parse(body.fetchedAt));
    await close();
});

test("whatsapp admin API reports status and triggers quick reconnect and re-pair", async () => {
    // When WhatsApp is not configured
    const off = await serve();
    const offInfo = await (await fetch(`${off.base}/admin/api/whatsapp`)).json();
    assert.equal(offInfo.enabled, false);
    assert.equal((await fetch(`${off.base}/admin/api/whatsapp/reconnect`, { method: "POST" })).status, 501);
    assert.equal((await fetch(`${off.base}/admin/api/whatsapp/repair`, { method: "POST" })).status, 501);
    await off.close();

    // When WhatsApp adapter is configured
    const calls = [];
    const whatsapp = {
        getConnectionInfo: () => ({
            enabled: true,
            connected: false,
            state: "reconnecting",
            version: "2.3000.1057536656 (wa-web)",
            lastDisconnect: { statusCode: 405, reason: "clientVersionOutdated", label: "405 客户端版本过旧" },
        }),
        reconnect: async (opts) => {
            calls.push({ action: "reconnect", opts });
            return { enabled: true, connected: false, state: "connecting" };
        },
        repair: async (opts) => {
            calls.push({ action: "repair", opts });
            return { pairingCode: { code: "WXYZ-9876" }, status: { enabled: true, connected: false, state: "pairing" } };
        },
    };
    const on = await serve({ whatsapp });

    const info = await (await fetch(`${on.base}/admin/api/whatsapp`)).json();
    assert.equal(info.enabled, true);
    assert.equal(info.lastDisconnect.statusCode, 405);

    const reconn = await (await fetch(`${on.base}/admin/api/whatsapp/reconnect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshVersion: true }),
    })).json();
    assert.equal(reconn.state, "connecting");
    assert.deepEqual(calls[0], { action: "reconnect", opts: { refreshVersion: true } });

    const repair = await (await fetch(`${on.base}/admin/api/whatsapp/repair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
    })).json();
    assert.equal(repair.pairingCode.code, "WXYZ-9876");
    assert.equal(calls[1].action, "repair");
    await on.close();
});

test("admin API updates bill/alert settings, enriches Discord channel names, and downloads SQLite backup", async () => {
    const { writeFile } = await import("node:fs/promises");
    const { base, models, close } = await serve({
        resolveChannelMeta: async (id) => (id === "1420345550582317088" ? { channelName: "日常闲聊", guildName: "好友群" } : null),
        createBackup: async (targetPath) => {
            await writeFile(targetPath, "SQLITE-SNAPSHOT");
            return targetPath;
        },
    });

    // Reject non-numeric alert_channel_id
    const badAlert = await fetch(`${base}/admin/api/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alert_channel_id: "#ops" }),
    });
    assert.equal(badAlert.status, 400);

    // Update bill_split, bill_defaults, bill_recipient, and alert_channel_id
    const updated = await (await fetch(`${base}/admin/api/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            bill_split: 3,
            bill_defaults: "Wi-Fi 100",
            bill_recipient: "60198765432",
            alert_channel_id: "1420345550582317088",
        }),
    })).json();
    assert.equal(updated.bill_split, 3);
    assert.equal(updated.bill_defaults, "Wi-Fi 100");
    assert.equal(updated.bill_recipient, "60198765432");
    assert.equal(updated.alert_channel_id, "1420345550582317088");

    // Memos API: create, list with enriched channel names, and delete
    const memoCreated = await fetch(`${base}/admin/api/memos`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channelId: "1420345550582317088", targetUserName: "阿明", content: "烧烤仙人" }),
    });
    assert.equal(memoCreated.status, 201);
    const memoRow = await memoCreated.json();
    const memoList = await (await fetch(`${base}/admin/api/memos?conversationKey=discord:1420345550582317088`)).json();
    assert.equal(memoList.rows.length, 1);
    assert.equal(memoList.rows[0].channelName, "日常闲聊");
    assert.equal(memoList.rows[0].targetUserName, "阿明");
    assert.equal((await fetch(`${base}/admin/api/memos/${memoRow.id}`, { method: "DELETE" })).status, 200);

    // Channels include resolved Discord channelName + guildName
    await models.ChannelPersonality.create({
        conversationKey: "discord:1420345550582317088",
        title: "黑猫",
        systemPrompt: "喵",
        configured: true,
        ambient_enabled: true,
    });
    const channels = await (await fetch(`${base}/admin/api/channels`)).json();
    assert.equal(channels[0].channelName, "日常闲聊");
    assert.equal(channels[0].guildName, "好友群");

    // Download backup snapshot
    const backup = await fetch(`${base}/admin/api/backup`);
    assert.equal(backup.status, 200);
    assert.match(backup.headers.get("content-disposition"), /simple-ai-bot-\d{4}-\d{2}-\d{2}\.sqlite/);
    assert.equal(await backup.text(), "SQLITE-SNAPSHOT");
    await close();
});
