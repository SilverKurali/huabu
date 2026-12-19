#!/usr/bin/env bash
# 离线回归：不需要供应商 Key、模型额度或运行中的服务。
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
huabu_python="${HUABU_PYTHON:-$PWD/apps/server/.venv/bin/python}"
if [[ ! -x "$huabu_python" ]]; then
  echo "找不到后端 Python 环境，请准备 apps/server/.venv 或设置 HUABU_PYTHON。" >&2
  exit 1
fi
pnpm --filter @huabu/shared test
pnpm --filter @huabu/client test
pnpm --filter @huabu/client typecheck
pnpm --filter @huabu/client build
# 不在 apps/server 里跑 pytest：`app/config.py` 的 `Settings(env_file=".env")` 按**当前目录**
# 读 `.env`，在 apps/server 里跑等于把开发机的真实配置读进测试进程。
# 用 `-c` 指到同一份 pyproject（rootdir/pythonpath 仍是 apps/server），cwd 留在仓库根。
"$huabu_python" -m pytest -q -c apps/server/pyproject.toml apps/server/tests
