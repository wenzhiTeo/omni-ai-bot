import { pingCommand } from "./ping.js";
import { remindCommand } from "./remind.js";
import { helpCommand } from "./help.js";
import { remindersCommand } from "./reminders.js";
import { clearRemindersCommand } from "./clear-reminders.js";
import { resetCommand } from "./reset.js";
import { statusCommand } from "./status.js";
import { personalityCommand } from "./personality.js";
import { listenCommand } from "./listen.js";
import { memoCommand } from "./memo.js";
import { tldrCommand } from "./tldr.js";
import { roastCommand } from "./roast.js";
import { billCommand } from "./bill.js";

export const commands = [
    pingCommand,
    remindCommand,
    helpCommand,
    remindersCommand,
    clearRemindersCommand,
    resetCommand,
    statusCommand,
    personalityCommand,
    listenCommand,
    memoCommand,
    tldrCommand,
    roastCommand,
    billCommand,
];

export const commandMap = new Map(
    commands.map((cmd) => [cmd.data.name, cmd]),
);
