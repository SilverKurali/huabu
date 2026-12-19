#!/usr/bin/env bash
# Work5 worker 部署接线 · 定向测试（静态 + 沙箱）
#
# 覆盖：
#   1. 两个 shell 脚本的语法与 shellcheck（可用时）
#   2. install.sh 同时注册 huabu + huabu-worker，升级时先停两者，旧库默认自动迁移（--migrate 走显式路径）
#   3. worker systemd unit 的真实内容（工作目录/同 env/入口/优雅停止/重启策略）
#   4. uninstall.sh 同时移除两者且不删数据
#   5. docker-compose.yml 的 worker 服务结构（共享镜像/env/卷、无端口、禁用 HTTP 探针、等 API 健康）
#   6. 沙箱执行 install.sh/uninstall.sh：用假 PATH（systemctl/curl/python/sleep）与临时
#      /etc/systemd/system、临时安装目录跑完整控制流；不执行真实 systemctl/sudo，
#      不读 .env/真实数据库，不联网，不调用真实模型。
#
# 用法：bash deploy/tests/test_worker_deployment.sh
# 退出码：0 全通过；1 有失败。compose/docker 不可用时相关检查记为 skip。

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$(dirname "$HERE")")"
INSTALL_SH="$ROOT/deploy/install.sh"
UNINSTALL_SH="$ROOT/deploy/uninstall.sh"
COMPOSE="$ROOT/docker-compose.yml"

PASS=0
FAIL=0
SKIP=0

ok()   { PASS=$((PASS + 1)); printf 'ok   %s\n' "$*"; }
bad()  { FAIL=$((FAIL + 1)); printf 'FAIL %s\n' "$*"; }
skip() { SKIP=$((SKIP + 1)); printf 'skip %s\n' "$*"; }

section() { printf '\n== %s ==\n' "$*"; }

# grep -F 字面断言
has() {
  local file="$1" needle="$2" desc="$3"
  if grep -qF -- "$needle" "$file" 2>/dev/null; then ok "$desc"; else bad "$desc（未找到：$needle）"; fi
}
hasnt() {
  local file="$1" needle="$2" desc="$3"
  if grep -qF -- "$needle" "$file" 2>/dev/null; then bad "$desc（不应出现：$needle）"; else ok "$desc"; fi
}
has_re() {
  local file="$1" re="$2" desc="$3"
  if grep -qE -- "$re" "$file" 2>/dev/null; then ok "$desc"; else bad "$desc（不匹配：$re）"; fi
}
line_no() { grep -nF -- "$2" "$1" 2>/dev/null | head -1 | cut -d: -f1; }
line_no_re() { grep -nE -- "$2" "$1" 2>/dev/null | head -1 | cut -d: -f1; }

# 断言 file 中 pat_a 出现在 pat_b 之前（都按字面匹配，取首次出现）
before() {
  local file="$1" a="$2" b="$3" desc="$4"
  local la lb
  la="$(line_no "$file" "$a")"
  lb="$(line_no "$file" "$b")"
  if [[ -n "$la" && -n "$lb" && "$la" -lt "$lb" ]]; then
    ok "$desc（第 $la 行先于第 $lb 行）"
  else
    bad "$desc（a=$la b=$lb）"
  fi
}

# 同上，但用正则精确锚定行尾，避免 "systemctl stop huabu" 命中 "systemctl stop huabu-worker"
before_re() {
  local file="$1" a="$2" b="$3" desc="$4"
  local la lb
  la="$(line_no_re "$file" "$a")"
  lb="$(line_no_re "$file" "$b")"
  if [[ -n "$la" && -n "$lb" && "$la" -lt "$lb" ]]; then
    ok "$desc（第 $la 行先于第 $lb 行）"
  else
    bad "$desc（a=$la b=$lb）"
  fi
}

# ============================================================
section "1. 语法与静态检查"
# ============================================================
if bash -n "$INSTALL_SH" 2>/dev/null; then ok "deploy/install.sh bash -n"; else bad "deploy/install.sh bash -n"; fi
if bash -n "$UNINSTALL_SH" 2>/dev/null; then ok "deploy/uninstall.sh bash -n"; else bad "deploy/uninstall.sh bash -n"; fi

