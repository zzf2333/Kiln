#!/usr/bin/env bash
# Kiln 零副作用真实入口冒烟脚本（隔离 KILN_HOME + 零付费 Token + 自动清理）
# 用法：bash .agents/skills/verify-kiln/scripts/smoke.sh [PORT]
set -euo pipefail

export PATH="/Users/saonian/.local/share/mise/installs/node/24.20.0/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
KILN_ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
KILN_BIN="$KILN_ROOT/packages/cli/dist/bin.js"
PORT="${1:-4399}"

if [[ ! -f "$KILN_BIN" || ! -f "$KILN_ROOT/packages/kernel/public/index.html" ]]; then
  echo "[verify-kiln] 缺少构建产物，请先在仓库根目录运行 pnpm build" >&2
  exit 1
fi

TMP_ROOT="$(mktemp -d /tmp/kiln-verify-smoke.XXXXXX)"
export KILN_HOME="$TMP_ROOT/kiln-home"

cleanup() {
  node "$KILN_BIN" down --kiln-home "$KILN_HOME" >/dev/null 2>&1 || true
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

mkdir -p "$KILN_HOME/config" "$TMP_ROOT/fixture-repo"
printf 'schema_version: 1\nproviders: []\n' > "$KILN_HOME/config/providers.yaml"
printf 'schema_version: 1\nsynced_at: "%s"\nmodels: {}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$KILN_HOME/config/pricing.yaml"

git -C "$TMP_ROOT/fixture-repo" init -b main -q
git -C "$TMP_ROOT/fixture-repo" config user.email "verify@kiln.local"
git -C "$TMP_ROOT/fixture-repo" config user.name "Kiln Verify"
printf '{"name":"kiln-smoke-fixture","scripts":{"test":"node -e \\"process.exit(0)\\""}}\n' > "$TMP_ROOT/fixture-repo/package.json"
git -C "$TMP_ROOT/fixture-repo" add package.json
git -C "$TMP_ROOT/fixture-repo" commit -m "chore: init fixture" -q

echo "[1/5] 启动隔离 kilnd (127.0.0.1:$PORT, KILN_HOME=$KILN_HOME) ..."
node "$KILN_BIN" up --kiln-home "$KILN_HOME" --port "$PORT"

SOCK_PERM="$(stat -f '%Lp' "$KILN_HOME/run/kilnd.sock")"
[[ "$SOCK_PERM" == "600" ]] || { echo "FAIL: kilnd.sock 权限异常 ($SOCK_PERM != 600)" >&2; exit 1; }

echo "[2/5] 校验 /api/health 与生产态 Web 首页 ..."
HEALTH_JSON="$(curl -fsS "http://127.0.0.1:$PORT/api/health")"
echo "  health: $HEALTH_JSON"
[[ "$HEALTH_JSON" == *'"ok":true'* && "$HEALTH_JSON" == *'"mode":"local"'* ]]
HTML_HEAD="$(curl -fsS "http://127.0.0.1:$PORT/" | head -n 5)"
[[ "$HTML_HEAD" == *"<!doctype html>"* ]]

echo "[3/5] 校验本地端口反代头 Fail-Closed 拦截 (预期 403) ..."
PROXY_CODE="$(curl -s -o /dev/null -w '%{http_code}' -H 'X-Forwarded-For: 203.0.113.9' "http://127.0.0.1:$PORT/api/bootstrap")"
[[ "$PROXY_CODE" == "403" ]] || { echo "FAIL: 反代头未拦截 (status=$PROXY_CODE)" >&2; exit 1; }

echo "[4/5] 校验空间注册、草稿创建、极速命令帮助与 doctor 诊断 ..."
node "$KILN_BIN" run --help >/dev/null
node "$KILN_BIN" dispatch --help >/dev/null
node "$KILN_BIN" watch --help >/dev/null
node "$KILN_BIN" space add "$TMP_ROOT/fixture-repo" --id smoke --accept-cmd "npm test" --kiln-home "$KILN_HOME" --port "$PORT" --json >/dev/null
DRAFT_OUT="$(node "$KILN_BIN" draft "Smoke test task" --space smoke --priority P1 --track L1 --kiln-home "$KILN_HOME" --port "$PORT")"
echo "  $DRAFT_OUT"
DOC_JSON="$(node "$KILN_BIN" doctor --kiln-home "$KILN_HOME" --port "$PORT" --json)"
[[ "$DOC_JSON" == *'"ok": true'* ]]

echo "[5/5] 校验优雅停机与句柄回收 ..."
node "$KILN_BIN" down --kiln-home "$KILN_HOME"
[[ ! -e "$KILN_HOME/run/kilnd.sock" && ! -e "$KILN_HOME/run/kilnd.pid" ]]

echo "PASS: verify-kiln 真实入口基线冒烟全部通过。"
