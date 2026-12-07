import { DataTypes } from "sequelize";

/**
 * Lightweight per-channel member impressions and inside jokes for Discord group chats.
 * Injected compactly into the channel's system prompt so the bot remembers regulars and memes.
 */
export default (sequelize) =>
    sequelize.define("ChannelMemo", {
        id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
        conversationKey: {
            type: DataTypes.STRING,
            allowNull: false,
            validate: { notEmpty: true },
        },
        targetUserId: {
            type: DataTypes.STRING,
            allowNull: true,
            defaultValue: null,
        },
        targetUserName: {
            type: DataTypes.STRING,
            allowNull: true,
            defaultValue: null,
        },
        content: {
            type: DataTypes.STRING(300),
            allowNull: false,
            validate: { notEmpty: true, len: [1, 300] },
            set(value) {
                this.setDataValue("content", typeof value === "string" ? value.trim() : value);
            },
        },
        authorName: {
            type: DataTypes.STRING,
            allowNull: true,
            defaultValue: null,
        },
    }, {
        tableName: "channel_memos",
        timestamps: true,
        updatedAt: false,
        indexes: [{ fields: ["conversationKey"] }],
    });
