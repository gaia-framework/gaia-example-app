#!/usr/bin/env bash
set -euo pipefail

command="${1:-}"
if [[ -z "${command}" ]]; then
  echo "Usage: $0 <install|uninstall|status|validate> [options]" >&2
  exit 2
fi
shift

instance="default"
readonly desktop_identity="desktop_user"
identity="$desktop_identity"
service_user="gaia-agent"
app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
config_path=""
allow_elevation="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) instance="${2:?Missing value for --instance}"; shift 2 ;;
    --identity) identity="${2:?Missing value for --identity}"; shift 2 ;;
    --user) service_user="${2:?Missing value for --user}"; shift 2 ;;
    --app-dir) app_dir="${2:?Missing value for --app-dir}"; shift 2 ;;
    --config) config_path="${2:?Missing value for --config}"; shift 2 ;;
    --allow-elevation) allow_elevation="true"; shift ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

[[ "${instance}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || {
  echo "Instance must be a filename-safe identifier between 1 and 64 characters." >&2
  exit 2
}
case "${identity}" in
  "$desktop_identity"|dedicated_user|privileged) ;;
  *) echo "Identity must be desktop_user, dedicated_user, or privileged." >&2; exit 2 ;;
esac

if [[ -z "${config_path}" ]]; then
  if [[ "${identity}" == "$desktop_identity" ]]; then
    config_path="${HOME}/.config/gaia/linux-agent/${instance}.json"
  else
    config_path="/etc/gaia/linux-agent/${instance}.json"
  fi
fi
service_name="gaia-linux-agent-${instance}"
runtime_entry=""
node_bin=""

prepare_runtime_paths() {
  [[ -d "${app_dir}" ]] || { echo "Application directory not found: ${app_dir}" >&2; exit 1; }
  [[ -f "${config_path}" ]] || { echo "Linux policy not found: ${config_path}" >&2; exit 1; }
  app_dir="$(readlink -f "${app_dir}")"
  config_path="$(readlink -f "${config_path}")"
  runtime_entry="${app_dir}/build/device-runtimes/bin/gaia-device.js"
  node_bin="$(command -v node || true)"
  [[ -n "${node_bin}" ]] || { echo "Node.js 24 or newer is required." >&2; exit 1; }
  local node_major
  node_major="$("${node_bin}" -p 'Number(process.versions.node.split(".")[0])')"
  [[ "${node_major}" =~ ^[0-9]+$ && "${node_major}" -ge 24 ]] || {
    echo "Node.js 24 or newer is required." >&2
    exit 1
  }
  [[ -f "${runtime_entry}" ]] || { echo "Build the app first; missing ${runtime_entry}." >&2; exit 1; }
}

require_root_for_system_service() {
  if [[ "${identity}" != "$desktop_identity" && "$(id -u)" -ne 0 ]]; then
    echo "${identity} service management must run as root." >&2
    exit 1
  fi
}

service_home() {
  if [[ "${identity}" == "privileged" ]]; then
    printf '/root'
    return
  fi
  getent passwd "${service_user}" | cut -d: -f6
}

validate_runtime() {
  prepare_runtime_paths
  local policy_identity
  policy_identity="$("${node_bin}" -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(p.executionIdentity??""))' "${config_path}")"
  [[ "${policy_identity}" == "${identity}" ]] || {
    echo "Policy executionIdentity is ${policy_identity:-missing}, not ${identity}." >&2
    exit 1
  }
  if [[ "${identity}" == "$desktop_identity" ]]; then
    "${node_bin}" "${runtime_entry}" validate --runtime linux --instance "${instance}" --config "${config_path}"
    return
  fi

  require_root_for_system_service
  if [[ "${identity}" == "dedicated_user" ]]; then
    id "${service_user}" >/dev/null 2>&1 || { echo "Dedicated user does not exist: ${service_user}" >&2; exit 1; }
    local home
    home="$(service_home)"
    runuser -u "${service_user}" -- env HOME="${home}" "${node_bin}" "${runtime_entry}" validate --runtime linux --instance "${instance}" --config "${config_path}"
  else
    "${node_bin}" "${runtime_entry}" validate --runtime linux --instance "${instance}" --config "${config_path}"
  fi
}

