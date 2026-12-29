#!/usr/bin/env bash
set -euo pipefail

PANEL_URL=""
NODE_ID=""
ENROLL_TOKEN=""
AGENT_DIR="/opt/warden-node-agent"
CONFIG_DIR="/etc/wardenhost-node"
SERVICE_NAME="warden-node-agent"

while [ $# -gt 0 ]; do
  case "$1" in
    --panel) PANEL_URL="$2"; shift 2;;
    --node) NODE_ID="$2"; shift 2;;
    --token) ENROLL_TOKEN="$2"; shift 2;;
    --panel-url) PANEL_URL="$2"; shift 2;;
    --node-id) NODE_ID="$2"; shift 2;;
    *) shift;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "[warden-agent] ERROR: run as root" >&2
  exit 1
fi

if [ -z "$PANEL_URL" ] || [ -z "$ENROLL_TOKEN" ]; then
  echo "Usage: bash install.sh --panel <PANEL_URL> --node <NODE_ID> --token <ENROLL_TOKEN>" >&2
  exit 1
fi

echo "[warden-agent] Installing WardenHost Node Agent..."
echo "[warden-agent] Panel: $PANEL_URL  Node: ${NODE_ID:-unknown}"

export DEBIAN_FRONTEND=noninteractive
apt-get update -y >/dev/null 2>&1 || true
apt-get install -y curl ca-certificates gnupg lsb-release >/dev/null 2>&1 || true

# Install Node.js 20 if missing or too old
install_node=0
if ! command -v node >/dev/null 2>&1; then
  install_node=1
else
  ver=$(node -v | sed 's/^v//; s/\..*$//')
  if [ "${ver:-0}" -lt 18 ]; then install_node=1; fi
fi
if [ "$install_node" -eq 1 ]; then
  echo "[warden-agent] Installing Node.js 20.x..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >/dev/null 2>&1
  apt-get install -y nodejs >/dev/null 2>&1
fi
echo "[warden-agent] Node.js $(node -v)"

# Install Docker (for Docker hosting) if not present
if ! command -v docker >/dev/null 2>&1; then
  echo "[warden-agent] Installing Docker Engine..."
  apt-get install -y docker.io >/dev/null 2>&1 || true
  systemctl enable --now docker >/dev/null 2>&1 || true
fi

# Install LXC tools (for native LXC hosting) if not present
if ! command -v lxc-ls >/dev/null 2>&1; then
  echo "[warden-agent] Installing LXC tools..."
  apt-get install -y lxc lxc-templates uidmap bridge-utils >/dev/null 2>&1 || true
fi

mkdir -p "$AGENT_DIR" "$CONFIG_DIR"

echo "[warden-agent] Downloading agent..."
if ! curl -fsSL -A "Mozilla/5.0" "${PANEL_URL%/}/api/agent/agent.js" -o "$AGENT_DIR/warden-node-agent.js"; then
  echo "[warden-agent] Panel download blocked/failed, trying GitHub fallback..."
  curl -fsSL "https://raw.githubusercontent.com/froggylive/vpanel-pro-installer/main/scripts/warden-node-agent.js" -o "$AGENT_DIR/warden-node-agent.js"
fi

cat > "$CONFIG_DIR/config.json" <<CFG
{
  "panel_url": "${PANEL_URL%/}",
  "node_id": ${NODE_ID:-0},
  "enroll_token": "${ENROLL_TOKEN}"
}
CFG
chmod 600 "$CONFIG_DIR/config.json"

cat > /etc/systemd/system/${SERVICE_NAME}.service <<UNIT
[Unit]
Description=WardenHost Node Agent
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/env node $AGENT_DIR/warden-node-agent.js --config $CONFIG_DIR/config.json
Restart=always
RestartSec=5
Environment=NODE_ENV=production
WorkingDirectory=$AGENT_DIR

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now ${SERVICE_NAME}
sleep 1
systemctl status ${SERVICE_NAME} --no-pager -l | head -20 || true

echo ""
echo "[warden-agent] ✅ Installed and started."
echo "[warden-agent] Config: $CONFIG_DIR/config.json"
echo "[warden-agent] Logs:   journalctl -u ${SERVICE_NAME} -f"
