import { DataTypes } from "sequelize";

/**
 * One Gemini API attempt (a request that falls back across keys/models has several).
 * For tracing problems only: no message content is stored. Pruned by age and row
 * count, see src/services/geminiUsage.js.
 */
export default (sequelize) =>
    sequelize.define("GeminiCall", {
        id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
        // Groups the attempts of one generate()/extractJson() call
        request_id: { type: DataTypes.STRING(16), allowNull: false },
        // simple | hard | extract
        tier: { type: DataTypes.STRING(16), allowNull: false },
        // Which step of the chain: 1 = first key on the first model
        attempt: { type: DataTypes.INTEGER, allowNull: false },
        model: { type: DataTypes.STRING(64), allowNull: false },
        key_name: { type: DataTypes.STRING(64), allowNull: false },
        // ok | rate_limited | bad_key | model_unavailable | error
        outcome: { type: DataTypes.STRING(24), allowNull: false },
        status: { type: DataTypes.INTEGER, allowNull: true },
        latency_ms: { type: DataTypes.INTEGER, allowNull: false },
        input_tokens: { type: DataTypes.INTEGER, allowNull: true },
        output_tokens: { type: DataTypes.INTEGER, allowNull: true },
        thinking_tokens: { type: DataTypes.INTEGER, allowNull: true },
        // First 200 characters of the error message
        error: { type: DataTypes.STRING(200), allowNull: true },
        // e.g. discord:123 / whatsapp:me, when known
        conversation: { type: DataTypes.STRING(96), allowNull: true },
    }, {
        tableName: "gemini_calls",
        timestamps: true,
        updatedAt: false,
        indexes: [{ fields: ["createdAt"] }],
    });
