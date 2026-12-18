#!/usr/bin/env bash
# Destroys one dev or test stage (or selected stacks of it) in its deployment account
# (cdl.local.json or CDL_AWS_*).
# demo and share are refused: their data stacks are retained and termination-protected by design.
#
# Usage: scripts/destroy.sh --stage <dev-name|test> [--stack <Name>]... [-- <extra cdk args>]
#   npm run destroy -- --stage dev-mz
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"
# shellcheck source=scripts/lib/deployment.sh
source "$script_dir/lib/deployment.sh"
# shellcheck source=scripts/lib/stage-args.sh
source "$script_dir/lib/stage-args.sh"

parse_stage_args "$@"
load_deployment "$repo_root" "$STAGE"
# The stacks pin their own region; this keeps the CLI's own calls there too, whatever
# AWS_REGION the calling shell has (an organization's SCPs may deny other regions).
export AWS_REGION="$DEPLOY_REGION" AWS_DEFAULT_REGION="$DEPLOY_REGION"

if [[ "$STAGE" == "demo" || "$STAGE" == "share" ]]; then
  die "refusing to destroy '$STAGE'; tear it down by hand following the teardown runbook."
fi

"$script_dir/aws-guard.sh" --stage "$STAGE"

# The app has a PublicSite stack to destroy only with its API (as deploy.sh passes it).
SITE_ARGS=()
for selector in "${STACK_SELECTORS[@]}"; do
  if [[ "$selector" == "Cdl-${STAGE}-*" || "$selector" == "Cdl-${STAGE}-PublicSite" ]]; then
    deployed_api_args "$STAGE"
    SITE_ARGS+=(${DEPLOYED_API_ARGS[@]+"${DEPLOYED_API_ARGS[@]}"})
  fi
done

echo "destroy: cdk destroy ${STACK_SELECTORS[*]} (stage $STAGE)"
cd "$repo_root/infra"
npx cdk destroy "${STACK_SELECTORS[@]}" \
  --profile "$DEPLOY_PROFILE" \
  -c "stage=$STAGE" \
  ${CONTEXT_ARGS[@]+"${CONTEXT_ARGS[@]}"} \
  ${SITE_ARGS[@]+"${SITE_ARGS[@]}"} \
  ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
