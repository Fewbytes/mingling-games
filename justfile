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

# Feed fake attendees into a server (default: local dev)
sim n="50" rate="1.5" url="http://localhost:8787":
    node scripts/simulate.js --n {{n}} --rate {{rate}} --url {{url}}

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

# Start a new game: delete every player and connection (asks for ADMIN_TOKEN)
reset url="https://mingling.fewbytes.com":
    #!/usr/bin/env bash
    set -euo pipefail
    read -rsp "ADMIN_TOKEN: " tok; echo
    curl -fsS -X POST "{{url}}/api/admin/reset" -H "authorization: Bearer $tok"; echo

# Back up the production event log to data/
backup:
    mkdir -p data
    npx wrangler d1 export {{db}} --remote --output data/backup-$(date +%Y%m%d-%H%M%S).sql

# Printable join-QR labels
labels n="12" url="https://mingling.fewbytes.com":
    open "{{url}}/print?n={{n}}"

# Run tests
test:
    node --test
