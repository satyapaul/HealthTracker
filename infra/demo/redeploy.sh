#!/usr/bin/env bash
# Deploy an image tag on the instance. Usage: redeploy.sh <tag>
# (pulls app-<tag> and migrate-<tag> from ECR). Run as root, e.g. through SSM
# Run Command. Order: migrate -> dbinit (role needs V2) -> seed -> app + caddy.
set -euo pipefail
TAG="${1:?usage: redeploy.sh <tag>}"
export HOME="${HOME:-/root}"
cd /opt/postopcare

# Update IMAGE_TAG in place, keep the rest of .env (and its mode) untouched.
if grep -q '^IMAGE_TAG=' .env; then
  sed -i "s/^IMAGE_TAG=.*/IMAGE_TAG=$TAG/" .env
else
  echo "IMAGE_TAG=$TAG" >> .env
fi

REPO_URI="$(sed -n 's/^ECR_REPO_URI=//p' .env | head -n1)"
REGION="$(echo "${REPO_URI%%/*}" | cut -d. -f4)"
aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "${REPO_URI%%/*}"

docker compose pull app
docker compose --profile tools pull migrate
docker compose up -d --wait postgres redis
docker compose --profile tools run --rm migrate
docker compose --profile tools run --rm dbinit
docker compose --profile tools run --rm seed
docker compose up -d app caddy
docker image prune -f >/dev/null
echo "redeploy $TAG complete"
