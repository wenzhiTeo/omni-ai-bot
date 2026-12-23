#!/usr/bin/env bash
# Shared server-side deploy script executed over SSH by GitHub Actions and `npm run deploy`.
set -euo pipefail

APP_DIR="${APP_DIR:-$HOME/code_folder/simple-ai-bot}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3000/health}"

cd "$APP_DIR"

BEFORE_LOCK="$(sha256sum package-lock.json 2>/dev/null || true)"

echo "🔄 Pulling latest main in $APP_DIR..."
git fetch origin main
git checkout main
# If main was rewritten upstream (e.g. author metadata only), move to the new history, but only
# when this checkout is clean and its content matches a commit on origin/main. Otherwise the
# --ff-only pull below stops the deploy.
if ! git merge-base --is-ancestor HEAD origin/main \
    && git diff --quiet HEAD \
    && [ "$(git log --format=%T origin/main | grep -cx "$(git rev-parse 'HEAD^{tree}')")" -gt 0 ]; then
    echo "♻️  origin/main was rewritten with identical content; switching to the new history"
    git reset --hard origin/main
fi
git pull --ff-only origin main

AFTER_LOCK="$(sha256sum package-lock.json 2>/dev/null || true)"
if [ "$BEFORE_LOCK" != "$AFTER_LOCK" ] || [ ! -d node_modules ]; then
    echo "📦 package-lock.json changed — running npm ci --omit=dev..."
    npm ci --omit=dev
else
    echo "⚡ Dependencies unchanged — skipping npm ci"
fi

echo "🚀 Restarting pm2 app ai-bot..."
if pm2 describe ai-bot >/dev/null 2>&1; then
    pm2 restart ai-bot --update-env
else
    pm2 start ecosystem.config.cjs
fi
pm2 save >/dev/null

echo "🩺 Waiting for health check ($HEALTH_URL)..."
for i in $(seq 1 15); do
    if curl -sf --max-time 3 "$HEALTH_URL" >/dev/null; then
        echo "✅ Healthy: $(curl -s --max-time 3 "$HEALTH_URL")"
        exit 0
    fi
    sleep 1
done

echo "❌ Health check failed after 15s. Recent logs:"
pm2 logs ai-bot --nostream --lines 30 || true
exit 1