if command -v shellcheck >/dev/null 2>&1; then
  if shellcheck -S warning "$INSTALL_SH" "$UNINSTALL_SH" >/dev/null 2>&1; then
    ok "shellcheck -S warning 两个部署脚本"
  else
    bad "shellcheck -S warning 两个部署脚本"
  fi
else
  skip "shellcheck 未安装"
fi

# ============================================================
section "2. install.sh：两个服务与旧库门禁"
# ============================================================
has "$INSTALL_SH" 'WORKER_SERVICE="huabu-worker"' "install.sh 定义 huabu-worker"
before "$INSTALL_SH" 'systemctl stop "$WORKER_SERVICE"' 'systemctl stop "$SERVICE"' "升级时先停 worker 再停 API"
has "$INSTALL_SH" 'systemctl enable "$SERVICE" "$WORKER_SERVICE"' "同时 enable 两个服务"
has "$INSTALL_SH" 'systemctl restart "$SERVICE"' "启动 API"
has "$INSTALL_SH" 'systemctl restart "$WORKER_SERVICE"' "启动 worker"
before "$INSTALL_SH" 'systemctl restart "$SERVICE"' 'systemctl restart "$WORKER_SERVICE"' "先 API 后 worker"
has "$INSTALL_SH" 'DATABASE_URL=sqlite:///$INSTALL_DIR/data/huabu.db' ".env 生成的库路径与 worker 同源"

# 旧库默认自动迁移（服务启动时由 app 完成），加 --migrate 才走显式 备份→dry-run→迁移
has "$INSTALL_SH" 'if [[ -n "$DB_PATH" && -f "$DB_PATH" ]]' "检测已有数据库"
has "$INSTALL_SH" 'if [[ "$MIGRATE" -eq 1 ]]' "存在 --migrate 显式分支"
hasnt "$INSTALL_SH" 'exit 2' "不再因旧库未显式迁移而退出 2"
has "$INSTALL_SH" 'HUABU_DB="$DB_PATH" "$INSTALL_DIR/venv/bin/python" -' "迁移前用 sqlite backup API 备份"
has "$INSTALL_SH" '--database-url "$DATABASE_URL" --dry-run' "迁移前先 dry-run"
has "$INSTALL_SH" 'app.migrate --database-url "$DATABASE_URL" )' "显式执行迁移"
before "$INSTALL_SH" 'HUABU_DB="$DB_PATH" "$INSTALL_DIR/venv/bin/python" -' 'migrate --database-url "$DATABASE_URL" --dry-run )' "备份先于 dry-run"
before "$INSTALL_SH" 'migrate --database-url "$DATABASE_URL" --dry-run )' 'migrate --database-url "$DATABASE_URL" )' "dry-run 先于真实迁移"

# 数据安全：不能删数据目录，不能 down -v
hasnt "$INSTALL_SH" 'rm -rf "$INSTALL_DIR/data' "install.sh 不删数据目录"
hasnt "$INSTALL_SH" 'down -v' "install.sh 不 down -v"

# ============================================================
section "3. worker systemd unit（从 install.sh 的 heredoc 渲染）"
# ============================================================
UNITS="$(mktemp)"
awk '
  /<<UNIT$/ { inside = 1; n += 1; next }
  inside && /^UNIT$/ { inside = 0; print "@@UNIT" n "@@"; next }
  inside { print }
' "$INSTALL_SH" >"$UNITS"

SERVER_UNIT="$(awk '/^@@UNIT1@@$/{exit} {print}' "$UNITS")"
WORKER_UNIT="$(awk '/^@@UNIT1@@$/{f=1;next} /^@@UNIT2@@$/{exit} f' "$UNITS")"
rm -f "$UNITS"

if [[ -n "$SERVER_UNIT" && -n "$WORKER_UNIT" ]]; then
  ok "install.sh 生成两个 systemd unit"
else
  bad "install.sh 未生成两个 systemd unit"
fi

