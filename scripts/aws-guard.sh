#!/usr/bin/env bash
# Refuses to continue unless the deployment profile resolves to the deployment account, both
# from the stage's deployment target (cdl.local.json or CDL_AWS_*; infra/lib/deployment-target.ts).
# Every script that talks to AWS runs this first (build plan §6.9).
#
# Usage: scripts/aws-guard.sh [--stage <stage>]   (no stage: the target's top-level values)
# Exit status: 0 when the account matches; non-zero (with the reason on stderr) otherwise.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/deployment.sh
source "$script_dir/lib/deployment.sh"

fail() {
  echo "aws-guard: REFUSING: $*" >&2
  exit 1
}

stage=""
case "${1:-}" in
  "") ;;
  --stage) stage="${2:-}" ;;
  --stage=*) stage="${1#--stage=}" ;;
  *)
    echo "aws-guard: unknown argument '$1' (usage: aws-guard.sh [--stage <stage>])" >&2
    exit 2
    ;;
esac

command -v aws >/dev/null 2>&1 || fail "the AWS CLI (aws) is not installed or not on PATH."
load_deployment "$script_dir/.." "$stage"

# The region is explicit, because an AWS_REGION in the environment overrides the profile's
# region and an organization's SCPs may deny API calls outside the deployment region.
if ! identity="$(aws sts get-caller-identity --profile "$DEPLOY_PROFILE" --region "$DEPLOY_REGION" --query Account --output text 2>&1)"; then
  echo "$identity" >&2
  if [[ -n "$DEPLOY_SSO_SESSION" ]]; then
    login="aws sso login --sso-session $DEPLOY_SSO_SESSION"
  else
    login="aws sso login --profile $DEPLOY_PROFILE"
  fi
  fail "could not resolve the caller identity for profile '$DEPLOY_PROFILE'. If the SSO session expired, run: $login"
fi

account="$(printf '%s' "$identity" | tr -d '[:space:]')"
if [[ "$account" != "$DEPLOY_ACCOUNT" ]]; then
  fail "profile '$DEPLOY_PROFILE' resolves to account '${account}', expected ${DEPLOY_ACCOUNT}."
fi

echo "aws-guard: OK: profile '$DEPLOY_PROFILE' is account ${DEPLOY_ACCOUNT}."
