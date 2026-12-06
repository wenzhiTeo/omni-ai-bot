import test from "node:test";
import assert from "node:assert/strict";
import { GeminiService } from "../src/services/gemini.js";
import { isHardRequest } from "../src/services/difficulty.js";

const KEYS = [{ name: "a", key: "ka" }, { name: "b", key: "kb" }, { name: "c", key: "kc" }];
const silent = { warn() {} };

function apiError(status, message = "") {
    return Object.assign(new Error(message || `HTTP ${status}`), { status });
}

/**
 * `failures` maps "key|model" to an error thrown for that pair (or a function returning one).
 * Every call is recorded as "key|model".
 */
function setup({ failures = {}, settings = { model: "lite" }, now = () => 0, ...options } = {}) {
    const calls = [];
    const requests = [];
    const service = new GeminiService({
        apiKeys: KEYS,
        model: "env-model",
        hardModel: "hydrogen",
        hardThinkingLevel: "low",
        fallbackModels: ["flash38", "lite", "gemma-4-31b-it"],
        maxOutputTokens: 100,
        getSettings: async () => settings,
        createClient: (key) => ({
            models: {
                async generateContent(req) {
                    const id = `${key}|${req.model}`;
                    calls.push(id);
                    requests.push(req);
                    const failure = failures[id];
                    if (failure) throw typeof failure === "function" ? failure() : failure;
                    return { text: `ok from ${id}` };
                },
            },
        }),
        now,
        logger: silent,
        ...options,
    });
    return { service, calls, requests };
}

test("simple requests use the first key on the default model", async () => {
    const { service, calls, requests } = setup();
    assert.equal(await service.generate({ text: "hi" }), "ok from ka|lite");
    assert.deepEqual(calls, ["ka|lite"]);
    assert.equal(requests[0].config.thinkingConfig, undefined);
});

test("a rate-limited key hands the same model to the next key", async () => {
    const { service, calls } = setup({ failures: { "ka|lite": apiError(429) } });
    assert.equal(await service.generate({ text: "hi" }), "ok from kb|lite");
    assert.deepEqual(calls, ["ka|lite", "kb|lite"]);
});

test("the model steps down only after every key is rate-limited", async () => {
    const { service, calls } = setup({
        failures: { "ka|lite": apiError(429), "kb|lite": apiError(429), "kc|lite": apiError(503) },
    });
    assert.equal(await service.generate({ text: "hi" }), "ok from ka|flash38");
    assert.deepEqual(calls, ["ka|lite", "kb|lite", "kc|lite", "ka|flash38"]);
});

test("hard requests start at the hard model with its thinking level", async () => {
    const { service, calls, requests } = setup();
    await service.generate({ text: "x", tier: "hard" });
    assert.deepEqual(calls, ["ka|hydrogen"]);
    assert.deepEqual(requests[0].config.thinkingConfig, { thinkingLevel: "LOW" });
});

test("hard requests step down through the fallback chain", async () => {
    const failures = {};
    for (const k of ["ka", "kb", "kc"]) failures[`${k}|hydrogen`] = apiError(429);
    const { service, calls, requests } = setup({ failures });
    assert.equal(await service.generate({ text: "x", tier: "hard" }), "ok from ka|flash38");
    assert.equal(calls.length, 4);
    assert.equal(requests[3].config.thinkingConfig, undefined, "thinking level is only for the hard model");
});

test("a rate-limited key is skipped until its retryDelay passes", async () => {
    let clock = 0;
    const once = { "ka|lite": apiError(429, '{"retryDelay": "20s"}') };
    const { service, calls } = setup({ failures: once, now: () => clock });
    await service.generate({ text: "hi" });
    delete once["ka|lite"];

    calls.length = 0;
    clock = 19_000;
    await service.generate({ text: "hi" });
    assert.deepEqual(calls, ["kb|lite"], "still cooling down");

    calls.length = 0;
    clock = 21_000;
    await service.generate({ text: "hi" });
    assert.deepEqual(calls, ["ka|lite"], "back in rotation");
});

