#!/usr/bin/env bash
# 画布 AI 创作平台 · 裸机部署脚本（Linux）
#
# 用法：
#   sudo ./deploy/install.sh                    # 装到 /opt/huabu
#   sudo ./deploy/install.sh --dir /srv/huabu   # 自定义目录
#   sudo ./deploy/install.sh --migrate          # 谨慎升级：停两个服务→备份→dry-run→显式迁移→再启动
#
# 做的事：
#   1. 检查 Python 3.11+
#   2. 升级时先停掉旧 API 与旧 worker（不能漏停 worker）
#   3. 建 venv、装依赖，覆盖代码，保留 .env 与 data
#   4. 生成 .env（含随机 JWT 密钥，仅在不存在时）
#   5. 注册 huabu.service 与 huabu-worker.service
#   6. 先起 API 并等健康，再起 worker（空库建表由 API 完成）
#
# 不会做的事：装 Nginx、配 HTTPS、开防火墙——这些按客户环境单独处理。
# 迁移：服务启动时自动完成（app 自动备份 + fail-closed 校验 + 原子 DDL）；
# 加 --migrate 则是谨慎路径——先人工备份 + dry-run 核对，再显式迁移后启动。

set -euo pipefail

INSTALL_DIR="/opt/huabu"
PORT="8000"
SERVICE="huabu"
WORKER_SERVICE="huabu-worker"
MIGRATE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --migrate) MIGRATE=1; shift ;;
    *) echo "未知参数: $1"; exit 1 ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "请用 root 运行：sudo $0"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
SERVER_SRC="$REPO_DIR/apps/server"
ENV_FILE="$INSTALL_DIR/.env"

