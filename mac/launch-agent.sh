#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
label=dev.llmeter.dashboard.server
domain="gui/$(id -u)"
job="$domain/$label"
plist="$HOME/Library/LaunchAgents/$label.plist"

generate() {
  node -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)'
  node mac/launch-agent.mjs
}

case "${1:-}" in
  print-plist)
    generate
    ;;
  install)
    if [ "$(uname -s)" != Darwin ] || [ "$(id -u)" = 0 ]; then
      echo "Run as the logged-in macOS user (without sudo)." >&2; exit 1
    fi
    if [ -e "$plist" ] || [ -L "$plist" ] || launchctl print "$job" >/dev/null 2>&1; then
      echo "Already installed or loaded. Run status, or uninstall before reinstalling." >&2; exit 1
    fi
    # Test the port without touching the existing application's API or profiles.
    if ! node --input-type=module -e '
      import { connect } from "node:net";
      const s = connect(49321, "127.0.0.1");
      s.setTimeout(1500);
      s.on("connect", () => { s.destroy(); process.exit(1); });
      s.on("timeout", () => { s.destroy(); process.exit(1); });
      s.on("error", e => process.exit(e.code === "ECONNREFUSED" ? 0 : 1));
    '; then
      echo "Port 49321 is not available. Quit LLMeter and stop any manual server before installing." >&2; exit 1
    fi
    umask 077
    mkdir -p "$(dirname "$plist")"
    temp=$(mktemp "$(dirname "$plist")/.llmeter.XXXXXXXX")
    trap 'rm -f "$temp"' EXIT
    generate > "$temp"
    plutil -lint "$temp"
    # Do not overwrite an existing user file.
    ln "$temp" "$plist"
    if ! launchctl bootstrap "$domain" "$plist"; then
      rm -f "$plist"
      exit 1
    fi
    echo "Installed: $job"
    echo "Open http://127.0.0.1:49321/ when ready; use status to check the service."
    ;;
  status)
    if launchctl print "$job" 2>/dev/null; then
      echo
      curl --noproxy '*' --max-time 2 -fsS http://127.0.0.1:49321/api/health || echo "Dashboard is not responding yet."
      echo
    elif [ -e "$plist" ]; then
      echo "Installed but not loaded: $plist" >&2; exit 1
    else
      echo "Not installed." >&2; exit 1
    fi
    ;;
  uninstall)
    if launchctl print "$job" >/dev/null 2>&1; then
      launchctl bootout "$job"
    fi
    rm -f "$plist"
    echo "Uninstalled. Dashboard profiles and settings were not changed."
    ;;
  *)
    echo "Usage: bash mac/launch-agent.sh {install|status|uninstall|print-plist}" >&2
    exit 2
    ;;
esac
