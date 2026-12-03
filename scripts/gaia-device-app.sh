#!/usr/bin/env bash
set -euo pipefail

app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "${app_dir}/build/device-runtimes/bin/gaia-device.js" "$@"
