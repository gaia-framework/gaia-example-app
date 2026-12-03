#!/usr/bin/env bash
set -euo pipefail

app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
installer="${app_dir}/node_modules/@gaia-framework/raspberry-pi-runtime/dist/installation/install-whip-compat.sh"

if [[ ! -f "${installer}" ]]; then
  echo "Install @gaia-framework/raspberry-pi-runtime before installing the Bookworm compatibility package." >&2
  exit 1
fi

exec bash "${installer}" "$@"
