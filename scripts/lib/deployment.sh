# shellcheck shell=bash
# Resolves the deployment target of a stage with infra/lib/deployment-target.ts (the same code the
# CDK app uses: the gitignored cdl.local.json, overridden by CDL_AWS_* variables) and sets:
#   DEPLOY_ACCOUNT      the AWS account the stage deploys to; aws-guard.sh insists on it
#   DEPLOY_REGION       the region; scripts pin AWS_REGION to it
#   DEPLOY_PROFILE      the AWS CLI profile scripts use
#   DEPLOY_SSO_SESSION  the SSO session named in "session expired" hints (may be empty)
# Exits 2 with the reason on stderr when no target is configured or it is invalid.
#
# Usage: load_deployment <repo root> [stage]

load_deployment() {
  local repo_root="$1" stage="${2:-}" values
  if ! values="$(node "$repo_root/infra/lib/deployment-target.ts" "$stage" 2>&1)"; then
    echo "$(basename "$0"): $values" >&2
    exit 2
  fi
  {
    read -r DEPLOY_ACCOUNT
    read -r DEPLOY_REGION
    read -r DEPLOY_PROFILE
    read -r DEPLOY_SSO_SESSION || DEPLOY_SSO_SESSION=""
  } <<<"$values"
  # shellcheck disable=SC2034 # used by the scripts that source this file
  readonly DEPLOY_ACCOUNT DEPLOY_REGION DEPLOY_PROFILE DEPLOY_SSO_SESSION
}

# Sets DEPLOYED_API_ARGS to `-c deployedApiBaseUrl=<url>`, the Public API of the stage's
# deployed Edge stack (its output PublicApiBaseUrl), which the stage's public site calls unless
# an explicit API is configured (infra/lib/stacks/public-site-stack.ts, ADR 0038). The value
# reaches the PublicSite stack as a plain string, so that stack references no other stack.
# Empty when the Edge stack is not deployed (yet); any other AWS error exits 1.
#
# Usage: deployed_api_args <stage>   (after load_deployment)
deployed_api_args() {
  local stack="Cdl-$1-Edge" url
  DEPLOYED_API_ARGS=()
  if ! url="$(aws cloudformation describe-stacks --stack-name "$stack" \
    --profile "$DEPLOY_PROFILE" --region "$DEPLOY_REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='PublicApiBaseUrl'].OutputValue" --output text 2>&1)"; then
    [[ "$url" == *"does not exist"* ]] && return 0
    echo "$(basename "$0"): cannot read the outputs of $stack: $url" >&2
    exit 1
  fi
  url="$(printf '%s' "$url" | tr -d '[:space:]')"
  if [[ -n "$url" && "$url" != "None" ]]; then
    DEPLOYED_API_ARGS=(-c "deployedApiBaseUrl=$url")
  fi
}