check_unit_var() { # 内容 模式 描述
  if printf '%s\n' "$1" | grep -qE -- "$2"; then ok "$3"; else bad "$3"; fi
}

if printf '%s\n' "$SERVER_UNIT" | grep -qF 'uvicorn app.main:app'; then
  ok "第一个 unit 是 API（uvicorn）"
else
  bad "第一个 unit 应是 API（uvicorn）"
fi
if printf '%s\n' "$WORKER_UNIT" | grep -qF 'python -m app.queue_worker'; then
  ok "worker unit 入口为 python -m app.queue_worker"
else
  bad "worker unit 入口为 python -m app.queue_worker"
fi
if printf '%s\n' "$WORKER_UNIT" | grep -qF 'uvicorn'; then
  bad "worker unit 不应包含 uvicorn"
else
  ok "worker unit 不包含 uvicorn"
fi
check_unit_var "$WORKER_UNIT" '^WorkingDirectory=\$INSTALL_DIR/app$' "worker unit 工作目录与 API 相同"
check_unit_var "$WORKER_UNIT" '^EnvironmentFile=\$INSTALL_DIR/\.env$' "worker unit 使用同一个 .env"
check_unit_var "$WORKER_UNIT" '^After=network\.target \$SERVICE\.service$' "worker unit 排在 API 之后启动"
check_unit_var "$WORKER_UNIT" '^Restart=always$' "worker unit 重启策略 always"
check_unit_var "$WORKER_UNIT" '^RestartSec=5$' "worker unit RestartSec=5"
check_unit_var "$WORKER_UNIT" '^KillSignal=SIGTERM$' "worker unit 收到 SIGTERM 优雅停止"
check_unit_var "$WORKER_UNIT" '^TimeoutStopSec=45$' "worker unit 停止宽限 45s（> job_drain_seconds 默认 30）"
check_unit_var "$WORKER_UNIT" '^WantedBy=multi-user\.target$' "worker unit 开机自启"
if printf '%s\n' "$WORKER_UNIT" | grep -qE 'HealthCheck|healthcheck|curl'; then
  bad "worker unit 不应带 HTTP 探针（worker 不监听端口）"
else
  ok "worker unit 不带 HTTP 探针"
fi

# ============================================================
section "4. uninstall.sh：同时移除、保留数据"
# ============================================================
has "$UNINSTALL_SH" 'WORKER_SERVICE="huabu-worker"' "uninstall.sh 认识 huabu-worker"
before "$UNINSTALL_SH" 'systemctl stop "$WORKER_SERVICE"' 'systemctl stop "$SERVICE"' "卸载先停 worker"
before "$UNINSTALL_SH" 'systemctl disable "$WORKER_SERVICE"' 'systemctl disable "$SERVICE"' "先禁 worker"
has "$UNINSTALL_SH" '"/etc/systemd/system/$SERVICE.service"' "删除 API unit"
has "$UNINSTALL_SH" '"/etc/systemd/system/$WORKER_SERVICE.service"' "删除 worker unit"
if grep -qE -- 'rm +-r' "$UNINSTALL_SH"; then bad "uninstall.sh 不应递归删目录"; else ok "uninstall.sh 不递归删目录"; fi
has "$UNINSTALL_SH" '数据仍保留在' "卸载后提示数据保留"

