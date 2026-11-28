import { DataTypes } from "sequelize";

/**
 * Per-channel confirmed personality binding (e.g. conversationKey = "discord:123456").
 * Until a Discord group channel has a confirmed row here, ambient listening stays off.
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
        ambient_enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    }, {
        tableName: "channel_personalities",
        timestamps: true,
    });
