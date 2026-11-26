#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

operation=${1:-up}
project=${CHECKOUT_COMPOSE_PROJECT:-veridex-checkout}
node_env=.env.checkout.node.local
checkout_env=.env.checkout.local
webhook_env=.env.checkout.webhook.local

case "$operation" in
  up)
    if [ ! -f .env ]; then
      npm ci
      npm run setup
    fi
    if [ ! -f "$node_env" ]; then
      (umask 077; set -C
        node --input-type=module - > "$node_env" <<'JS'
import { randomBytes } from "node:crypto";
for (const name of ["CHECKOUT_PILOT_TOKEN", "CHECKOUT_MERCHANT_TOKEN", "CHECKOUT_TOKEN_SECRET"]) {
  console.log(name + "=" + randomBytes(32).toString("hex"));
}
JS
      )
    fi
    if [ ! -d conformance/node_modules ]; then npm --prefix conformance ci; fi
    (umask 077; touch "$checkout_env" "$webhook_env")
    ;;
  status | down) ;;
  *) printf '%s\n' "Usage: npm run checkout:node -- up|status|down" >&2; exit 1 ;;
esac

compose() {
  docker compose --project-name "$project" --env-file .env \
    --env-file "$node_env" --env-file "$checkout_env" --env-file "$webhook_env" \
    -f docker-compose.yml -f docker-compose.checkout.yml "$@"
}

case "$operation" in
  up) compose up -d --build --wait gateway ;;
  status) compose ps ;;
  down) compose down ;;
esac
