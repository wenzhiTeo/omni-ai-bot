import { mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

const BACKUP_NAME_RE = /^database-\d{4}-\d{2}-\d{2}\.sqlite$/;

/** Formats a local YYYY-MM-DD date string for deterministic rolling backup names. */
export function formatBackupDate(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
}

/**
 * Creates a consistent, WAL-safe SQLite snapshot at `targetPath` using `VACUUM INTO`.
 * Safe to invoke while the bot is actively reading/writing the database.
 */
export async function createDatabaseSnapshot(sequelize, targetPath) {
    const resolved = path.resolve(targetPath);
    await mkdir(path.dirname(resolved), { recursive: true, mode: 0o700 });
    await rm(resolved, { force: true });
    const escaped = resolved.replace(/'/g, "''");
    await sequelize.query(`VACUUM INTO '${escaped}'`);
    return resolved;
}

/**
 * Runs a daily rolling SQLite backup into `backupDir` and prunes snapshots beyond `retentionDays`.
 * Pass `retentionDays = 0` to keep all backups forever.
 */
export async function runRollingBackup({
    sequelize,
    backupDir,
    retentionDays = 7,
    now = new Date(),
    logger = console,
}) {
    const filename = `database-${formatBackupDate(now)}.sqlite`;
    const targetPath = path.join(backupDir, filename);
    await createDatabaseSnapshot(sequelize, targetPath);

    let pruned = 0;
    if (retentionDays > 0) {
        const entries = (await readdir(backupDir))
            .filter((name) => BACKUP_NAME_RE.test(name))
            .sort()
            .reverse();
        const stale = entries.slice(retentionDays);
        for (const name of stale) {
            await rm(path.join(backupDir, name), { force: true });
            pruned++;
        }
    }

    logger.log(`💾 Database backup saved: ${targetPath}${pruned ? ` (pruned ${pruned} old backup(s))` : ""}`);
    return { path: targetPath, filename, pruned };
}

/** Lists available rolling backup files, newest first. */
export async function listBackups(backupDir) {
    try {
        const names = (await readdir(backupDir))
            .filter((name) => BACKUP_NAME_RE.test(name))
            .sort()
            .reverse();
        const items = await Promise.all(
            names.map(async (name) => {
                const info = await stat(path.join(backupDir, name));
                return { name, sizeBytes: info.size, updatedAt: info.mtime.toISOString() };
            }),
        );
        return items;
    } catch {
        return [];
    }
}