write_common_service() {
  cat <<EOF
[Unit]
Description=GAIA Linux Agent (${instance})
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
WorkingDirectory="${app_dir}"
Environment=NODE_ENV=production
ExecStart="${node_bin}" "${runtime_entry}" start --runtime linux --instance "${instance}" --config "${config_path}"
Restart=on-failure
RestartSec=5s
TimeoutStopSec=15s
KillMode=control-group
UMask=0077
EOF
}

write_user_service() {
  local unit_path="$1"
  {
    write_common_service
    if [[ "${allow_elevation}" != "true" ]]; then
      echo "NoNewPrivileges=true"
      echo "RestrictSUIDSGID=true"
    fi
    echo "PassEnvironment=DISPLAY WAYLAND_DISPLAY XAUTHORITY XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS"
    echo
    echo "[Install]"
    echo "WantedBy=default.target"
  } > "${unit_path}"
  chmod 600 "${unit_path}"
}

write_system_service() {
  local unit_path="$1"
  local home
  home="$(service_home)"
  {
    write_common_service
    if [[ "${identity}" == "dedicated_user" ]]; then
      echo "User=${service_user}"
      echo "Environment=HOME=${home}"
      if [[ "${allow_elevation}" != "true" ]]; then
        echo "NoNewPrivileges=true"
        echo "RestrictSUIDSGID=true"
      fi
      local has_wildcard
      has_wildcard="$("${node_bin}" -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(p.allowedRoots?.includes("*")===true))' "${config_path}")"
      if [[ "${has_wildcard}" != "true" ]]; then
        echo "ProtectSystem=strict"
        echo "ProtectHome=read-only"
        echo "PrivateTmp=true"
        printf 'ReadWritePaths="%s"\n' "${home}/.gaia/device-runtimes"
        while IFS= read -r writable_path; do
          [[ -n "${writable_path}" ]] && printf 'ReadWritePaths="%s"\n' "${writable_path}"
        done < <("${node_bin}" -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));for(const value of new Set([...p.allowedRoots,p.workingDirectory]))if(value!=="*")console.log(value)' "${config_path}")
      fi
    fi
    echo
    echo "[Install]"
    echo "WantedBy=multi-user.target"
  } > "${unit_path}"
  chmod 600 "${unit_path}"
}

install_service() {
  prepare_runtime_paths
  if [[ "${identity}" == "$desktop_identity" ]]; then
    chmod 600 "${config_path}"
    validate_runtime
    local unit_dir="${HOME}/.config/systemd/user"
    local unit_path="${unit_dir}/${service_name}.service"
    mkdir -p "${unit_dir}"
    chmod 700 "${HOME}/.config" "${HOME}/.config/systemd" "${unit_dir}" 2>/dev/null || true
    write_user_service "${unit_path}"
    systemctl --user daemon-reload
    systemctl --user enable --now "${service_name}.service"
  else
    require_root_for_system_service
    mkdir -p /etc/gaia/linux-agent
    if [[ "${identity}" == "dedicated_user" ]]; then
      chown "root:${service_user}" "${config_path}"
      chmod 640 "${config_path}"
    else
      chown root:root "${config_path}"
      chmod 600 "${config_path}"
    fi
    validate_runtime
    write_system_service "/etc/systemd/system/${service_name}.service"
    systemctl daemon-reload
    systemctl enable --now "${service_name}.service"
  fi
  echo "Installed ${service_name}.service for ${identity}."
}

uninstall_service() {
  if [[ "${identity}" == "$desktop_identity" ]]; then
    systemctl --user disable --now "${service_name}.service" 2>/dev/null || true
    rm -f "${HOME}/.config/systemd/user/${service_name}.service"
    systemctl --user daemon-reload
  else
    require_root_for_system_service
    systemctl disable --now "${service_name}.service" 2>/dev/null || true
    rm -f "/etc/systemd/system/${service_name}.service"
    systemctl daemon-reload
  fi
  echo "Uninstalled ${service_name}.service. Policy and credentials were retained."
}

status_service() {
  if [[ "${identity}" == "$desktop_identity" ]]; then
    systemctl --user status "${service_name}.service" --no-pager
  else
    require_root_for_system_service
    systemctl status "${service_name}.service" --no-pager
  fi
}

case "${command}" in
  install) install_service ;;
  uninstall) uninstall_service ;;
  status) status_service ;;
  validate) validate_runtime ;;
  *) echo "Unknown command: ${command}" >&2; exit 2 ;;
esac