# ============================================================
section "5. docker-compose worker 服务结构"
# ============================================================
compose_asserts() {
  python3 - "$COMPOSE" <<'PY'
import sys

try:
    import yaml
except ImportError:
    print("SKIP\tpyyaml 不可用，跳过 compose 静态解析")
    raise SystemExit(0)

path = sys.argv[1]
with open(path, encoding="utf-8") as fh:
    doc = yaml.safe_load(fh)
services = doc.get("services") or {}
server = services.get("server") or {}
worker = services.get("worker")


def emit(ok, msg):
    print(("PASS\t" if ok else "FAIL\t") + msg)


if worker is None:
    emit(False, "compose 定义了 worker 服务")
    raise SystemExit(0)
emit(True, "compose 定义了 worker 服务")

emit(worker.get("image") == server.get("image"), "worker 与 server 共用同一镜像标签")
emit("build" not in worker, "worker 不重复声明 build（复用 server 镜像）")
emit(server.get("image") == "huabu/server:latest", "server 镜像标签为 huabu/server:latest")

emit("ports" not in worker or not worker.get("ports"), "worker 不暴露任何端口")
emit(worker.get("env_file") == server.get("env_file"), "worker 使用与 server 相同的 env_file")
emit(worker.get("environment") == server.get("environment"), "worker 的 DATABASE_URL/ASSET_DIR 与 server 一致")
emit(worker.get("volumes") == server.get("volumes"), "worker 挂载同一数据卷")
emit("huabu-data" in str(doc.get("volumes") or {}), "命名卷 huabu-data 保持声明")

hc = worker.get("healthcheck") or {}
emit(hc.get("disable") is True, "worker 显式禁用镜像级 HTTP healthcheck")
emit(bool((server.get("healthcheck") or {}).get("test")), "server 保留真实 HTTP healthcheck")

dep = (worker.get("depends_on") or {}).get("server") or {}
emit(dep.get("condition") == "service_healthy", "worker 等 server 健康后再启动（service_healthy）")

cmd = worker.get("command")
emit(cmd == ["python", "-m", "app.queue_worker"], "worker 命令为 python -m app.queue_worker")

grace = str(worker.get("stop_grace_period") or "")
try:
    grace_s = int(grace.rstrip("s")) if grace.endswith("s") else int(grace)
except ValueError:
    grace_s = -1
emit(grace_s > 30, "worker stop_grace_period 覆盖 job_drain_seconds 默认 30s")

emit("redis" not in services, "本轮编排没有 Redis 服务（SQL 持久队列事实）")
emit(all("redis" not in str(s.get("image", "")) for s in services.values()), "没有任何服务引用 redis 镜像")
PY
}

while IFS=$'\t' read -r status msg; do
  case "$status" in
    PASS) ok "$msg" ;;
    FAIL) bad "$msg" ;;
    SKIP) skip "${msg:-compose 检查}" ;;
    *) [[ -n "$status" ]] && bad "compose 断言输出异常：$status $msg" ;;
  esac
done < <(compose_asserts)

# compose config 只读解析（当前环境没有 compose 插件时跳过；不读真实 .env）
if docker compose version >/dev/null 2>&1; then
  COMPOSE_CMD=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE_CMD=(docker-compose)
else
  COMPOSE_CMD=()
fi

if [[ ${#COMPOSE_CMD[@]} -gt 0 ]]; then
  CFG_DIR="$(mktemp -d)"
  cp "$COMPOSE" "$CFG_DIR/docker-compose.yml"
  cat >"$CFG_DIR/.env" <<'ENV'
JWT_SECRET=test-only-placeholder
HOST_PORT=18000
DATABASE_URL=sqlite:////data/huabu.db
ENV
  if ( cd "$CFG_DIR" && "${COMPOSE_CMD[@]}" -f docker-compose.yml --env-file .env config -q ) >/dev/null 2>"$CFG_DIR/err.log"; then
    ok "compose config 只读解析通过（临时 .env，不触真实配置）"
  else
    bad "compose config 解析失败：$(head -3 "$CFG_DIR/err.log" | tr '\n' ' ')"
  fi
  rm -rf "$CFG_DIR"
else
  skip "docker compose / docker-compose 不可用，跳过 compose config 只读解析"
fi

# ============================================================
section "6. 沙箱执行 install.sh（假 PATH、临时 unit 目录、临时安装目录）"
# ============================================================
make_stub_dir() {
  local d="$1"
  mkdir -p "$d"

  cat >"$d/systemctl" <<'STUB'
#!/usr/bin/env bash
echo "systemctl $*" >>"${TRACE:?}"
exit 0
STUB

  cat >"$d/curl" <<'STUB'
#!/usr/bin/env bash
echo "curl $*" >>"${TRACE:?}"
printf '{"status":"ok"}'
exit 0
STUB

  cat >"$d/sleep" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB

  cat >"$d/python3.13" <<'STUB'
#!/usr/bin/env bash
echo "python $*" >>"${TRACE:?}"
case "${1:-}" in
  -V) echo "Python 3.12.0" ;;
  -c)
    case "${2:-}" in
      *version_info*) echo "3.12" ;;
      *secrets*) echo "stub-jwt-secret" ;;
      *) echo "ok" ;;
    esac
    ;;
  -m)
    if [[ "${2:-}" == "venv" ]]; then
      mkdir -p "${3:?}/bin"
      cp "$STUB_VENV_PY" "$3/bin/python"
      cp "$STUB_VENV_PIP" "$3/bin/pip"
      chmod +x "$3/bin/python" "$3/bin/pip"
    fi
    ;;
