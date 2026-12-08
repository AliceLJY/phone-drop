#!/usr/bin/env bash
set -euo pipefail

label="local.phone-drop"
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_dir="$(cd -- "$script_dir/.." && pwd -P)"
home_dir="${HOME:?HOME must be set}"
plist_src="$repo_dir/launchd/$label.plist"
launch_agents_dir="$home_dir/Library/LaunchAgents"
logs_dir="$home_dir/Library/Logs"
plist_dst="$launch_agents_dir/$label.plist"
plist_tmp="${plist_dst}.new.$$"
token_file="${BRIDGE_TOKEN_FILE:-$home_dir/.config/phone-drop/token}"
token_dir="$(dirname "$token_file")"
token_tmp="${token_file}.new.$$"
inbox="${BRIDGE_INBOX:-$home_dir/Desktop/phone-drop-inbox}"
stdout_log="$logs_dir/phone-drop.log"
stderr_log="$logs_dir/phone-drop.err.log"
node_bin="${BRIDGE_NODE_BIN:-$(command -v node || true)}"
uid="$(id -u)"
token="${BRIDGE_TOKEN:-}"
listen_hosts="${BRIDGE_LISTEN_HOSTS:-}"
allowed_hosts="${BRIDGE_ALLOWED_HOSTS:-}"

cleanup() {
  local candidate destination
  mkdir -p "$HOME/.Trash"
  for candidate in "$plist_tmp" "$token_tmp"; do
    if [[ -e "$candidate" || -L "$candidate" ]]; then
      destination="$HOME/.Trash/$(basename "$candidate").failed-$(date +%s)-$$"
      mv "$candidate" "$destination" 2>/dev/null || true
    fi
  done
}
trap cleanup EXIT

if [[ -z "$token" ]]; then
  if [[ ! -t 0 ]]; then
    echo "BRIDGE_TOKEN is required for a non-interactive install." >&2
    exit 1
  fi
  printf "Enter BRIDGE_TOKEN (input hidden): " >&2
  IFS= read -r -s token
  printf "\n" >&2
fi

if [[ ${#token} -lt 32 ]]; then
  echo "BRIDGE_TOKEN must be at least 32 characters." >&2
  exit 1
fi
if [[ ! "$token" =~ ^[A-Za-z0-9._~+/-]+={0,}$ ]]; then
  echo "BRIDGE_TOKEN contains characters that cannot be used safely in a Bearer header." >&2
  exit 1
fi
if [[ "$token_file" == *$'\n'* || "$token_file" == *$'\r'* ]]; then
  echo "BRIDGE_TOKEN_FILE must not contain line breaks." >&2
  exit 1
fi
if [[ "$token_file" != /* ]]; then
  echo "BRIDGE_TOKEN_FILE must be an absolute path." >&2
  exit 1
fi
if [[ -z "$listen_hosts" ]]; then
  echo "BRIDGE_LISTEN_HOSTS is required: set it to this Mac's Tailscale address (see 'tailscale ip -4')" >&2
  echo "or LAN address, or to 0.0.0.0 only if you intend every network interface to reach the service." >&2
  exit 1
fi
if [[ "$listen_hosts" == *$'\n'* || "$listen_hosts" == *$'\r'* ]]; then
  echo "BRIDGE_LISTEN_HOSTS must not contain line breaks." >&2
  exit 1
fi
if [[ "$allowed_hosts" == *$'\n'* || "$allowed_hosts" == *$'\r'* ]]; then
  echo "BRIDGE_ALLOWED_HOSTS must not contain line breaks." >&2
  exit 1
fi
if [[ "$inbox" != /* || "$inbox" == *$'\n'* || "$inbox" == *$'\r'* ]]; then
  echo "BRIDGE_INBOX must be an absolute path without line breaks." >&2
  exit 1
fi
if [[ "$node_bin" != /* || ! -x "$node_bin" ]]; then
  echo "BRIDGE_NODE_BIN must resolve to an executable absolute path." >&2
  exit 1
fi
if [[ -n "$allowed_hosts" ]]; then
  # Same rule the service applies at startup: allowedHostProblem() in
  # server.js, reached through allowedHostsProblem(). Checked here, before
  # anything is written, so a bad value cannot be installed and then crash the
  # service on every launch. The value travels in the environment, never in
  # the command line or the script text.
  if ! allowed_hosts_problem="$(PHONE_DROP_ALLOWED_HOSTS_CHECK="$allowed_hosts" "$node_bin" -e '
    const problem = require(process.argv[1]).allowedHostsProblem(process.env.PHONE_DROP_ALLOWED_HOSTS_CHECK);
    if (problem) { console.log(problem); process.exit(1); }
  ' "$repo_dir/server.js" 2>&1)"; then
    echo "BRIDGE_ALLOWED_HOSTS: ${allowed_hosts_problem:-could not be checked}" >&2
    echo "List host names only, separated by commas, e.g. BRIDGE_ALLOWED_HOSTS=mac.tailnet.ts.net,Mac.local" >&2
    exit 1
  fi
fi

mkdir -p "$inbox" "$launch_agents_dir" "$logs_dir"
if [[ -L "$token_dir" ]]; then
  echo "BRIDGE_TOKEN_FILE parent must not be a symbolic link." >&2
  exit 1
fi
mkdir -p "$token_dir"
if [[ "$(/usr/bin/stat -f '%u' "$token_dir")" != "$uid" ]]; then
  echo "BRIDGE_TOKEN_FILE parent must be owned by the current user." >&2
  exit 1
fi
chmod 700 "$token_dir"
umask 077
printf '%s' "$token" > "$token_tmp"
chmod 600 "$token_tmp"
mv "$token_tmp" "$token_file"

cp "$plist_src" "$plist_tmp"
# plutil's numeric key path inserts into arrays even with -replace, so remove
# each template slot before inserting the rendered value at the same index.
/usr/bin/plutil -remove ProgramArguments.0 "$plist_tmp"
/usr/bin/plutil -insert ProgramArguments.0 -string "$node_bin" "$plist_tmp"
/usr/bin/plutil -remove ProgramArguments.1 "$plist_tmp"
/usr/bin/plutil -insert ProgramArguments.1 -string "$repo_dir/server.js" "$plist_tmp"
/usr/bin/plutil -replace WorkingDirectory -string "$repo_dir" "$plist_tmp"
/usr/bin/plutil -replace EnvironmentVariables.INBOX -string "$inbox" "$plist_tmp"
/usr/bin/plutil -replace EnvironmentVariables.BRIDGE_TOKEN_FILE -string "$token_file" "$plist_tmp"
/usr/bin/plutil -replace StandardOutPath -string "$stdout_log" "$plist_tmp"
/usr/bin/plutil -replace StandardErrorPath -string "$stderr_log" "$plist_tmp"
/usr/bin/plutil -replace EnvironmentVariables.HOSTS -string "$listen_hosts" "$plist_tmp"
if [[ -n "$allowed_hosts" ]]; then
  /usr/bin/plutil -insert EnvironmentVariables.ALLOWED_HOSTS -string "$allowed_hosts" "$plist_tmp"
fi
chmod 600 "$plist_tmp"
mv "$plist_tmp" "$plist_dst"
unset token BRIDGE_TOKEN

launchctl bootout "gui/$uid" "$plist_dst" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$uid" "$plist_dst"
launchctl enable "gui/$uid/$label"
launchctl kickstart -k "gui/$uid/$label"
launchctl print "gui/$uid/$label" >/dev/null
echo "Installed and started $label with a private token file; the LaunchAgent plist contains no token value."
