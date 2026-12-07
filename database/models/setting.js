import { DataTypes } from "sequelize";

/**
 * Model settings that can be changed in the admin panel without a restart.
 * There is exactly one row (id 1). It is created on first start from the .env values;
 * after that the row wins and the matching .env values are no longer read.
 */
export default (sequelize) => {
    const Setting = sequelize.define("Setting", {
        id: { type: DataTypes.INTEGER, primaryKey: true },
        model_name: {
            type: DataTypes.STRING,
            allowNull: false,
            validate: { notEmpty: true },
            set(value) {
                this.setDataValue("model_name", typeof value === "string" ? value.trim() : value);
            },
        },
        temperature: {
            type: DataTypes.FLOAT,
            allowNull: false,
            defaultValue: 0.9,
            validate: { min: 0, max: 2 },
        },
        max_output_tokens: {
            type: DataTypes.INTEGER,
            allowNull: false,
            validate: { min: 1, max: 65536 },
        },
        history_limit: {
            type: DataTypes.INTEGER,
            allowNull: false,
            validate: { min: 0, max: 200 },
        },
        ambient_listening_enabled: {
            type: DataTypes.BOOLEAN,
            allowNull: false,
            defaultValue: true,
        },
        bill_split: {
            type: DataTypes.INTEGER,
            allowNull: false,
            defaultValue: 2,
            validate: { min: 1, max: 50 },
        },
        bill_recipient: {
            type: DataTypes.STRING,
            allowNull: true,
            defaultValue: null,
            set(value) {
                const cleaned = typeof value === "string" ? value.trim() : "";
                this.setDataValue("bill_recipient", cleaned || null);
            },
        },
        bill_defaults: {
            type: DataTypes.STRING,
            allowNull: true,
            defaultValue: null,
            set(value) {
                const cleaned = typeof value === "string" ? value.trim() : "";
                this.setDataValue("bill_defaults", cleaned || null);
            },
        },
        alert_channel_id: {
            type: DataTypes.STRING,
            allowNull: true,
            defaultValue: null,
            set(value) {
                const cleaned = typeof value === "string" ? value.trim().replace(/^discord:/i, "") : "";
                this.setDataValue("alert_channel_id", cleaned || null);
            },
        },
    }, {
        tableName: "settings",
        timestamps: true,
        createdAt: false,
    });

    /** Create the settings row from `defaults` unless it already exists. */
    Setting.seedDefaults = async function ({
        model,
        temperature = 0.9,
        maxOutputTokens,
        historyLimit,
        billSplit = 2,
        billRecipient = null,
        billDefaults = null,
        alertChannelId = null,
    }) {
        await this.findOrCreate({
            where: { id: 1 },
            defaults: {
                model_name: model,
                temperature,
                max_output_tokens: maxOutputTokens,
                history_limit: historyLimit,
                bill_split: billSplit,
                bill_recipient: billRecipient || null,
                bill_defaults: billDefaults || null,
                alert_channel_id: alertChannelId || null,
            },
        });
    };

    /**
     * Current settings in the shape the services use.
     * @returns {Promise<{
     *   model: string,
     *   temperature: number,
     *   maxOutputTokens: number,
     *   historyLimit: number,
     *   billSplit: number,
     *   billRecipient: string | null,
     *   alertChannelId: string | null
     * } | null>}
     */
    Setting.current = async function () {
        const row = await this.findByPk(1);
        if (!row) return null;
        return {
            model: row.model_name,
            temperature: row.temperature,
            maxOutputTokens: row.max_output_tokens,
            historyLimit: row.history_limit,
            billSplit: row.bill_split ?? 2,
            billRecipient: row.bill_recipient ?? null,
            billDefaults: row.bill_defaults ?? null,
            alertChannelId: row.alert_channel_id ?? null,
        };
    };

    /** Global master switch for passive group listening, editable live in /admin. */
    Setting.isAmbientListeningEnabled = async function () {
        const row = await this.findByPk(1, { attributes: ["ambient_listening_enabled"] });
        return row ? Boolean(row.ambient_listening_enabled) : true;
    };

    return Setting;
};
