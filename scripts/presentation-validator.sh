#!/usr/bin/env bash
# Runs the official IIIF Presentation API validator (IIIF/presentation-validator, pinned commit;
# not on PyPI) against manifest or collection files or URLs, and fails unless every one passes.
# Creates a private virtualenv in .cache/presentation-validator on first use; needs Python >= 3.10
# (python3, or uv, which fetches one).
#
# Usage: scripts/presentation-validator.sh <file-or-url>...
#   scripts/presentation-validator.sh https://d111.cloudfront.net/api/v1/iiif/manifests/<work-id>
set -euo pipefail

readonly VALIDATOR_COMMIT="aecff62c932b31a5b23cebcb355cfc6289659b8e"
readonly VALIDATOR_SOURCE="git+https://github.com/IIIF/presentation-validator@$VALIDATOR_COMMIT"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
venv="$(cd "$script_dir/.." && pwd)/.cache/presentation-validator"
stamp="$venv/.installed-$VALIDATOR_COMMIT"

if [[ $# -eq 0 ]]; then
  echo "usage: $0 <file-or-url>..." >&2
  exit 64
fi

if [[ ! -f "$stamp" ]]; then
  echo "presentation-validator: installing $VALIDATOR_COMMIT into $venv" >&2
  rm -rf "$venv"
  if python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))' 2>/dev/null; then
    python3 -m venv "$venv"
    "$venv/bin/python" -m pip install --quiet --disable-pip-version-check "$VALIDATOR_SOURCE" >&2
  elif command -v uv >/dev/null 2>&1; then
    uv venv --quiet --python 3.12 "$venv" >&2
    VIRTUAL_ENV="$venv" uv pip install --quiet "$VALIDATOR_SOURCE" >&2
  else
    echo "presentation-validator: needs Python >= 3.10 or uv" >&2
    exit 1
  fi
  touch "$stamp"
fi

# The CLI prints a JSON report but exits 0 even when validation fails, so read `okay` here.
status=0
for source in "$@"; do
  report="$("$venv/bin/iiif-validator" validate --version 3.0 "$source")" || {
    status=1
    continue
  }
  echo "$report"
  if ! "$venv/bin/python" -c 'import json, sys; sys.exit(0 if json.load(sys.stdin).get("okay") == 1 else 1)' <<<"$report"; then
    echo "presentation-validator: FAILED $source" >&2
    status=1
  fi
done
exit "$status"
