import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Local one-command deploy fallback (works on Windows PowerShell, macOS, and Linux):
 *   npm run deploy               # test -> git push origin main -> SSH deploy to `oracle`
 *   npm run deploy -- --skip-push # skip local test/push and just deploy current origin/main
 *
 * Override target SSH host or remote dir via env vars:
 *   DEPLOY_HOST=oracle DEPLOY_DIR=/home/ubuntu/code_folder/simple-ai-bot npm run deploy
 */

const args = new Set(process.argv.slice(2));
const skipPush = args.has("--skip-push");
const host = process.env.DEPLOY_HOST || "oracle";
const remoteDir = process.env.DEPLOY_DIR || "";
const remoteScriptPath = fileURLToPath(new URL("./remote-deploy.sh", import.meta.url));

function run(command, cmdArgs, options = {}) {
    const result = spawnSync(command, cmdArgs, { stdio: "inherit", shell: process.platform === "win32", ...options });
    if (result.status !== 0) process.exit(result.status ?? 1);
}

if (!skipPush) {
    const status = spawnSync("git", ["status", "--porcelain"], { encoding: "utf8" });
    if (status.status !== 0) process.exit(status.status ?? 1);
    if (status.stdout.trim()) {
        console.error("❌ Working tree has uncommitted changes. Commit them first, or pass --skip-push.");
        process.exit(1);
    }

    const branch = spawnSync("git", ["branch", "--show-current"], { encoding: "utf8" }).stdout.trim();
    if (branch !== "main") {
        console.error(`❌ Current branch is "${branch}". Switch to "main" before deploying.`);
        process.exit(1);
    }

    console.log("🧪 Running npm test...");
    run("npm", ["test"]);

    console.log("📤 Pushing main to origin...");
    run("git", ["push", "origin", "main"]);
}

console.log(`🚀 Deploying to SSH host "${host}"...`);
const script = readFileSync(remoteScriptPath, "utf8").replace(/\r\n/g, "\n");
const envPrefix = remoteDir ? `APP_DIR=${JSON.stringify(remoteDir)} ` : "";
const sshResult = spawnSync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", host, `${envPrefix}bash -s`],
    { input: script, stdio: ["pipe", "inherit", "inherit"] },
);
if (sshResult.status !== 0) process.exit(sshResult.status ?? 1);