test("cooldown is per model: a key limited on one model still serves others", async () => {
    const { service, calls } = setup({ failures: { "ka|hydrogen": apiError(429) } });
    await service.generate({ text: "x", tier: "hard" });
    calls.length = 0;
    await service.generate({ text: "hi" });
    assert.deepEqual(calls, ["ka|lite"]);
});

test("an invalid key is skipped for every model", async () => {
    const { service, calls } = setup({ failures: { "ka|lite": apiError(403) } });
    await service.generate({ text: "hi" });
    calls.length = 0;
    await service.generate({ text: "x", tier: "hard" });
    assert.deepEqual(calls, ["kb|hydrogen"]);
});

test("a key out of prepaid credit (402) is skipped like an invalid key", async () => {
    const { service, calls } = setup({ failures: { "ka|lite": apiError(402) } });
    assert.equal(await service.generate({ text: "hi" }), "ok from kb|lite");
    calls.length = 0;
    await service.generate({ text: "x", tier: "hard" });
    assert.deepEqual(calls, ["kb|hydrogen"]);
});

test("an unknown model is skipped without trying the other keys", async () => {
    const { service, calls } = setup({ failures: { "ka|hydrogen": apiError(404) } });
    await service.generate({ text: "x", tier: "hard" });
    assert.deepEqual(calls, ["ka|hydrogen", "ka|flash38"]);
});

test("a bad request fails immediately", async () => {
    const { service, calls } = setup({ failures: { "ka|lite": apiError(400, "invalid argument") } });
    await assert.rejects(service.generate({ text: "hi" }), { status: 400 });
    assert.deepEqual(calls, ["ka|lite"]);
});

test("the last error surfaces when every key and model is exhausted", async () => {
    const failures = {};
    for (const k of ["ka", "kb", "kc"]) for (const m of ["lite", "flash38", "gemma-4-31b-it"]) failures[`${k}|${m}`] = apiError(429);
    const { service, calls } = setup({ failures });
    await assert.rejects(service.generate({ text: "hi" }), { status: 429 });
    assert.equal(calls.length, 9);
});

test("gemma gets the system prompt folded into the first user turn", async () => {
    const failures = {};
    for (const k of ["ka", "kb", "kc"]) for (const m of ["lite", "flash38"]) failures[`${k}|${m}`] = apiError(429);
    const { service, requests } = setup({ failures });
    await service.generate({ system: "SYS", history: [{ role: "user", text: "old" }, { role: "model", text: "reply" }], text: "hi" });
    const gemma = requests.at(-1);
    assert.equal(gemma.model, "gemma-4-31b-it");
    assert.equal(gemma.config.systemInstruction, undefined);
    assert.deepEqual(gemma.contents[0].parts.map((p) => p.text), ["SYS\n\n", "old"]);
    assert.equal(requests[0].config.systemInstruction, "SYS");
});

test("extractJson never falls back to gemma", async () => {
    const failures = {};
    for (const k of ["ka", "kb", "kc"]) for (const m of ["lite", "flash38"]) failures[`${k}|${m}`] = apiError(429);
    const { service, calls } = setup({ failures });
    await assert.rejects(service.extractJson({ text: "x", schema: {} }), { status: 429 });
    assert.ok(calls.every((id) => !id.includes("gemma")));
});

test("isHardRequest picks out code, 八字, analysis and long questions", () => {
    for (const text of [
        "帮我看看这个八字 甲子年 丙寅月",
        "这段代码为什么报错",
        "```js\nconsole.log(1)\n```",
        "详细分析一下这两个方案的利弊",
        "深度思考：人生的意义",
        "a".repeat(400),
    ]) assert.equal(isHardRequest(text), true, text);
    for (const text of ["你好呀", "今天吃什么", "哈哈哈好好笑", "", undefined]) {
        assert.equal(isHardRequest(text), false, String(text));
    }
});
