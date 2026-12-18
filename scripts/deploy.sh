#!/usr/bin/env bash
# Deploys one stage of the CDK app to its deployment account (cdl.local.json or CDL_AWS_*):
# guard -> verify -> cdk deploy.
#
# Usage: scripts/deploy.sh --stage <dev-name|test|demo|share> [--stack <Name>]... [-- <extra cdk args>]
#   npm run deploy -- --stage dev-mz
#   npm run deploy -- --stage dev-mz --stack Foundation
#
# Rules (build plan §6.9): dev-<name> deploys from the working tree once verify is green;
# test needs a clean HEAD; demo needs a clean HEAD tagged demo-YYYYMMDD (or demo-YYYYMMDD-N
# for a second demo deploy on the same day), and share likewise share-YYYYMMDD(-N).
# A stage's public site gets the Public API of its deployed Cdl-<stage>-Edge stack (output
# PublicApiBaseUrl), unless cdl.local.json or -- -c publicSiteApiBaseUrl=... names another. Before
# that stack exists (a stage's first deploy) the site is left out, with a warning, until the next
# deploy; `--stack PublicSite` fails instead.
# Optional environment: CDL_OWNER (Owner tag), CDL_ALARM_EMAIL (alarm/budget email).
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

case "$STAGE" in
  test | demo | share)
    if [[ -n "$(git -C "$repo_root" status --porcelain)" ]]; then
      die "stage '$STAGE' deploys only from a clean HEAD; commit or discard your changes first."
    fi
    ;;
esac
if [[ "$STAGE" == "demo" || "$STAGE" == "share" ]]; then
  if ! git -C "$repo_root" tag --points-at HEAD | grep -Eq "^${STAGE}-[0-9]{8}(-[0-9]+)?\$"; then
    die "stage '$STAGE' deploys only a HEAD tagged $STAGE-YYYYMMDD or $STAGE-YYYYMMDD-N (after test passes)."
  fi
fi

"$script_dir/aws-guard.sh" --stage "$STAGE"

# A public site calls the stage's own Public API, read from the deployed Edge stack; selecting
# the PublicSite stack by name makes a missing API an error rather than a warning.
SITE_ARGS=()
for selector in "${STACK_SELECTORS[@]}"; do
  if [[ "$selector" == "Cdl-${STAGE}-PublicSite" ]]; then
    SITE_ARGS+=(-c requirePublicSite=true)
  fi
  if [[ "$selector" == "Cdl-${STAGE}-*" || "$selector" == "Cdl-${STAGE}-PublicSite" ]]; then
    deployed_api_args "$STAGE"
    SITE_ARGS+=(${DEPLOYED_API_ARGS[@]+"${DEPLOYED_API_ARGS[@]}"})
  fi
done

echo "deploy: running npm run verify"
(cd "$repo_root" && npm run verify)

echo "deploy: cdk deploy ${STACK_SELECTORS[*]} (stage $STAGE)"
cd "$repo_root/infra"
npx cdk deploy "${STACK_SELECTORS[@]}" \
  --profile "$DEPLOY_PROFILE" \
  -c "stage=$STAGE" \
  ${CONTEXT_ARGS[@]+"${CONTEXT_ARGS[@]}"} \
  ${SITE_ARGS[@]+"${SITE_ARGS[@]}"} \
  ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
