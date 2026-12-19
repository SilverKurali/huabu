#!/usr/bin/env bash
# 画布、双钱包和管理控制台的离线回归；不需要真实模型或运行中的服务。
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
bash scripts/verify-canvas.sh
pnpm --filter @huabu/admin test
pnpm --filter @huabu/admin typecheck
pnpm --filter @huabu/admin build
