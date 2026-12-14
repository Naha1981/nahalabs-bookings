#!/usr/bin/env bash
# Deploy the site, then re-apply every environment variable.
#
# Why the second step: `wrangler pages deploy` syncs the project's environment
# from wrangler.toml [vars]. Anything that is NOT in that file (in particular the
# Resend key) is wiped from the project on every deploy. So: keep the non-secret
# values in wrangler.toml, keep the secrets in .env.local, and always run this
# script rather than calling wrangler directly.
#
#   cp .env.example .env.local   # then fill in the secrets
#   ./deploy.sh
set -euo pipefail

: "${CLOUDFLARE_API_TOKEN:?export CLOUDFLARE_API_TOKEN first}"
: "${CLOUDFLARE_ACCOUNT_ID:?export CLOUDFLARE_ACCOUNT_ID first}"
PROJECT="${PROJECT:-nahalabs-bookings}"
BRANCH="${BRANCH:-main}"

npx --yes wrangler@3 pages deploy site --project-name "$PROJECT" --branch "$BRANCH" --commit-dirty=true

if [ -f .env.local ]; then
  echo "Re-applying environment variables from .env.local"
  python3 - "$PROJECT" <<'PY'
import json, os, subprocess, sys
project = sys.argv[1]
env = {}
for line in open('.env.local'):
    line = line.strip()
    if not line or line.startswith('#') or '=' not in line:
        continue
    k, v = line.split('=', 1)
    env[k.strip()] = v.strip().strip('"')
payload = {"deployment_configs": {e: {"env_vars": {k: {"type": "plain_text", "value": v} for k, v in env.items()}}
                                  for e in ("production", "preview")}}
open('/tmp/pages-env.json', 'w').write(json.dumps(payload))
url = f"https://api.cloudflare.com/client/v4/accounts/{os.environ['CLOUDFLARE_ACCOUNT_ID']}/pages/projects/{project}"
subprocess.run(["curl", "-s", "-X", "PATCH", url,
                "-H", f"Authorization: Bearer {os.environ['CLOUDFLARE_API_TOKEN']}",
                "-H", "Content-Type: application/json", "--data", "@/tmp/pages-env.json"], check=True)
print("\nenv vars re-applied")
PY
fi
