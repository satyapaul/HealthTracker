#!/usr/bin/env bash
# Manage the PostOpCare-Demo stakeholder stack (see docs/aws-demo.md).
# Usage: scripts/aws-demo.sh deploy|password|stop|start|teardown
# Only touches the PostOpCare-Demo stack, its ECR repo and /postopcare/demo/* SSM params.
set -euo pipefail

ACCOUNT=287777264122
REGION=ap-south-1
STACK=PostOpCare-Demo
REPO=postopcare-demo
SSM_PREFIX=/postopcare/demo
export AWS_REGION=$REGION AWS_DEFAULT_REGION=$REGION CDK_DEFAULT_REGION=$REGION
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

assert_target() {
  local actual
  actual="$(aws sts get-caller-identity --region "$REGION" --query Account --output text)"
  if [ "$actual" != "$ACCOUNT" ]; then
    echo "Refusing to run: AWS account is $actual, expected $ACCOUNT" >&2
    exit 1
  fi
  export CDK_DEFAULT_ACCOUNT=$ACCOUNT
}

stack_output() {
  aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

get_param() {
  aws ssm get-parameter --region "$REGION" --with-decryption --name "$SSM_PREFIX/$1" \
    --query Parameter.Value --output text
}

wait_ssm_online() {
  local id="$1" i status
  for i in $(seq 1 60); do
    status="$(aws ssm describe-instance-information --region "$REGION" \
      --filters "Key=InstanceIds,Values=$id" --query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null || true)"
    [ "$status" = "Online" ] && return 0
    sleep 10
  done
  echo "Instance $id did not register with SSM in time" >&2
  return 1
}

wait_bootstrap() { # the first-boot script writes /opt/postopcare/.env when done
  run_remote "$1" 'for i in $(seq 1 60); do grep -q "^GATE_TOKEN=" /opt/postopcare/.env 2>/dev/null && exit 0; sleep 10; done; echo bootstrap not finished >&2; exit 1'
}

run_remote() { # instance-id, shell command
  local id="$1" cmd="$2" cid status
  cid="$(aws ssm send-command --region "$REGION" --instance-ids "$id" \
    --document-name AWS-RunShellScript --timeout-seconds 1800 \
    --parameters "$(printf '{"commands":["%s"]}' "${cmd//\"/\\\"}")" \
    --query Command.CommandId --output text)"
  while :; do
    sleep 8
    status="$(aws ssm get-command-invocation --region "$REGION" --command-id "$cid" --instance-id "$id" \
      --query Status --output text 2>/dev/null || echo Pending)"
    case "$status" in
      Success) return 0 ;;
      Failed | Cancelled | TimedOut)
        aws ssm get-command-invocation --region "$REGION" --command-id "$cid" --instance-id "$id" \
          --query '[StandardOutputContent,StandardErrorContent]' --output text >&2 || true
        return 1
        ;;
    esac
  done
}

cmd_deploy() {
  assert_target
  cd "$ROOT"
  npm run build --workspace infra
  (cd infra && npx cdk deploy "$STACK" --require-approval never)

  local id repo registry tag
  id="$(stack_output InstanceId)"
  repo="$(stack_output RepoUri)"
  registry="${repo%%/*}"
  tag="$(git -C "$ROOT" rev-parse --short HEAD)"

  aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$registry"
  docker build --platform linux/arm64 --target app -t "$repo:app-$tag" -f Dockerfile.realstack .
  docker build --platform linux/arm64 --target migrate -t "$repo:migrate-$tag" -f Dockerfile.realstack .
  docker push "$repo:app-$tag"
  docker push "$repo:migrate-$tag"

  wait_ssm_online "$id"
  wait_bootstrap "$id"
  run_remote "$id" "/opt/postopcare/redeploy.sh $tag"
  echo "Deployed $tag. URL: $(stack_output DemoUrl)"
  echo "Run 'npm run aws-demo:password' for the basic-auth password (user: demo)."
}

cmd_password() {
  assert_target
  echo "user: demo"
  echo "password: $(get_param basic-auth-password)"
  echo "gate-token (E2E_GATE_TOKEN): $(get_param gate-token)"
}

cmd_stop() {
  assert_target
  aws ec2 stop-instances --region "$REGION" --instance-ids "$(stack_output InstanceId)" >/dev/null
  echo "Stopping instance (EIP and disk are kept; the instance stops accruing compute charges)."
}

cmd_start() {
  assert_target
  local id
  id="$(stack_output InstanceId)"
  aws ec2 start-instances --region "$REGION" --instance-ids "$id" >/dev/null
  aws ec2 wait instance-running --region "$REGION" --instance-ids "$id"
  echo "Started. URL: $(stack_output DemoUrl)"
}

cmd_teardown() {
  assert_target
  cd "$ROOT"
  local ids
  ids="$(aws ecr list-images --region "$REGION" --repository-name "$REPO" --query 'imageIds[*]' --output json 2>/dev/null || echo '[]')"
  if [ "$ids" != "[]" ]; then
    aws ecr batch-delete-image --region "$REGION" --repository-name "$REPO" --image-ids "$ids" >/dev/null
  fi
  (cd infra && npx cdk destroy "$STACK" --force)
  local names
  names="$(aws ssm get-parameters-by-path --region "$REGION" --path "$SSM_PREFIX" --query 'Parameters[*].Name' --output text)"
  for n in $names; do
    aws ssm delete-parameter --region "$REGION" --name "$n"
  done
  echo "Demo stack, ECR repo and SSM parameters removed."
}

case "${1:-}" in
  deploy) cmd_deploy ;;
  password) cmd_password ;;
  stop) cmd_stop ;;
  start) cmd_start ;;
  teardown) cmd_teardown ;;
  *)
    echo "usage: $0 deploy|password|stop|start|teardown" >&2
    exit 2
    ;;
esac
