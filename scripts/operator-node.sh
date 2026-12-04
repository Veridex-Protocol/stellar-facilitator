#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

operation=${1:-up}
project=${OPERATOR_COMPOSE_PROJECT:-veridex-operator}

case "$operation" in
  up | core | status | down | check) ;;
  *) printf '%s\n' "Usage: npm run operator:node -- up|core|status|down|check" >&2; exit 1 ;;
esac

if [ ! -f .env.operator.local ]; then
  printf '%s\n' "Copy .env.operator.example to .env.operator.local and set your domains first." >&2
  exit 1
fi
if [ ! -f .env ] && { [ "$operation" = up ] || [ "$operation" = core ]; }; then
  npm ci
  npm run setup
fi

compose() {
  docker compose --project-name "$project" --env-file .env --env-file .env.operator.local \
    -f docker-compose.yml -f docker-compose.operator.yml --profile tls "$@"
}

case "$operation" in
  up) compose up -d --build --wait operator-tls ;;
  core) compose up -d --build --wait facilitator ;;
  status) compose ps ;;
  down) compose down ;;
  check) compose config --quiet ;;
esac
