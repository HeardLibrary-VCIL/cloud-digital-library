#!/usr/bin/env bash
# Runs the browser end-to-end tests (tests/e2e, Playwright) against one deployed stage.
#
# Usage: scripts/test-e2e.sh --stage <dev-name|test> [-- <extra playwright args>]
#   npm run test:e2e -- --stage test
#   npm run test:e2e -- --stage dev-mz -- --headed
#
# Drives the stage's staff UI in the locally installed Google Chrome (no browser download):
# signs in through Cognito managed login as throwaway users, checks every screen with axe and
# deletes its users, works, collections and fixtures afterwards. Never deploys anything.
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
  die "--stack does not apply to end-to-end tests"
fi
if [[ "$STAGE" == "demo" || "$STAGE" == "share" ]]; then
  die "the end-to-end tests create users, which $STAGE does not allow (ADMIN_USER_PASSWORD_AUTH is off)"
fi

"$script_dir/aws-guard.sh" --stage "$STAGE"

echo "test:e2e: stage $STAGE"
cd "$repo_root"
CDL_STAGE="$STAGE" AWS_PROFILE="$DEPLOY_PROFILE" \
  npx playwright test --config tests/e2e/playwright.config.ts \
  ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