esac
exit 0
STUB

  cat >"$d/venv-python" <<'STUB'
#!/usr/bin/env bash
echo "venv-python $*" >>"${TRACE:?}"
if [[ "${1:-}" == "-" ]]; then
  # 模拟 install.sh 的 sqlite backup API：读掉 stdin，生成 .bak-stub
  cat >/dev/null
  echo "backup-stub" >>"${TRACE:?}"
  if [[ -n "${HUABU_DB:-}" && -f "${HUABU_DB}" ]]; then
    cp -p "$HUABU_DB" "${HUABU_DB}.bak-stub"
  fi
  exit 0
fi
if [[ "${1:-}" == "-m" ]]; then
  echo "venv-python $*" >>"${TRACE:?}"
fi
exit 0
STUB

  cat >"$d/venv-pip" <<'STUB'
#!/usr/bin/env bash
echo "pip $*" >>"${TRACE:?}"
exit 0
STUB

  chmod +x "$d"/*
}

prepare_sandbox() { # $1 = sandbox dir
  local sb="$1"
  mkdir -p "$sb"/{stub,etc/systemd/system,repo/deploy,repo/apps/server,repo/apps/admin}
  make_stub_dir "$sb/stub"

  # 被测脚本副本：root 检查改成 if false（不 sudo），unit 目录重定向到沙箱内
  sed -e 's|if \[\[ \$EUID -ne 0 \]\]; then|if false; then|' \
      -e "s|/etc/systemd/system|$sb/etc/systemd/system|g" \
      "$INSTALL_SH" >"$sb/repo/deploy/install.sh"

  sed -e 's|if \[\[ \$EUID -ne 0 \]\]; then|if false; then|' \
      -e "s|/etc/systemd/system|$sb/etc/systemd/system|g" \
      "$UNINSTALL_SH" >"$sb/repo/deploy/uninstall.sh"
  chmod +x "$sb/repo/deploy/"*.sh

  # install.sh 的真实输入：服务端代码、主题、管理后台构建产物
  cp -r "$ROOT/apps/server/app" "$sb/repo/apps/server/app"
  cp -r "$ROOT/apps/server/theme" "$sb/repo/apps/server/theme"
  cp -r "$ROOT/apps/server/admin_dist" "$sb/repo/apps/server/admin_dist"
  cp "$ROOT/apps/server/requirements.txt" "$sb/repo/apps/server/requirements.txt"
  mkdir -p "$sb/repo/apps/admin/dist"
  cp -r "$ROOT/apps/admin/dist/." "$sb/repo/apps/admin/dist/"
}

run_install_sandbox() { # $1 = sandbox, 其余为 install.sh 参数；输出写到 $1/out.log
  local sb="$1"
  shift
  ( cd "$sb/repo" && \
    PATH="$sb/stub:$PATH" \
    TRACE="$sb/trace" \
    STUB_VENV_PY="$sb/stub/venv-python" \
    STUB_VENV_PIP="$sb/stub/venv-pip" \
    bash "$sb/repo/deploy/install.sh" --dir "$sb/install" --port 18000 "$@" \
  ) >"$sb/out.log" 2>&1
  echo $?
}

# ---- 场景 A：空库全新安装，应启动 API→等健康→启动 worker ----
SB_A="$(mktemp -d)"
prepare_sandbox "$SB_A"
: >"$SB_A/trace"
RC="$(run_install_sandbox "$SB_A")"
if [[ "$RC" == "0" ]]; then ok "场景A 空库安装退出 0"; else bad "场景A 空库安装退出 $RC"; fi

TRACE_A="$SB_A/trace"
before_re "$TRACE_A" '^systemctl stop huabu-worker$' '^systemctl stop huabu$' "场景A 先停 worker"
before "$TRACE_A" "systemctl enable huabu huabu-worker" "systemctl restart huabu" "场景A 先 enable 再启动 API"
before "$TRACE_A" "systemctl restart huabu" "curl" "场景A 启动 API 后才探活"
before "$TRACE_A" "curl" "systemctl restart huabu-worker" "场景A 健康后才启动 worker"
if grep -qF -- "venv-python -m app.migrate" "$TRACE_A"; then
  bad "场景A 空库不应调用迁移"
else
  ok "场景A 空库不调用迁移"
fi
if [[ -f "$SB_A/etc/systemd/system/huabu-worker.service" ]] && \
   grep -qF 'python -m app.queue_worker' "$SB_A/etc/systemd/system/huabu-worker.service"; then
  ok "场景A 写出 huabu-worker.service"
else
  bad "场景A 写出 huabu-worker.service"
fi
if grep -qF "DATABASE_URL=sqlite:///$SB_A/install/data/huabu.db" "$SB_A/install/.env"; then
  ok "场景A .env 指向安装目录内的库（API 与 worker 同库）"
else
  bad "场景A .env 库路径不正确"
fi
# 新装模板必须与 app/config.py 的 cors_origins 默认来源一致：
# localhost 与 127.0.0.1 各两个端口 + 桌面来源 app://huabu。
# 少了 app://huabu，桌面安装包的请求会重新被 400 拦掉。
EXPECTED_CORS='CORS_ORIGINS=http://localhost:5173,http://127.0.0.1:5173,http://localhost:5174,http://127.0.0.1:5174,app://huabu'
if grep -qxF -- "$EXPECTED_CORS" "$SB_A/install/.env"; then
  ok "场景A 新装 .env 的 CORS_ORIGINS 含 127.0.0.1 两端口与 app://huabu"
else
  bad "场景A 新装 .env 的 CORS_ORIGINS 与 Settings 默认来源不一致"
fi
if [[ ! -f "$SB_A/install/data/huabu.db.bak-stub" ]]; then
  ok "场景A 没有多余备份"
else
  bad "场景A 不应产生备份"
fi
if grep -qF "队列 worker 运行中" "$SB_A/out.log"; then
  ok "场景A 输出确认 worker 在运行"
else
  bad "场景A 输出未确认 worker 状态"
fi
rm -rf "$SB_A"

# ---- 场景 B：已有旧库（客户自定义 .env/路径）但没加 --migrate ----
# 默认自动迁移：脚本不再退出 2，而是停两者→注册→启动服务；迁移交给服务启动时的
# app 自动完成（脚本本身不跑显式 app.migrate），且不改客户 .env 与数据库文件。
SB_B="$(mktemp -d)"
prepare_sandbox "$SB_B"
mkdir -p "$SB_B/install/userdata"
printf 'USER-DB-SENTINEL\n' >"$SB_B/install/userdata/custom.db"
cat >"$SB_B/install/.env" <<ENV
JWT_SECRET=user-owned-secret
DATABASE_URL=sqlite:///$SB_B/install/userdata/custom.db
ASSET_DIR=$SB_B/install/userdata/assets
CREDIT_CNY=0.5
ENV
ENV_SUM_B="$(sha256sum "$SB_B/install/.env" | cut -d' ' -f1)"
DB_SUM_B="$(sha256sum "$SB_B/install/userdata/custom.db" | cut -d' ' -f1)"
: >"$SB_B/trace"
RC="$(run_install_sandbox "$SB_B")"
if [[ "$RC" == "0" ]]; then ok "场景B 旧库默认自动迁移退出 0"; else bad "场景B 退出码应为 0（实际 $RC）"; fi

TRACE_B="$SB_B/trace"
before_re "$TRACE_B" '^systemctl stop huabu-worker$' '^systemctl stop huabu$' "场景B 停两者且 worker 在前"
if grep -qE -- "systemctl (start|restart|enable)" "$TRACE_B"; then
  ok "场景B 启动服务（迁移交给启动时的 app）"
else
  bad "场景B 未启动服务"
fi
if grep -qF -- "venv-python -m app.migrate" "$TRACE_B"; then
  bad "场景B 不应显式跑 app.migrate"
else
  ok "场景B 脚本不显式迁移"
fi
if grep -qF "自动迁移" "$SB_B/out.log"; then ok "场景B 打印自动迁移提示"; else bad "场景B 缺少自动迁移提示"; fi
if [[ "$(sha256sum "$SB_B/install/.env" | cut -d' ' -f1)" == "$ENV_SUM_B" ]]; then
  ok "场景B 客户 .env 原样保留（未重写、未覆盖密钥/库路径）"
else
  bad "场景B 客户 .env 被改写"
fi
if [[ "$(sha256sum "$SB_B/install/userdata/custom.db" | cut -d' ' -f1)" == "$DB_SUM_B" ]]; then
  ok "场景B 客户数据库未被脚本改动"
else
  bad "场景B 客户数据库被脚本改动"
fi
rm -rf "$SB_B"

# ---- 场景 C：已有旧库 + --migrate ----
# 应 停两者→备份→dry-run→迁移→启动 API→健康→启动 worker；用客户的 .env/库路径，
# 并且不覆盖 .env、不删/不改原库（迁移本身由显式 CLI 做，脚本只按顺序调用）。
SB_C="$(mktemp -d)"
prepare_sandbox "$SB_C"
mkdir -p "$SB_C/install/userdata"
printf 'USER-DB-SENTINEL\n' >"$SB_C/install/userdata/custom.db"
cat >"$SB_C/install/.env" <<ENV
JWT_SECRET=user-owned-secret
DATABASE_URL="sqlite:///$SB_C/install/userdata/custom.db"
ASSET_DIR=$SB_C/install/userdata/assets
CREDIT_CNY=0.5
ENV
ENV_SUM_C="$(sha256sum "$SB_C/install/.env" | cut -d' ' -f1)"
DB_SUM_C="$(sha256sum "$SB_C/install/userdata/custom.db" | cut -d' ' -f1)"
: >"$SB_C/trace"
RC="$(run_install_sandbox "$SB_C" --migrate)"
if [[ "$RC" == "0" ]]; then ok "场景C --migrate 退出 0"; else bad "场景C --migrate 退出 $RC"; fi

TRACE_C="$SB_C/trace"
if [[ -f "$SB_C/install/userdata/custom.db.bak-stub" ]]; then
  ok "场景C 迁移前在客户库同目录生成备份"
else
  bad "场景C 未生成客户库备份"
fi
before "$TRACE_C" "backup-stub" "venv-python -m app.migrate" "场景C 备份先于迁移"
DRY_LINE="$(grep -nE -- 'venv-python -m app.migrate --database-url .*--dry-run' "$TRACE_C" | head -1 | cut -d: -f1)"
APPLY_LINE="$(grep -nE -- 'venv-python -m app.migrate --database-url [^ ]+$' "$TRACE_C" | head -1 | cut -d: -f1)"
if [[ -n "$DRY_LINE" && -n "$APPLY_LINE" && "$DRY_LINE" -lt "$APPLY_LINE" ]]; then
  ok "场景C dry-run 先于真实迁移（第 $DRY_LINE 行先于第 $APPLY_LINE 行）"
else
  bad "场景C dry-run 与真实迁移顺序不对（dry=$DRY_LINE apply=$APPLY_LINE）"
fi
before "$TRACE_C" "venv-python -m app.migrate --database-url" "systemctl restart huabu" "场景C 迁移先于启动 API"
before "$TRACE_C" "systemctl restart huabu" "systemctl restart huabu-worker" "场景C 先 API 后 worker"
if grep -qF -- "install/userdata/custom.db" "$TRACE_C"; then
  ok "场景C 迁移针对客户自定义库路径"
else
  bad "场景C 未使用客户的 DATABASE_URL"
fi
if [[ "$(sha256sum "$SB_C/install/.env" | cut -d' ' -f1)" == "$ENV_SUM_C" ]]; then
  ok "场景C 客户 .env 原样保留"
else
  bad "场景C 客户 .env 被改写"
fi
if [[ "$(sha256sum "$SB_C/install/userdata/custom.db" | cut -d' ' -f1)" == "$DB_SUM_C" ]]; then
  ok "场景C 原库文件仍在（备份是副本，不是移动/删除）"
else
  bad "场景C 原库文件被改动"
fi
if [[ ! -e "$SB_C/install/data/huabu.db" ]]; then
  ok "场景C 未在默认路径新建库"
else
  bad "场景C 不应在默认路径新建库"
fi
rm -rf "$SB_C"

# ---- 场景 D：uninstall 沙箱执行，移除两个 unit 且保留数据 ----
SB_D="$(mktemp -d)"
prepare_sandbox "$SB_D"
mkdir -p "$SB_D/install/data"
: >"$SB_D/install/data/huabu.db"
printf 'JWT_SECRET=user-owned-secret\n' >"$SB_D/install/.env"
: >"$SB_D/etc/systemd/system/huabu.service"
: >"$SB_D/etc/systemd/system/huabu-worker.service"
: >"$SB_D/trace"
RC_D="$( cd "$SB_D/repo" && PATH="$SB_D/stub:$PATH" TRACE="$SB_D/trace" bash "$SB_D/repo/deploy/uninstall.sh" "$SB_D/install" >"$SB_D/out.log" 2>&1; echo $? )"
if [[ "$RC_D" == "0" ]]; then ok "场景D uninstall 退出 0"; else bad "场景D uninstall 退出 $RC_D"; fi
before_re "$SB_D/trace" '^systemctl stop huabu-worker$' '^systemctl stop huabu$' "场景D 先停 worker"
before_re "$SB_D/trace" '^systemctl disable huabu-worker$' '^systemctl disable huabu$' "场景D 先禁 worker"
if [[ -f "$SB_D/etc/systemd/system/huabu.service" || -f "$SB_D/etc/systemd/system/huabu-worker.service" ]]; then
  bad "场景D 两个 unit 应被删除"
else
  ok "场景D 两个 unit 均已删除"
fi
if [[ -f "$SB_D/install/data/huabu.db" ]]; then ok "场景D 卸载不删数据库"; else bad "场景D 卸载误删数据库"; fi
if grep -qF "JWT_SECRET=user-owned-secret" "$SB_D/install/.env" 2>/dev/null; then
  ok "场景D 卸载保留客户 .env（密钥不被删）"
else
  bad "场景D 卸载误删 .env"
fi
if grep -qF "数据仍保留在" "$SB_D/out.log"; then ok "场景D 提示数据保留"; else bad "场景D 缺少数据保留提示"; fi
rm -rf "$SB_D"

# ---- 场景 E：参数校验（真实脚本，非 root 早退或参数错误，均无副作用） ----
if bash "$INSTALL_SH" --bogus >/dev/null 2>&1; then
  bad "install.sh 未知参数应非零退出"
else
  ok "install.sh 未知参数非零退出"
fi
if bash "$UNINSTALL_SH" --bogus >/dev/null 2>&1; then
  bad "uninstall.sh 未知参数应非零退出"
else
  ok "uninstall.sh 未知参数非零退出"
fi
if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  OUT_NONROOT="$(bash "$INSTALL_SH" 2>&1 || true)"
  if printf '%s' "$OUT_NONROOT" | grep -qF "请用 root 运行"; then
    ok "install.sh 非 root 直接拒绝（无副作用）"
  else
    bad "install.sh 非 root 拒绝提示缺失"
  fi
else
  skip "当前以 root 运行，跳过非 root 拒绝检查"
fi

# ============================================================
printf '\n== 汇总 ==\n通过 %d，失败 %d，跳过 %d\n' "$PASS" "$FAIL" "$SKIP"
if [[ "$FAIL" -gt 0 ]]; then
  exit 1
fi
exit 0
