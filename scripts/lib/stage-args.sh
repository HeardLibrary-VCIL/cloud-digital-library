# shellcheck shell=bash
# Shared argument parsing for deploy.sh and destroy.sh. Sets:
#   STAGE            the validated stage name
#   STACK_SELECTORS  CDK stack names (all stacks of the stage when no --stack is given)
#   CONTEXT_ARGS     extra -c flags derived from CDL_OWNER / CDL_ALARM_EMAIL
#   EXTRA_ARGS       anything after `--`, passed to cdk verbatim
# Expand the arrays as ${ARR[@]+"${ARR[@]}"}: macOS ships bash 3.2, where "${ARR[@]}" on an
# empty array is an unbound-variable error under `set -u`.

die() {
  echo "$(basename "$0"): $*" >&2
  exit 2
}

parse_stage_args() {
  STAGE=""
  STACK_SELECTORS=()
  CONTEXT_ARGS=()
  EXTRA_ARGS=()
  local stacks=()

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --stage)
        [[ $# -ge 2 ]] || die "--stage needs a value"
        STAGE="$2"
        shift 2
        ;;
      --stage=*)
        STAGE="${1#--stage=}"
        shift
        ;;
      --stack)
        [[ $# -ge 2 ]] || die "--stack needs a value"
        stacks+=("$2")
        shift 2
        ;;
      --stack=*)
        stacks+=("${1#--stack=}")
        shift
        ;;
      --)
        shift
        EXTRA_ARGS=("$@")
        break
        ;;
      -h | --help)
        sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
        exit 0
        ;;
      *)
        die "unknown argument '$1' (see --help)"
        ;;
    esac
  done

  [[ -n "$STAGE" ]] || die "missing --stage (dev-<name>, test, demo or share)"
  # Mirrors isValidStageName in infra/lib/stages.ts.
  if [[ ! "$STAGE" =~ ^(dev-[a-z][a-z0-9]{0,11}|test|demo|share)$ ]]; then
    die "invalid stage '$STAGE' (use dev-<name>, test, demo or share)"
  fi

  local stack
  if [[ ${#stacks[@]} -eq 0 ]]; then
    STACK_SELECTORS=("Cdl-${STAGE}-*")
  else
    for stack in "${stacks[@]}"; do
      [[ "$stack" =~ ^[A-Z][A-Za-z0-9]*$ ]] || die "invalid stack name '$stack' (e.g. Foundation)"
      STACK_SELECTORS+=("Cdl-${STAGE}-${stack}")
    done
  fi

  if [[ -n "${CDL_OWNER:-}" ]]; then
    CONTEXT_ARGS+=(-c "owner=${CDL_OWNER}")
  fi
  if [[ -n "${CDL_ALARM_EMAIL:-}" ]]; then
    CONTEXT_ARGS+=(-c "alarmEmail=${CDL_ALARM_EMAIL}")
  fi
}
