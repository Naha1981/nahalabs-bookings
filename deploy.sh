#!/usr/bin/env bash
# Deploy the Pages app, apply non-secret variables, then write secrets as
# Cloudflare Pages secrets (never as plain_text bindings).
set -euo pipefail

: "${CLOUDFLARE_API_TOKEN:?export CLOUDFLARE_API_TOKEN first}"
: "${CLOUDFLARE_ACCOUNT_ID:?export CLOUDFLARE_ACCOUNT_ID first}"
PROJECT="${PROJECT:-nahalabs-bookings}"
BRANCH="${BRANCH:-main}"
PAGES_ENV="preview"
[[ "$BRANCH" == "main" ]] && PAGES_ENV="production"

npx --yes wrangler@3 pages deploy site --project-name "$PROJECT" --branch "$BRANCH" --commit-dirty=true

if [[ -f .env.local ]]; then
  python3 - "$PROJECT" "$PAGES_ENV" <<'PY'
import json, os, subprocess, sys
project, pages_env = sys.argv[1], sys.argv[2]
values = {}
for line in open(".env.local", encoding="utf-8"):
    line = line.strip()
    if not line or line.startswith("#") or "=" not in line:
        continue
    key, value = line.split("=", 1)
    values[key.strip()] = value.strip().strip('"').strip("'")

secret_names = {
    "RESEND_API_KEY", "REMINDER_KEY", "REMINDER_CRON_KEY",
    "CALENDAR_FEED_KEY", "CLERK_SECRET_KEY", "GOOGLE_CLIENT_SECRET",
    "GOOGLE_OAUTH_STATE_KEY",
}
plain = {k: {"type": "plain_text", "value": v}
         for k, v in values.items() if k not in secret_names}
payload = {"deployment_configs": {
    "production": {"env_vars": plain},
    "preview": {"env_vars": plain},
}}
path = "/tmp/nahalabs-pages-env.json"
with open(path, "w", encoding="utf-8") as f:
    json.dump(payload, f)
os.chmod(path, 0o600)
url = (f"https://api.cloudflare.com/client/v4/accounts/{os.environ['CLOUDFLARE_ACCOUNT_ID']}"
       f"/pages/projects/{project}")
subprocess.run([
    "curl", "--fail", "--silent", "--show-error", "-X", "PATCH", url,
    "-H", f"Authorization: Bearer {os.environ['CLOUDFLARE_API_TOKEN']}",
    "-H", "Content-Type: application/json", "--data", f"@{path}",
], check=True)

for key in sorted(secret_names):
    if key not in values or not values[key]:
        continue
    subprocess.run([
        "npx", "--yes", "wrangler@3", "pages", "secret", "put", key,
        "--project-name", project, "--env", pages_env,
    ], input=values[key], text=True, check=True)
    print(f"Applied Pages secret: {key} ({pages_env})")
print("Non-secret Pages variables applied.")
PY
fi
