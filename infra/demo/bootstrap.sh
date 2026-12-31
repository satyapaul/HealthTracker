#!/usr/bin/env bash
# First-boot setup, run once from EC2 user-data as root. Idempotent.
# Required env: DEMO_HOST, DEMO_REGION, ECR_REPO_URI.
# Installs docker + compose, generates secrets into SSM (only if absent), writes
# /opt/postopcare/.env (mode 600) and starts postgres, redis and caddy. The app,
# migrate and seed start later via redeploy.sh <tag> once an image is pushed.
set -euo pipefail
: "${DEMO_HOST:?}" "${DEMO_REGION:?}" "${ECR_REPO_URI:?}"
export HOME="${HOME:-/root}"
APP_DIR=/opt/postopcare
SSM_PREFIX=/postopcare/demo
COMPOSE_VERSION=v2.29.7

dnf install -y docker
systemctl enable --now docker
mkdir -p /usr/local/lib/docker/cli-plugins
if [ ! -x /usr/local/lib/docker/cli-plugins/docker-compose ]; then
  curl -fsSL "https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-aarch64" \
    -o /usr/local/lib/docker/cli-plugins/docker-compose
  chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
fi

mkdir -p "$APP_DIR"/data/{pg,redis,storage,caddy}

gen_secret() { # name, hex-bytes
  local name="$1" bytes="$2"
  aws ssm put-parameter --region "$DEMO_REGION" --name "$SSM_PREFIX/$name" \
    --type SecureString --no-overwrite --value "$(openssl rand -hex "$bytes")" >/dev/null 2>&1 || true
}
get_secret() {
  aws ssm get-parameter --region "$DEMO_REGION" --with-decryption --name "$SSM_PREFIX/$1" \
    --query Parameter.Value --output text
}
for n in basic-auth-password db-master-password db-app-password gate-token signing-secret; do
  gen_secret "$n" 16
done

BASIC_PW="$(get_secret basic-auth-password)"
BASIC_HASH="$(docker run --rm caddy:2 caddy hash-password --plaintext "$BASIC_PW")"

TAG=none
if [ -f "$APP_DIR/.env" ]; then
  TAG="$(sed -n 's/^IMAGE_TAG=//p' "$APP_DIR/.env" | head -n1)"
  TAG="${TAG:-none}"
fi

umask 077
cat > "$APP_DIR/.env" <<ENV
DEMO_HOST=$DEMO_HOST
ECR_REPO_URI=$ECR_REPO_URI
IMAGE_TAG=$TAG
PG_MASTER_PASSWORD=$(get_secret db-master-password)
APP_DB_PASSWORD=$(get_secret db-app-password)
GATE_TOKEN=$(get_secret gate-token)
SIGNING_SECRET=$(get_secret signing-secret)
BASIC_AUTH_HASH='$BASIC_HASH'
ENV
chmod 600 "$APP_DIR/.env"

cd "$APP_DIR"
docker compose up -d postgres redis caddy
echo "bootstrap complete"
