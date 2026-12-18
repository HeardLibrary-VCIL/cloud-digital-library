#!/usr/bin/env bash
# Runs the integration tests (tests/integration) against one deployed stage.
#
# Usage: scripts/test-integration.sh --stage <dev-name|test|demo|share> [-- <extra vitest args>]
#   npm run test:integration -- --stage test
#   npm run test:integration -- --stage dev-mz -- -t 'IIIF'
#
# The tests read stack outputs with the stage's deployment profile (cdl.local.json), write
# run-scoped fixtures and delete them afterwards. They never deploy or destroy anything. The
# IIIF conformance test installs the IIIF validator (Python) into .cache/iiif-validator on first
# use.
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
if [[ ${#STACK_SELECTORS[@]} -ne 1 || "${STACK_SELECTORS[0]}" != "Cdl-${STAGE}-*" ]]; then
  die "--stack does not apply to integration tests"
fi

"$script_dir/aws-guard.sh" --stage "$STAGE"

echo "test:integration: stage $STAGE"
cd "$repo_root"
CDL_STAGE="$STAGE" AWS_PROFILE="$DEPLOY_PROFILE" \
  npx vitest run --config tests/integration/vitest.config.ts \
  ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
