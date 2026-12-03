#!/usr/bin/env bash
# Expose a local mcp-s3 container to the internet over HTTPS with a Cloudflare quick tunnel
# (no domain, account, or router port forwarding). For testing; for a permanent deployment use
# compose.yml. Written for Docker Desktop (host services are reached via host.docker.internal).
#
#   docker build -t mcp-s3 .
#   cp deploy/tunnel.env.example deploy/tunnel.env   # fill in, never commit
#   ./deploy/public-tunnel.sh          # public: start, or recreate the server and keep the URL
#   ./deploy/public-tunnel.sh local    # this machine only: http://localhost:3000, no tunnel
#   ./deploy/public-tunnel.sh stop     # stop the server and the tunnel
set -euo pipefail

NET=mcp-s3-public
APP=mcp-s3
TUNNEL=mcp-s3-tunnel
PORT="${MCP_S3_LOCAL_PORT:-3000}"
CLOUDFLARED_IMAGE="${CLOUDFLARED_IMAGE:-cloudflare/cloudflared:latest}"

mode="${1:-public}"
case "$mode" in
  public | local) ;;
  stop)
    docker rm -f "$TUNNEL" "$APP" >/dev/null 2>&1 || true
    echo "Stopped: the server and the public URL are gone."
    exit 0
    ;;
  *)
    echo "Usage: $0 [public|local|stop]" >&2
    exit 1
    ;;
esac

# Settings file (shell syntax). Its values override variables already exported in the shell.
env_file="${MCP_S3_ENV_FILE:-$(dirname "${BASH_SOURCE[0]}")/tunnel.env}"
if [[ -f "$env_file" ]]; then
  set -a
  # shellcheck source=/dev/null
  source "$env_file"
  set +a
fi

