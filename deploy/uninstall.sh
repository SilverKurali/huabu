#!/usr/bin/env bash
# 卸载：停止并移除 API 与 worker 两个 systemd 服务，保留数据目录与 .env
#
# 用法：
#   sudo ./deploy/uninstall.sh                # 默认 /opt/huabu
#   sudo ./deploy/uninstall.sh /srv/huabu     # 自定义目录（旧式位置参数）
#   sudo ./deploy/uninstall.sh --dir /srv/huabu
#
# 注意：只删 systemd unit 与运行状态，不删除 $INSTALL_DIR/data（客户画布、素材、积分流水）
# 和 $INSTALL_DIR/.env（供应商 Key / JWT 密钥）。确认不再需要时由客户手动删除目录。

set -euo pipefail

INSTALL_DIR="/opt/huabu"
SERVICE="huabu"
WORKER_SERVICE="huabu-worker"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="${2:?--dir 需要一个路径}"; shift 2 ;;
    -*) echo "未知参数: $1"; exit 1 ;;
    *) INSTALL_DIR="$1"; shift ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "请用 root 运行"
  exit 1
fi

# 先停 worker 再停 API：避免 worker 在 API 已停后继续领取任务。
systemctl stop "$WORKER_SERVICE" 2>/dev/null || true
systemctl stop "$SERVICE" 2>/dev/null || true
systemctl disable "$WORKER_SERVICE" 2>/dev/null || true
systemctl disable "$SERVICE" 2>/dev/null || true

rm -f "/etc/systemd/system/$SERVICE.service" \
      "/etc/systemd/system/$WORKER_SERVICE.service"
systemctl daemon-reload
# 清掉可能残留的 failed 状态（旧版本只注册过 huabu，也可能有 failed unit）
systemctl reset-failed "$SERVICE" "$WORKER_SERVICE" 2>/dev/null || true

echo "服务已移除：$SERVICE.service、$WORKER_SERVICE.service"
if [[ -d "$INSTALL_DIR/data" ]]; then
  echo "数据仍保留在 $INSTALL_DIR/data（含 huabu.db 与 assets），确认无误后可手动删除该目录。"
else
  echo "未发现数据目录 $INSTALL_DIR/data（可能安装到了其他目录）。"
fi
