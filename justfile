# Mingle Graph on Cloudflare: Worker + Durable Object + D1

db := "mingle-graph"

default:
    @just --list

# Install dependencies
install:
    npm install

# Local dev server on :8787 (local D1, settings from .dev.vars)
dev: migrate-local
    npx wrangler dev --port 8787

# Feed fake attendees into an event (create it first at /admin; default: local dev).
# Extra flags pass through, e.g. just sim demo 30 2 http://localhost:8787 --badges emoji,databases --admin dev
sim event n="50" rate="1.5" host="http://localhost:8787" *flags:
    node scripts/simulate.js --n {{n}} --rate {{rate}} --url {{host}}/e/{{event}} {{flags}}

# Apply D1 migrations locally
migrate-local:
    npx wrangler d1 migrations apply {{db}} --local

# Apply D1 migrations to production
migrate:
    npx wrangler d1 migrations apply {{db}} --remote

# Deploy to mingling.fewbytes.com
deploy: test migrate
    npx wrangler deploy

# Stream production logs
tail:
    npx wrangler tail

# Set a production secret interactively (ADMIN_TOKEN, GITHUB_CLIENT_ID, ...)
secret name:
    npx wrangler secret put {{name}}

# Wipe one event's players and connections (asks for ADMIN_TOKEN); /e/<event>/admin does the same
reset event host="https://mingling.fewbytes.com":
    #!/usr/bin/env bash
    set -euo pipefail
    read -rsp "ADMIN_TOKEN: " tok; echo
    curl -fsS -X POST "{{host}}/e/{{event}}/api/admin/reset" -H "authorization: Bearer $tok" -d '{"confirm":"RESET"}'; echo

# Back up the production event log to data/
backup:
    mkdir -p data
    npx wrangler d1 export {{db}} --remote --output data/backup-$(date +%Y%m%d-%H%M%S).sql

# Printable join-QR labels for an event
labels event n="12" host="https://mingling.fewbytes.com":
    open "{{host}}/e/{{event}}/print?n={{n}}"

# Run tests
test:
    node --test
