import { DataTypes } from "sequelize";

/**
 * Per-channel confirmed personality binding (e.g. conversationKey = "discord:123456").
 * Passive listening is default-deny: a Discord group channel only listens without @mention
 * after its personality is configured AND an admin explicitly whitelists it (`ambient_enabled: true`).
 */
export default (sequelize) =>
    sequelize.define("ChannelPersonality", {
        id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
        conversationKey: { type: DataTypes.STRING, allowNull: false, unique: true },
        promptId: { type: DataTypes.INTEGER, allowNull: true },
        title: { type: DataTypes.STRING, allowNull: false },
        summary: { type: DataTypes.TEXT, allowNull: true },
        systemPrompt: { type: DataTypes.TEXT, allowNull: false },
        configured: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        ambient_enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    }, {
        tableName: "channel_personalities",
        timestamps: true,
    });
