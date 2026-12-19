#!/usr/bin/env bash
# 隔离验证「生产包」：不需要 Docker、不需要 root、不碰真实库/素材/供应商 Key。
#
# 做的事：
#   1. 按 deploy/install.sh 的布局把 服务端代码 + 主题 + 管理后台产物 拷到临时目录
#   2. 用一个全新的临时 SQLite 文件库启动真实 uvicorn（首次启动路径）
#   3. 验证 /api/health、/api/public/theme、/admin 都可用；空库没有演示账号/模型/供应商
#   4. 停掉再起一次，验证幂等（表已存在、数据不变）
#
# 用法：
#   ./deploy/verify-package.sh
#   ALLOW_NO_ADMIN=1 ./deploy/verify-package.sh   # 允许没有管理后台产物（跳过 /admin 检查）
#
# 退出码：0 通过；1 校验失败；3 本机缺运行时依赖。

set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVER_SRC="$REPO_DIR/apps/server"
ALLOW_NO_ADMIN="${ALLOW_NO_ADMIN:-0}"

EXPECTED_TABLES="app_settings assets canvas_edges canvas_groups canvas_nodes canvases ledgers models projects providers provider_keys recharge_requests tasks users"

say() { echo "==> $*"; }
fail() { echo "❌ $*" >&2; exit 1; }

# ---------- 选运行时 ----------
PY=""
for cand in "$SERVER_SRC/.venv/bin/python" "$(command -v python3 || true)"; do
  if [[ -n "$cand" && -x "$cand" ]]; then
    if "$cand" -c 'import fastapi, uvicorn, sqlalchemy' >/dev/null 2>&1; then PY="$cand"; break; fi
  fi
done
[[ -n "$PY" ]] || fail "找不到带 fastapi/uvicorn/sqlalchemy 的 python（先建 apps/server/.venv 并装 requirements.txt）；退出码 3"
echo "运行时：$PY ($("$PY" -V 2>&1))"

STAGE="$(mktemp -d /tmp/huabu-verify-XXXXXX)"
SERVER_PID=""
cleanup() {
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then kill "$SERVER_PID" 2>/dev/null || true; wait "$SERVER_PID" 2>/dev/null || true; fi
  rm -rf "$STAGE"
}
trap cleanup EXIT

# ---------- 1) 摆出生产包布局（与 install.sh 一致） ----------
say "布局临时生产包：$STAGE/app"
mkdir -p "$STAGE/app" "$STAGE/data/assets"
cp -r "$SERVER_SRC/app" "$STAGE/app/"
cp "$SERVER_SRC/requirements.txt" "$STAGE/app/"
[[ -d "$SERVER_SRC/theme" ]] || fail "服务端缺少 theme/（主题是必需资源）"
cp -r "$SERVER_SRC/theme" "$STAGE/app/theme"

ADMIN_SRC=""
if [[ -d "$REPO_DIR/apps/admin/dist" ]]; then ADMIN_SRC="$REPO_DIR/apps/admin/dist"
elif [[ -d "$SERVER_SRC/admin_dist" ]]; then ADMIN_SRC="$SERVER_SRC/admin_dist"
fi
if [[ -n "$ADMIN_SRC" ]]; then
  cp -r "$ADMIN_SRC" "$STAGE/app/admin_dist"
  echo "   管理后台产物：$ADMIN_SRC"
elif [[ "$ALLOW_NO_ADMIN" == "1" ]]; then
  echo "   ⚠️  没有管理后台产物，跳过 /admin 检查（ALLOW_NO_ADMIN=1）"
else
  fail "没有管理后台产物：先 pnpm --filter @huabu/admin build，或用 ALLOW_NO_ADMIN=1 跳过"
fi

# ---------- 2) 起服务（首次启动 / 空库） ----------
PORT="$("$PY" - <<'PY'
import socket
s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()
PY
)"
SECRET="$("$PY" -c 'import secrets; print(secrets.token_urlsafe(48))')"
DB_PATH="$STAGE/data/huabu.db"
export DATABASE_URL="sqlite:///$DB_PATH"
export ASSET_DIR="$STAGE/data/assets"
export JWT_SECRET="$SECRET"
export CORS_ORIGINS="http://localhost:5173"
LOG="$STAGE/server.log"

