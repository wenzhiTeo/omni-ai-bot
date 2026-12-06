import { DataTypes } from "sequelize";

/**
 * Per-day Gemini totals by model, key and tier. A few dozen rows a day, so it
 * is kept much longer than the per-call log (gemini_calls).
 */
export default (sequelize) =>
    sequelize.define("GeminiUsageDaily", {
        id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
        // YYYY-MM-DD in the server's timezone (TZ)
        day: { type: DataTypes.STRING(10), allowNull: false },
        model: { type: DataTypes.STRING(64), allowNull: false },
        key_name: { type: DataTypes.STRING(64), allowNull: false },
        tier: { type: DataTypes.STRING(16), allowNull: false },
        calls: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        ok: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        rate_limited: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        failed: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        // Successes that needed at least one earlier attempt (another key or model)
        fallback_ok: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        input_tokens: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        output_tokens: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        thinking_tokens: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        latency_ms: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    }, {
        tableName: "gemini_usage_daily",
        timestamps: true,
        createdAt: false,
        indexes: [{ unique: true, fields: ["day", "model", "key_name", "tier"] }],
    });
