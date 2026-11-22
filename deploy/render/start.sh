#!/usr/bin/env bash
set -euo pipefail

: "${SPROUT_RENDER_ROLE:?Set SPROUT_RENDER_ROLE to trade, admin or partners}"
: "${RENDER_EXTERNAL_URL:?Set RENDER_EXTERNAL_URL to the HTTPS origin for this service}"
: "${SPROUT_OPS_DATABASE_URL:?Set SPROUT_OPS_DATABASE_URL}"
: "${SPROUT_OPS_INTERNAL_TOKEN:?Set SPROUT_OPS_INTERNAL_TOKEN}"
port=${PORT:-10000}
if [[ ! $port =~ ^[0-9]+$ ]]; then
  echo 'PORT must be numeric' >&2
  exit 1
fi

children=()
start() {
  "$@" &
  children+=("$!")
}
stop() {
  if ((${#children[@]})); then
    kill -TERM "${children[@]}" 2>/dev/null || true
    wait "${children[@]}" 2>/dev/null || true
  fi
}
trap stop EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

export SPROUT_OPS_ADDR=127.0.0.1:8081
export SPROUT_ARBITRUM_RPC_URL="${SPROUT_ARBITRUM_RPC_URL:-https://arb1.arbitrum.io/rpc}"
export SPROUT_HYPEREVM_RPC_URL="${SPROUT_HYPEREVM_RPC_URL:-https://rpc.hyperliquid.xyz/evm}"
case "$SPROUT_RENDER_ROLE" in
  trade)
    # This service exposes only the trade routes.
    export SPROUT_OPS_TRADE_ORIGIN="$RENDER_EXTERNAL_URL"
    export SPROUT_OPS_ADMIN_ORIGIN=https://admin.invalid
    export SPROUT_OPS_URL=http://127.0.0.1:8081
    export SPROUT_PUSH_ADDR=127.0.0.1:8086
    export SPROUT_PUSH_ORIGINS="$RENDER_EXTERNAL_URL"
    export SPROUT_PUSH_DATABASE_URL="${SPROUT_PUSH_DATABASE_URL:-$SPROUT_OPS_DATABASE_URL}"
    export SPROUT_PUSH_DATABASE_SCHEMA="${SPROUT_OPS_DATABASE_SCHEMA:-public}"
    export DEX_MODE="${DEX_MODE:-testnet}" DEX_ADDR=127.0.0.1:8080
    # Use the same settings if this service was configured outside the Blueprint.
    if [[ $DEX_MODE == mainnet && $RENDER_EXTERNAL_URL == https://sprout-perps-testnet.onrender.com ]]; then
      export SPROUT_FUNDING_READY="${SPROUT_FUNDING_READY:-true}"
      export SPROUT_CORE_WITHDRAW_PROTOCOL_FEE="${SPROUT_CORE_WITHDRAW_PROTOCOL_FEE:-1}"
    fi
    start ops
    start push
    start gateway
    ;;
  admin)
    # This service exposes only the admin routes.
    export SPROUT_OPS_TRADE_ORIGIN=https://trade.invalid
    export SPROUT_OPS_ADMIN_ORIGIN="$RENDER_EXTERNAL_URL"
    start ops
    ;;
  partners)
    : "${SPROUT_PARTNERS_TRADE_ORIGIN:?Set SPROUT_PARTNERS_TRADE_ORIGIN to the trading site HTTPS origin}"
    export SPROUT_OPS_TRADE_ORIGIN="$SPROUT_PARTNERS_TRADE_ORIGIN"
    export SPROUT_OPS_ADMIN_ORIGIN=https://admin.invalid
    export SPROUT_PARTNERS_ORIGIN="$RENDER_EXTERNAL_URL"
    start ops
    ;;
  *)
    echo 'SPROUT_RENDER_ROLE must be trade, admin or partners' >&2
    exit 1
    ;;
esac

sed "s/@PORT@/$port/g; s/@ROLE@/$SPROUT_RENDER_ROLE/g" /opt/sprout/nginx.conf > /tmp/sprout-nginx.conf
start nginx -c /tmp/sprout-nginx.conf -g 'daemon off;'
if wait -n; then
  echo 'A service exited unexpectedly' >&2
fi
exit 1
