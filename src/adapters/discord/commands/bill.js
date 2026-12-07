import { SlashCommandBuilder, MessageFlags } from "discord.js";
import { generateBillTemplate } from "../../../skills/bills/calc.js";

export const billCommand = {
    data: new SlashCommandBuilder()
        .setName("bill")
        .setDescription("Generate a clean copy-paste utility bill split template (no DB saved)")
        .setDescriptionLocalizations({
            "zh-CN": "一键生成水电费分摊纯文本模版（仅自己可见，方便直接复制）",
            "zh-TW": "一鍵生成水電費分攤純文字模版（僅自己可見，方便直接複製）",
        })
        .addNumberOption((opt) =>
            opt
                .setName("water")
                .setDescription("Water bill amount in RM (e.g. 6.50)")
                .setDescriptionLocalizations({ "zh-CN": "水费金额（RM，如 6.50）" })
                .setMinValue(0.01)
        )
        .addNumberOption((opt) =>
            opt
                .setName("electricity")
                .setDescription("Electricity bill amount in RM (e.g. 25.60)")
                .setDescriptionLocalizations({ "zh-CN": "电费金额（RM，如 25.60）" })
                .setMinValue(0.01)
        )
        .addNumberOption((opt) =>
            opt
                .setName("wifi")
                .setDescription("Wi-Fi bill amount in RM (overrides default if set)")
                .setDescriptionLocalizations({ "zh-CN": "Wi-Fi 金额（RM，不填则使用后台默认固定项）" })
                .setMinValue(0.01)
        )
        .addStringOption((opt) =>
            opt
                .setName("extra")
                .setDescription("Extra items (e.g. 煤气 15 纸巾 8.5)")
                .setDescriptionLocalizations({ "zh-CN": "其他附加项（如：煤气 15 纸巾 8.5）" })
        )
        .addStringOption((opt) =>
            opt
                .setName("month")
                .setDescription("Billing month (e.g. 9月 or 2026-09; defaults to current month)")
                .setDescriptionLocalizations({ "zh-CN": "账单月份（如 9月 或 2026-09，默认当月）" })
        )
        .addIntegerOption((opt) =>
            opt
                .setName("people")
                .setDescription("Number of people splitting the bill")
                .setDescriptionLocalizations({ "zh-CN": "分摊人数（默认使用后台设置）" })
                .setMinValue(1)
                .setMaxValue(50)
        ),

    async execute(interaction, services) {
        const cfg = (await services?.getBillConfig?.()) ?? { people: 2, defaultItemsText: "" };
        const water = interaction.options.getNumber("water");
        const electricity = interaction.options.getNumber("electricity");
        const wifi = interaction.options.getNumber("wifi");
        const extra = interaction.options.getString("extra")?.trim() ?? "";
        const month = interaction.options.getString("month")?.trim() ?? "";
        const people = interaction.options.getInteger("people") ?? cfg.people ?? 2;

        const parts = ["水电费"];
        if (month) parts.push(month);
        if (wifi !== null && wifi !== undefined) parts.push(`wifi ${wifi}`);
        if (water !== null && water !== undefined) parts.push(`水 ${water}`);
        if (electricity !== null && electricity !== undefined) parts.push(`电 ${electricity}`);
        if (extra) parts.push(extra);

        const result = generateBillTemplate({
            text: parts.join(" "),
            defaultPeople: people,
            defaultItemsText: cfg.defaultItemsText ?? "",
        });

        if (!result.valid) {
            await interaction.reply({
                content: "⚠️ 请至少填写一项金额（如 `water:6.5 electricity:25.6`），或先在 `/admin` 设置默认固定项。",
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        await interaction.reply({
            content: result.text,
            flags: MessageFlags.Ephemeral,
        });
    },
};
