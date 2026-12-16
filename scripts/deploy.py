#!/usr/bin/env python3
"""Deploy Cloudflare Pages without serializing secret values or passing them in argv."""
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
from email.utils import parseaddr
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parent.parent
PROJECT_DEFAULT = "nahalabs-bookings"


def read_env_file(path):
    result = {}
    if not path.exists():
        return result
    for number, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].lstrip()
        if "=" not in line:
            raise SystemExit(f"Invalid .env.local line {number}: expected KEY=VALUE")
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip()
        if not re.fullmatch(r"[A-Z][A-Z0-9_]*", key):
            raise SystemExit(f"Invalid .env.local key on line {number}")
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        result[key] = value
    return result


def safe_output(text, secret_values):
    for value in sorted((item for item in secret_values if item), key=len, reverse=True):
        text = text.replace(value, "[REDACTED]")
    return text


def run(command, *, env, secret_values, input_text=None):
    process = subprocess.run(command, cwd=ROOT, env=env, input=input_text,
                             text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if process.returncode:
        output = safe_output((process.stdout + process.stderr).strip(), secret_values)
        if output:
            print(output[-4000:], file=sys.stderr)
        raise SystemExit(process.returncode)
    return process


def non_placeholder(value):
    return not re.search(r"replace|changeme|your[_ -]?|example", value, re.IGNORECASE)


def build_config(settings, project, database_name):
    public_vars = {
        "SITE_URL": settings["SITE_URL"],
        "FROM_EMAIL": settings["FROM_EMAIL"],
        "HOST_FROM_EMAIL": settings["HOST_FROM_EMAIL"],
        "CLERK_ISSUER": settings["CLERK_ISSUER"],
        "TURNSTILE_SITE_KEY": settings["TURNSTILE_SITE_KEY"],
        "TURNSTILE_REQUIRED": "1",
        "TEST_MODE": "0",
        "GOOGLE_CONNECT_ON": settings["GOOGLE_CONNECT_ON"],
        "GOOGLE_CLIENT_ID": settings.get("GOOGLE_CLIENT_ID", ""),
    }
    return "\n".join([
        f"name = {json.dumps(project)}",
        'pages_build_output_dir = "site"',
        'compatibility_date = "2026-12-16"',
        "",
        "[[d1_databases]]",
        'binding = "DB"',
        f"database_name = {json.dumps(database_name)}",
        f"database_id = {json.dumps(settings['CLOUDFLARE_D1_DATABASE_ID'])}",
        "",
        "[vars]",
        *[f"{name} = {json.dumps(value)}" for name, value in public_vars.items()],
        "",
    ])


def restore_stale_config():
    backups = sorted(ROOT.glob(".wrangler-restore-*.toml"))
    if len(backups) > 1:
        raise SystemExit("Multiple interrupted deploy backups were found; inspect them and restore wrangler.toml manually.")
    if backups:
        backup = backups[0]
        target = ROOT / "wrangler.toml"
        mode = backup.stat().st_mode & 0o777
        target.write_bytes(backup.read_bytes())
        os.chmod(target, mode)
        backup.unlink()
        print("Restored wrangler.toml from an interrupted deploy backup.")


def main():
    restore_stale_config()
    settings = read_env_file(ROOT / ".env.local")
    settings.update(os.environ)
    project = settings.get("PROJECT", PROJECT_DEFAULT)
    branch = settings.get("BRANCH", "main")
    database_name = settings.get("D1_DATABASE_NAME", "nahalabs-bookings")
    settings.setdefault("GOOGLE_CONNECT_ON", "0")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,58}", project):
        raise SystemExit("PROJECT contains unsupported characters.")
    if not re.fullmatch(r"[A-Za-z0-9._/-]{1,100}", branch) or branch.startswith("-"):
        raise SystemExit("BRANCH contains unsupported characters.")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", database_name):
        raise SystemExit("D1_DATABASE_NAME contains unsupported characters.")

    required = [
        "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_D1_DATABASE_ID",
        "SITE_URL", "FROM_EMAIL", "HOST_FROM_EMAIL", "CLERK_ISSUER", "CLERK_SECRET_KEY",
        "APP_SIGNING_KEY", "REMINDER_CRON_KEY", "RESEND_API_KEY", "TURNSTILE_SITE_KEY",
        "TURNSTILE_SECRET_KEY",
    ]
    missing = [name for name in required if not settings.get(name)]
    if missing:
        raise SystemExit("Missing required deploy settings: " + ", ".join(missing) + ". See .env.example.")
    if any(not non_placeholder(settings[name]) for name in required):
        raise SystemExit("A required deploy setting still looks like a placeholder.")
    if len(settings["APP_SIGNING_KEY"]) < 32 or len(settings["REMINDER_CRON_KEY"]) < 32:
        raise SystemExit("APP_SIGNING_KEY and REMINDER_CRON_KEY must each be at least 32 characters.")
    if settings["APP_SIGNING_KEY"] == settings["REMINDER_CRON_KEY"]:
        raise SystemExit("APP_SIGNING_KEY and REMINDER_CRON_KEY must be different secrets.")
    if settings.get("REMINDER_KEY") and (len(settings["REMINDER_KEY"]) < 32 or not non_placeholder(settings["REMINDER_KEY"])):
        raise SystemExit("Legacy REMINDER_KEY must be non-placeholder and at least 32 characters when supplied.")
    if settings.get("GOOGLE_OAUTH_STATE_KEY") and (
            len(settings["GOOGLE_OAUTH_STATE_KEY"]) < 32
            or not non_placeholder(settings["GOOGLE_OAUTH_STATE_KEY"])
            or settings["GOOGLE_OAUTH_STATE_KEY"] == settings["APP_SIGNING_KEY"]):
        raise SystemExit("GOOGLE_OAUTH_STATE_KEY must be a separate, non-placeholder secret of at least 32 characters.")
    if not re.fullmatch(r"[0-9a-fA-F-]{32,36}", settings["CLOUDFLARE_ACCOUNT_ID"]):
        raise SystemExit("CLOUDFLARE_ACCOUNT_ID does not look like a Cloudflare account ID.")
    if not re.fullmatch(r"[0-9a-fA-F-]{32,36}", settings["CLOUDFLARE_D1_DATABASE_ID"]):
        raise SystemExit("CLOUDFLARE_D1_DATABASE_ID does not look like a D1 database ID.")
    for key in ("SITE_URL", "CLERK_ISSUER"):
        parsed = urlparse(settings[key])
        if (parsed.scheme != "https" or not parsed.netloc or parsed.query or parsed.fragment
                or parsed.path not in ("", "/")):
            raise SystemExit(f"{key} must be an HTTPS origin without a path, query or fragment.")
    for key in ("FROM_EMAIL", "HOST_FROM_EMAIL"):
        _, address = parseaddr(settings[key])
        if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", address):
            raise SystemExit(f"{key} must contain a valid sender email address.")
    google_on = settings.get("GOOGLE_CONNECT_ON", "0")
    if google_on not in ("0", "1"):
        raise SystemExit("GOOGLE_CONNECT_ON must be 0 or 1.")
    if google_on == "1":
        for key in ("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"):
            if not settings.get(key) or not non_placeholder(settings[key]):
                raise SystemExit("Google Calendar is enabled but GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET are missing or placeholders.")

    cloudflare_env = os.environ.copy()
    cloudflare_env["CLOUDFLARE_API_TOKEN"] = settings["CLOUDFLARE_API_TOKEN"]
    cloudflare_env["CLOUDFLARE_ACCOUNT_ID"] = settings["CLOUDFLARE_ACCOUNT_ID"]
    secret_names = ["APP_SIGNING_KEY", "REMINDER_CRON_KEY", "RESEND_API_KEY", "CLERK_SECRET_KEY", "TURNSTILE_SECRET_KEY"]
    if settings.get("GOOGLE_OAUTH_STATE_KEY"):
        secret_names.append("GOOGLE_OAUTH_STATE_KEY")
    if settings.get("REMINDER_KEY"):
        secret_names.append("REMINDER_KEY")
    if google_on == "1":
        secret_names.append("GOOGLE_CLIENT_SECRET")
    secret_values = [settings[name] for name in secret_names] + [settings["CLOUDFLARE_API_TOKEN"]]

    config_path = ROOT / "wrangler.toml"
    original_config = config_path.read_bytes()
    original_mode = config_path.stat().st_mode & 0o777
    restore_path = None
    try:
        # Wrangler Pages v3 only reads its default config location and rejects
        # --config. Preserve any user-edited config exactly while it is active.
        fd, restore_path = tempfile.mkstemp(prefix=".wrangler-restore-", suffix=".toml", dir=ROOT)
        with os.fdopen(fd, "wb") as backup:
            backup.write(original_config)
        os.chmod(restore_path, original_mode)
        config_path.write_text(build_config(settings, project, database_name), encoding="utf-8")
        os.chmod(config_path, 0o600)

        print(f"Configuring Pages secrets for project {project!r} before deployment.")
        for environment in ("production", "preview"):
            for name in secret_names:
                command = ["npx", "--yes", "wrangler@3", "pages", "secret", "put", name,
                           "--project-name", project, "--env", environment]
                run(command, env=cloudflare_env, secret_values=secret_values,
                    input_text=settings[name] + "\n")
            print(f"Configured Pages secrets for {environment}.")

        print(f"Deploying Pages project {project!r} to branch {branch!r}.")
        run(["npx", "--yes", "wrangler@3", "pages", "deploy", "site",
             "--project-name", project, "--branch", branch, "--commit-dirty"],
            env=cloudflare_env, secret_values=secret_values)
        print("Deploy completed. Database migrations, scheduler setup and live provider tests are separate steps; see README.md.")
    finally:
        # Restore the tracked config even if Wrangler exits or the user cancels.
        config_path.write_bytes(original_config)
        os.chmod(config_path, original_mode)
        if restore_path and os.path.exists(restore_path):
            os.unlink(restore_path)


def handle_termination(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, handle_termination)
    main()