echo "==> 检查 Python"
PY=""
for cand in python3.13 python3.12 python3.11 python3; do
  if command -v "$cand" >/dev/null 2>&1; then
    ver=$("$cand" -c 'import sys; print("%d.%d" % sys.version_info[:2])')
    major=${ver%%.*}; minor=${ver##*.}
    if [[ "$major" -eq 3 && "$minor" -ge 11 ]]; then PY="$cand"; break; fi
  fi
done
if [[ -z "$PY" ]]; then
  echo "需要 Python 3.11 及以上，未找到。请先安装。"
  exit 1
fi
echo "   使用 $PY ($($PY -V))"

# 升级时必须先停掉旧的两个服务：只停 API 会让旧 worker 继续持有租约并写库。
if command -v systemctl >/dev/null 2>&1; then
  echo "==> 停止旧服务（API + worker，若存在）"
  systemctl stop "$WORKER_SERVICE" 2>/dev/null && echo "   已停止 $WORKER_SERVICE" || true
  systemctl stop "$SERVICE" 2>/dev/null && echo "   已停止 $SERVICE" || true
fi

echo "==> 创建目录 $INSTALL_DIR"
mkdir -p "$INSTALL_DIR"/{app,data/assets}
rm -rf "$INSTALL_DIR/app/app" "$INSTALL_DIR/app/theme"
cp -r "$SERVER_SRC"/app "$INSTALL_DIR/app/"
cp "$SERVER_SRC"/requirements.txt "$INSTALL_DIR/app/"

echo "==> 部署主题"
# 主题不是可选资源：缺了 /api/public/theme 会 500，客户端拿不到品牌配置
if [[ -d "$SERVER_SRC/theme" ]]; then
  cp -r "$SERVER_SRC"/theme "$INSTALL_DIR/app/theme"
  echo "   已复制 theme/default.json"
else
  echo "   ❌ 缺少 $SERVER_SRC/theme，安装包不完整，停止"
  exit 1
fi

echo "==> 部署管理后台"
# 构建产物优先取刚构建的 apps/admin/dist，其次用随包带的 apps/server/admin_dist
if [[ -d "$REPO_DIR/apps/admin/dist" ]]; then
  rm -rf "$INSTALL_DIR/app/admin_dist"
  cp -r "$REPO_DIR/apps/admin/dist" "$INSTALL_DIR/app/admin_dist"
  echo "   已从 apps/admin/dist 复制"
elif [[ -d "$REPO_DIR/apps/server/admin_dist" ]]; then
  rm -rf "$INSTALL_DIR/app/admin_dist"
  cp -r "$REPO_DIR/apps/server/admin_dist" "$INSTALL_DIR/app/admin_dist"
  echo "   已从 apps/server/admin_dist 复制"
else
  echo "   ⚠️  未找到管理后台构建产物，/admin 将不可用"
  echo "      有 Node 环境时先执行：pnpm --filter @huabu/admin build"
fi

echo "==> 创建虚拟环境"
if [[ ! -d "$INSTALL_DIR/venv" ]]; then
  "$PY" -m venv "$INSTALL_DIR/venv"
fi
"$INSTALL_DIR/venv/bin/pip" install --quiet --upgrade pip
"$INSTALL_DIR/venv/bin/pip" install --quiet -r "$INSTALL_DIR/app/requirements.txt"

echo "==> 生成配置"
if [[ ! -f "$ENV_FILE" ]]; then
  SECRET=$("$PY" -c 'import secrets; print(secrets.token_urlsafe(48))')
  cat > "$ENV_FILE" <<ENV
JWT_SECRET=$SECRET
DATABASE_URL=sqlite:///$INSTALL_DIR/data/huabu.db
ASSET_DIR=$INSTALL_DIR/data/assets
CREDIT_CNY=0.01
CORS_ORIGINS=http://localhost:5173,http://127.0.0.1:5173,http://localhost:5174,http://127.0.0.1:5174,app://huabu
ENV
  chmod 600 "$ENV_FILE"
  echo "   已生成 $ENV_FILE（请按需补充供应商 Key）"
else
  echo "   $ENV_FILE 已存在，跳过（保留客户现有配置）"
fi

# 只读 .env 里的 DATABASE_URL（不打印文件内容，避免泄露密钥），
# 用来判断是否已有旧库、以及显式迁移时该迁移哪个文件。
DATABASE_URL=""
if [[ -f "$ENV_FILE" ]]; then
  DATABASE_URL="$(sed -n 's/^[[:space:]]*DATABASE_URL[[:space:]]*=[[:space:]]*//p' "$ENV_FILE" | tail -n 1)"
  # 允许 .env 用引号包裹或带 CRLF（"sqlite:///..." / 'sqlite:///...'）
  DATABASE_URL="${DATABASE_URL%$'\r'}"
  DATABASE_URL="${DATABASE_URL#\"}"; DATABASE_URL="${DATABASE_URL%\"}"
  DATABASE_URL="${DATABASE_URL#\'}"; DATABASE_URL="${DATABASE_URL%\'}"
fi
DATABASE_URL="${DATABASE_URL:-sqlite:///$INSTALL_DIR/data/huabu.db}"

# sqlite:////abs/path -> /abs/path；sqlite:///rel/path -> $INSTALL_DIR/app/rel/path
db_path_from_url() {
  local url="$1" p
  case "$url" in
    sqlite:///*) p="${url#sqlite:///}" ;;
    *) return 1 ;;
  esac
  if [[ "$p" == /* ]]; then printf '%s\n' "$p"; else printf '%s\n' "$INSTALL_DIR/app/$p"; fi
}

DB_PATH="$(db_path_from_url "$DATABASE_URL" || true)"

if [[ -n "$DB_PATH" && -f "$DB_PATH" ]]; then
  echo "==> 检测到已存在的数据库：$DB_PATH"
  if [[ "$MIGRATE" -eq 1 ]]; then
    echo "   先做一致性备份（sqlite backup API，含 WAL 已提交数据）"
    HUABU_DB="$DB_PATH" "$INSTALL_DIR/venv/bin/python" - <<'PY'
import os, sqlite3, time

src = os.environ["HUABU_DB"]
dst = src + ".bak-" + time.strftime("%Y%m%d%H%M%S")
s = sqlite3.connect(src)
d = sqlite3.connect(dst)
try:
    s.backup(d)
finally:
    d.close(); s.close()
print("   已备份到", dst)
PY

    echo "   核对迁移计划（--dry-run，只读）"
    ( cd "$INSTALL_DIR/app" && "$INSTALL_DIR/venv/bin/python" -m app.migrate --database-url "$DATABASE_URL" --dry-run )
    echo "   应用迁移（显式）"
    ( cd "$INSTALL_DIR/app" && "$INSTALL_DIR/venv/bin/python" -m app.migrate --database-url "$DATABASE_URL" )
  else
    echo "   服务启动时会自动迁移（自动备份 + fail-closed 校验 + 原子 DDL），无需手动步骤。"
    echo "   如需先人工核对迁移计划，可加 --migrate 做备份 + dry-run + 显式迁移后再启动。"
  fi
else
  echo "==> 未发现已有数据库，按空库安装（首次启动自动建表）"
fi

echo "==> 注册 systemd 服务"
cat > "/etc/systemd/system/$SERVICE.service" <<UNIT
[Unit]
Description=Huabu AI Canvas Server
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=$INSTALL_DIR/app
EnvironmentFile=$INSTALL_DIR/.env
ExecStart=$INSTALL_DIR/venv/bin/uvicorn app.main:app --host 0.0.0.0 --port $PORT
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT

# worker 与 API 同目录、同 .env、同数据库与素材目录；
# 不给 worker 设 HTTP 探针（它不监听端口），靠 Restart=always 自愈。
cat > "/etc/systemd/system/$WORKER_SERVICE.service" <<UNIT
[Unit]
Description=Huabu AI Canvas Worker (SQL queue consumer)
After=network.target $SERVICE.service
Wants=$SERVICE.service

[Service]
Type=simple
User=root
WorkingDirectory=$INSTALL_DIR/app
EnvironmentFile=$INSTALL_DIR/.env
ExecStart=$INSTALL_DIR/venv/bin/python -m app.queue_worker
Restart=always
RestartSec=5
# 收到 SIGTERM 后停止领取并排空在飞任务：要长于 job_drain_seconds（默认 30s）
KillSignal=SIGTERM
TimeoutStopSec=45
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable "$SERVICE" "$WORKER_SERVICE"

echo "==> 启动 API"
systemctl restart "$SERVICE"

echo "==> 等待 API 健康（worker 依赖它完成空库建表 / 旧库自动迁移）"
HEALTH_OK=0
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then HEALTH_OK=1; break; fi
  sleep 1
done

if [[ "$HEALTH_OK" -ne 1 ]]; then
  echo "   ❌ API 未在 30 秒内就绪，worker 不启动。查看日志：journalctl -u $SERVICE -n 50"
  exit 1
fi

echo "==> 启动 worker"
systemctl restart "$WORKER_SERVICE"
sleep 2

echo "==> 健康检查"
if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null; then
  echo "   ✅ 服务已启动：http://127.0.0.1:$PORT"
  echo "   首次启动是空库：只自动建表，没有演示账号/积分/模型，管理员按 deploy/README.md 第四节创建"
  echo "   🖥️  管理后台：http://<服务器IP>:$PORT/admin"
  echo "   📄 接口文档：http://127.0.0.1:$PORT/docs"
  if systemctl is-active --quiet "$WORKER_SERVICE"; then
    echo "   ⚙️  队列 worker 运行中：systemctl status $WORKER_SERVICE"
  else
    echo "   ⚠️  worker 未在运行：journalctl -u $WORKER_SERVICE -n 50"
    echo "       队列任务会一直停在 pending，先查上面的日志。"
  fi
  echo
  echo "   安装目录：$INSTALL_DIR"
  echo "   数据目录：$INSTALL_DIR/data"
  echo "   管理服务：systemctl status $SERVICE"
  echo "   管理队列：systemctl status $WORKER_SERVICE"
  echo "   查看日志：journalctl -u $SERVICE -u $WORKER_SERVICE -f"
else
  echo "   ❌ 启动失败，查看日志：journalctl -u $SERVICE -n 50"
  exit 1
fi
