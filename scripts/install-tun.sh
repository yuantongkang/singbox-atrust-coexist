#!/bin/bash
# Optional macOS LaunchDaemon installer/uninstaller for the sing-box TUN frontend.
# IMPORTANT: Always stop/uninstall TUN before stopping your upstream 7890 core.
#
# Usage:
#   sudo ./scripts/install-tun.sh install
#   sudo ./scripts/install-tun.sh uninstall
#   ./scripts/install-tun.sh status
set -euo pipefail

# shellcheck source=common.sh
source "$(cd -- "$(dirname -- "$0")" && pwd -P)/common.sh"
load_coexist_env

BIN="$(resolve_repo_path "${SINGBOX_BIN:-/opt/homebrew/bin/sing-box}")"
CONF="$(resolve_repo_path "${TUN_CONFIG:-./configs/tun.json}")"
LABEL="${LAUNCHD_LABEL:-com.singbox.tun}"
DST_DIR="/Library/Application Support/sing-box-tun"
PLIST="/Library/LaunchDaemons/$LABEL.plist"

bootout() {
  launchctl bootout "system/$LABEL" >/dev/null 2>&1 || true
}

case "${1:-status}" in
  install)
    [ "$(id -u)" -eq 0 ] || { echo "[FAIL] root required: sudo $0 install" >&2; exit 1; }
    [ -x "$BIN" ] || { echo "[FAIL] sing-box binary not executable: $BIN" >&2; exit 1; }
    [ -f "$CONF" ] || { echo "[FAIL] TUN config not found: $CONF" >&2; exit 1; }
    "$BIN" check -c "$CONF"
    /usr/bin/install -d -m 755 -o root -g wheel "$DST_DIR"
    /usr/bin/install -m 600 -o root -g wheel "$CONF" "$DST_DIR/config.json"
    cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>$LABEL</string>
	<key>ProgramArguments</key>
	<array>
		<string>$BIN</string>
		<string>run</string>
		<string>-c</string>
		<string>$DST_DIR/config.json</string>
	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>10</integer>
	<key>StandardOutPath</key>
	<string>$DST_DIR/sing-box.log</string>
	<key>StandardErrorPath</key>
	<string>$DST_DIR/sing-box.log</string>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
	</dict>
</dict>
</plist>
PLIST_EOF
    chmod 644 "$PLIST"
    chown root:wheel "$PLIST"
    bootout
    launchctl bootstrap system "$PLIST"
    launchctl kickstart -k "system/$LABEL"
    echo "[OK] installed and started LaunchDaemon $LABEL"
    ;;
  uninstall)
    [ "$(id -u)" -eq 0 ] || { echo "[FAIL] root required: sudo $0 uninstall" >&2; exit 1; }
    bootout
    rm -f "$PLIST"
    echo "[OK] stopped and removed $LABEL (config & logs kept in $DST_DIR)"
    ;;
  status)
    if launchctl print "system/$LABEL" >/dev/null 2>&1; then
      launchctl print "system/$LABEL" | /usr/bin/awk '/state =|pid =|last exit code =/'
    else
      echo "$LABEL is not loaded"
    fi
    ;;
  *)
    echo "Usage: sudo $0 install | uninstall | status" >&2
    exit 2
    ;;
esac
