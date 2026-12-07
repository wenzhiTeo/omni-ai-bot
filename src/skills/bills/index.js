import { formatCents, generateBillTemplate, parseItems } from "./calc.js";

function buildUsageHint({ people, defaultItemsText }) {
    const defaults = defaultItemsText ? parseItems(defaultItemsText).items : [];
    const defaultLine = defaults.length > 0
        ? `当前默认固定项：${defaults.map((i) => `${i.name} RM${formatCents(i.cents)}`).join("、")}（默认 ${people} 人均分）`
        : `当前默认按 ${people} 人均分（可在 /admin 设置每月固定项，如 Wi-Fi 100）`;

    return [
        "💸 水电费模版用法（直接返回纯净可复制文本）：",
        "• 极简（水+电）：水电费 6.5 25.6",
        "• 指定项目：水电费 9月 wifi 100 水 6.50 电 25.6",
        "• 临时改人数：水电费 3人 水 9 电 30",
        defaultLine,
    ].join("\n");
}

/**
 * Stateless utility-bill template generator.
 *
 * Takes amounts typed by the user, merges any configured fixed defaults (e.g. monthly Wi-Fi),
 * and immediately replies with a clean, copy-paste-ready bill template — zero DB writes,
 * zero AI calls, zero draft confirmation steps.
 *
 * @param {object} deps
 * @param {number} [deps.people] default split count
 * @param {string} [deps.defaultItemsText] optional fixed items string, e.g. "Wi-Fi 100"
 * @param {string[]} [deps.allowedUsers] when non-empty, only these userIds may trigger bills
 * @param {string[]} deps.platforms platforms where this skill is active
 * @param {boolean} [deps.allowImplicit] when true, bare utility pairs like "水 6.5 电 25.6" also trigger
 * @param {() => Promise<{people?: number, defaultItemsText?: string}>} [deps.getConfig]
 * @param {() => Date} [deps.now]
 */
export function createBillSkill({
    people = 2,
    defaultItemsText = "",
    allowedUsers = [],
    platforms = ["whatsapp", "discord"],
    allowImplicit = false,
    getConfig = null,
    now = () => new Date(),
}) {
    async function resolveConfig() {
        const live = (await getConfig?.()) ?? {};
        return {
            people: Math.max(1, Number(live.people) || people || 2),
            defaultItemsText: live.defaultItemsText !== undefined
                ? String(live.defaultItemsText ?? "")
                : String(defaultItemsText ?? ""),
        };
    }

    return {
        name: "bills",

        /** @returns {Promise<boolean>} true when the message was handled here */
        async handle(message) {
            if (!platforms.includes(message.platform)) return false;
            if (allowedUsers.length > 0 && !allowedUsers.includes(message.userId)) return false;

            const text = message.text?.trim() ?? "";
            if (!text) return false;

            const cfg = await resolveConfig();
            const result = generateBillTemplate({
                text,
                allowImplicit: allowImplicit && message.direct !== false,
                defaultPeople: cfg.people,
                defaultItemsText: cfg.defaultItemsText,
                now: now(),
            });

            if (!result.matched) return false;

            // In ambient (unmentioned) group chat, ignore casual remarks like "水电费这个月好贵"
            if (message.direct === false && !result.valid) {
                return false;
            }

            if (!result.valid) {
                await message.reply(buildUsageHint(cfg));
                return true;
            }

            // Pure template first (raw: true omits WhatsApp's "🤖 " prefix so the whole bubble can be copied cleanly)
            await message.reply(result.text, { raw: true });
            if (result.leftover) {
                await message.reply(`⚠️ 已忽略未识别部分：${result.leftover}`);
            }
            return true;
        },
    };
}
