#!/usr/bin/env bash
# Runs the official IIIF Image API validator (iiif-validator on PyPI, pinned) against a server.
# Creates a private virtualenv in .cache/iiif-validator on first use; needs python3 >= 3.9 and
# libmagic (macOS: brew install libmagic).
#
# Usage: scripts/iiif-validator.sh <iiif-validate.py arguments>
#   scripts/iiif-validator.sh -s d111.cloudfront.net -p iiif/3 \
#     -i 67352ccc-d1b0-11e1-89ae-279075081939 --scheme https --version 3.0 --level 2
set -euo pipefail

readonly VALIDATOR_VERSION="1.0.5"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
venv="$(cd "$script_dir/.." && pwd)/.cache/iiif-validator"

installed=""
if [[ -x "$venv/bin/iiif-validate.py" ]]; then
  # Captured first: with pipefail, `grep -q` closing the pipe early would fail the check.
  installed="$("$venv/bin/python" -m pip show iiif-validator 2>/dev/null || true)"
fi
if ! grep -qx "Version: $VALIDATOR_VERSION" <<<"$installed"; then
  echo "iiif-validator: installing iiif-validator==$VALIDATOR_VERSION into $venv" >&2
  python3 -m venv "$venv"
  "$venv/bin/python" -m pip install --quiet --disable-pip-version-check \
    "iiif-validator==$VALIDATOR_VERSION" >&2
fi

exec "$venv/bin/python" "$venv/bin/iiif-validate.py" "$@"
