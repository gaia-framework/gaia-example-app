#!/usr/bin/env bash
set -euo pipefail

app_dir="${GAIA_DEVICE_RUNTIME_APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
app_dir="$(cd "${app_dir}" && pwd)"
installer="${app_dir}/node_modules/@gaia-framework/raspberry-pi-runtime/dist/installation/install-systemd.sh"

if [[ ! -f "${installer}" ]]; then
  echo "Install @gaia-framework/raspberry-pi-runtime before installing the Pi service." >&2
  exit 1
fi

export GAIA_DEVICE_HOST_BIN="${app_dir}/scripts/gaia-device-app.sh"
export GAIA_DEVICE_RUNTIME_WORKING_DIRECTORY="${app_dir}"
exec bash "${installer}" "$@"