start_server() {
  ( cd "$STAGE/app" && exec "$PY" -m uvicorn app.main:app --host 127.0.0.1 --port "$PORT" --log-level info ) >"$LOG" 2>&1 &
  SERVER_PID=$!
  local waited=0
  while (( waited < 40 )); do
    if "$PY" - "$PORT" <<'PY' >/dev/null 2>&1
import sys, urllib.request
port = sys.argv[1]
urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=2).read()
PY
    then return 0; fi
    sleep 0.5
    waited=$((waited + 1))
    kill -0 "$SERVER_PID" 2>/dev/null || break
  done
  echo "---- server.log ----" >&2
  tail -40 "$LOG" >&2 || true
  return 1
}

stop_server() {
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  SERVER_PID=""
}

say "首次启动（空库）：127.0.0.1:$PORT"
start_server || fail "首次启动失败（空库建表/启动异常）"

# ---------- 3) 校验首启结果 ----------
"$PY" - "$PORT" "$DB_PATH" "$EXPECTED_TABLES" "$ALLOW_NO_ADMIN" <<'PY' || fail "首次启动校验未通过"
import json, sqlite3, sys, urllib.error, urllib.request

port, db_path, expected_tables, allow_no_admin = sys.argv[1], sys.argv[2], sys.argv[3].split(), sys.argv[4] == "1"
base = f"http://127.0.0.1:{port}"

def get(path):
    with urllib.request.urlopen(base + path, timeout=5) as r:
        return r.status, r.headers.get("content-type", ""), r.read()

status, _, body = get("/api/health")
assert status == 200, f"/api/health {status}"
assert json.loads(body)["status"] == "ok", body

status, _, body = get("/api/public/theme")
assert status == 200, f"/api/public/theme {status}"
theme = json.loads(body)
assert theme["brand"]["name"], "主题缺少品牌名"

if not allow_no_admin:
    status, ctype, body = get("/admin")
    assert status == 200, f"/admin {status}"
    assert "text/html" in ctype, ctype
    assert b"<div id=" in body or b"<!doctype html" in body.lower(), body[:120]

# 空库不 seed：demo 账号不存在
req = urllib.request.Request(
    base + "/api/auth/login",
    data=json.dumps({"account": "demo", "password": "demo1234"}).encode(),
    headers={"Content-Type": "application/json"},
    method="POST",
)
try:
    with urllib.request.urlopen(req, timeout=5) as r:
        raise AssertionError(f"空库居然能登录 demo：{r.status}")
except urllib.error.HTTPError as exc:
    assert exc.code in (401, 400), f"登录返回 {exc.code}"

con = sqlite3.connect(db_path)
tables = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
missing = set(expected_tables) - tables
assert not missing, f"建表不全，缺：{sorted(missing)}"
for table in ("users", "models", "providers", "ledgers"):
    count = con.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
    assert count == 0, f"{table} 不该有 seed 数据，实际 {count} 行"
con.close()
print("   首启校验通过：health / theme" + ("" if allow_no_admin else " / admin") + " 可用，空库无 seed")
PY

# ---------- 4) 重启一次：幂等 ----------
say "重启验证幂等（表已存在、数据不丢）"
stop_server
start_server || fail "再次启动失败（幂等建表/校验异常）"

"$PY" - "$PORT" "$DB_PATH" "$EXPECTED_TABLES" <<'PY' || fail "重启校验未通过"
import json, sqlite3, sys, urllib.request

port, db_path, expected_tables = sys.argv[1], sys.argv[2], sys.argv[3].split()
base = f"http://127.0.0.1:{port}"
with urllib.request.urlopen(base + "/api/health", timeout=5) as r:
    assert r.status == 200
con = sqlite3.connect(db_path)
tables = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
assert set(expected_tables) <= tables, f"重启后表缺失：{sorted(set(expected_tables) - tables)}"
for table in ("users", "models", "providers"):
    assert con.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] == 0, f"{table} 重启后被写入数据"
con.close()
print("   重启校验通过：服务正常，未补 seed，表结构未变")
PY

stop_server
say "生产包验证通过（临时目录已清理）"
echo "   提示：真实镜像构建与容器启动由验收方执行；本脚本只验证包内容与首启/重启行为"