password="${MCP_S3_AUTH_PASSWORD:-}"
if ((${#password} < 6)) || [[ "$password" == "ganti-password-6+" ]]; then
  echo "Set MCP_S3_AUTH_PASSWORD to your own password (6+ characters)." >&2
  exit 1
fi
export MCP_S3_AUTH_PASSWORD

# Keep the token key between runs, otherwise every restart signs out all clients.
key_file="${XDG_CONFIG_HOME:-$HOME/.config}/mcp-s3/token-key"
if [[ ! -s "$key_file" ]]; then
  (umask 077 && mkdir -p "$(dirname "$key_file")" && openssl rand -base64 32 >"$key_file")
fi
MCP_S3_TOKEN_KEY="$(<"$key_file")"
export MCP_S3_TOKEN_KEY

# Inside a bridge network, 127.0.0.1 is the container itself.
to_host() { sed -E 's#(//|@)(127\.0\.0\.1|localhost)([:/]|$)#\1host.docker.internal\3#' <<<"$1"; }
S3_ENDPOINT_URL="$(to_host "${S3_ENDPOINT_URL:-http://127.0.0.1:19000}")"
AWS_ACCESS_KEY_ID="${AWS_ACCESS_KEY_ID:-mcpuser}"
AWS_SECRET_ACCESS_KEY="${AWS_SECRET_ACCESS_KEY:-mcpuser-secret-123}"
export S3_ENDPOINT_URL AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY

docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null

if [[ "$mode" == "local" ]]; then
  docker rm -f "$TUNNEL" >/dev/null 2>&1 || true
  url="http://localhost:$PORT"
  proxy_hops=0
else
  proxy_hops=1
  # A new tunnel gets a new random URL, so a running one is reused.
  if [[ "$(docker inspect -f '{{.State.Running}}' "$TUNNEL" 2>/dev/null || true)" != "true" ]]; then
    docker rm -f "$TUNNEL" >/dev/null 2>&1 || true
    docker run -d --name "$TUNNEL" --network "$NET" "$CLOUDFLARED_IMAGE" \
      tunnel --no-autoupdate --url "http://$APP:3000" >/dev/null
  fi

  url=""
  for _ in $(seq 30); do
    url="$(docker logs "$TUNNEL" 2>&1 | grep -oE 'https://[a-z0-9]+(-[a-z0-9]+)+\.trycloudflare\.com' | tail -n 1 || true)"
    [[ -n "$url" ]] && break
    sleep 1
  done
  if [[ -z "$url" ]]; then
    echo "No tunnel URL yet. Check: docker logs $TUNNEL" >&2
    exit 1
  fi
fi

# Daily audit files (audit-YYYY-MM-DD.txt). MCP_S3_AUDIT_LOG_DIR is a folder on this machine,
# relative to the folder the script is run from; default ./audit. Set it to '' to turn the files
# off. It is mounted into the container, whose user "node" (uid 1000) must be able to write it.
audit_dir="${MCP_S3_AUDIT_LOG_DIR-./audit}"
audit_args=()
if [[ -n "$audit_dir" ]]; then
  (umask 077 && mkdir -p "$audit_dir")
  audit_dir="$(cd "$audit_dir" && pwd)"
  audit_args=(-v "$audit_dir:/var/log/mcp-s3" -e MCP_S3_AUDIT_LOG_DIR=/var/log/mcp-s3)
fi

# Exactly one of S3_ROOT_PREFIXES (comma-separated allowlist) or S3_ROOT_PREFIX goes to the
# server. The single-root default ("ws/") only applies when S3_ROOT_PREFIXES is unset.
root_args=()
if [[ -n "${S3_ROOT_PREFIXES:-}" ]]; then
  root_args=(-e "S3_ROOT_PREFIXES=$S3_ROOT_PREFIXES")
else
  root_args=(-e "S3_ROOT_PREFIX=${S3_ROOT_PREFIX:-ws/}")
fi

# Endpoint a browser can reach, used only to sign view links (MCP_S3_PRESIGN_URLS=true).
public_endpoint_args=()
if [[ -n "${S3_PUBLIC_ENDPOINT_URL:-}" ]]; then public_endpoint_args=(-e "S3_PUBLIC_ENDPOINT_URL=$S3_PUBLIC_ENDPOINT_URL"); fi

docker rm -f "$APP" >/dev/null 2>&1 || true
# Secrets are passed by name (-e VAR) so they do not appear in the process list.
docker run -d --name "$APP" --restart unless-stopped --network "$NET" \
  -p "127.0.0.1:$PORT:3000" \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  -e S3_BUCKET="${S3_BUCKET:-iamtest}" \
  "${root_args[@]}" \
  -e AWS_REGION="${AWS_REGION:-us-east-1}" \
  -e S3_ENDPOINT_URL \
  -e S3_FORCE_PATH_STYLE="${S3_FORCE_PATH_STYLE:-true}" \
  -e AWS_ACCESS_KEY_ID \
  -e AWS_SECRET_ACCESS_KEY \
  -e MCP_S3_TOKEN_KEY \
  -e MCP_S3_AUTH_USERNAME="${MCP_S3_AUTH_USERNAME:-admin}" \
  -e MCP_S3_AUTH_PASSWORD \
  -e MCP_S3_PUBLIC_URL="$url" \
  -e MCP_S3_TRUST_PROXY="$proxy_hops" \
  -e MCP_S3_PRESIGN_URLS="${MCP_S3_PRESIGN_URLS:-false}" \
  -e MCP_S3_PRESIGN_TTL_SECONDS="${MCP_S3_PRESIGN_TTL_SECONDS:-900}" \
  ${public_endpoint_args[@]+"${public_endpoint_args[@]}"} \
  ${audit_args[@]+"${audit_args[@]}"} \
  mcp-s3 >/dev/null

for _ in $(seq 30); do
  if curl -fsS -m 2 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then
    echo "MCP URL : $url/mcp"
    echo "Login   : ${MCP_S3_AUTH_USERNAME:-admin}"
    if [[ -n "$audit_dir" ]]; then echo "Audit   : $audit_dir/audit-YYYY-MM-DD.txt"; fi
    echo "Stop    : $0 stop"
    exit 0
  fi
  sleep 1
done
echo "Server is not healthy. Check: docker logs $APP" >&2
exit 1
