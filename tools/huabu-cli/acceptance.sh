#!/usr/bin/env bash
# huabu-cli 功能验收脚本：在仓库根目录执行 `bash tools/huabu-cli/acceptance.sh`
# 需要：服务端可达（HUABU_BASE_URL）+ 已 auth login。全部为只读或可回滚操作，不触发真实生成/扣费。
set -uo pipefail
H="node tools/huabu-cli/huabu.mjs"
fail=0
run() { echo "--- $*"; "$@"; code=$?; echo "[exit $code]"; [ $code -eq 0 ] || fail=1; }
# 反向用例：必须拿到指定退出码才算通过
expect() { want=$1; shift; echo "--- (expect exit $want) $*"; "$@" > /tmp/accept-out.json 2>/tmp/accept-err.txt; code=$?;
  echo "[exit $code] $(head -c 200 /tmp/accept-out.json)"; [ $code -eq $want ] || { echo "期望 $want 实得 $code"; fail=1; }; }

# 0) 环境与身份（3 = 服务不通/未登录）
run $H doctor
run $H auth whoami

# 1) 数据层：页面背后的接口是否正常（1 = 断言失败）
run $H verify page-data models
run $H verify page-data tasks
run $H verify page-data admin-models
run $H verify page-data admin-users
run $H verify page-data admin-dashboard
run $H verify page-data admin-tasks
run $H verify page-data admin-ledger
run $H verify page-data ledger-health
run $H verify page-data free-quota

# 2) 画布链路：建项目 → 加节点 → 断言 → 负向用例 → 清掉
pid=$($H project create "验收 $(date +%s)" | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')
cid=$($H canvas list "$pid" | python3 -c 'import sys,json;print(json.load(sys.stdin)["canvases"][0]["id"])')
run $H node add "$cid" --kind text --title 旁白 --prompt '夜色'
nid=$($H canvas get "$cid" | python3 -c 'import sys,json;print(json.load(sys.stdin)["nodes"][0]["id"])')
run $H verify page-data canvas --canvas "$cid"
expect 2 $H node add "$cid" --kind 不存在的品类            # 品类白名单（纯本地，不发请求）
expect 4 $H canvas save "$cid" --file <(echo '{"version":0,"nodes":[],"edges":[],"groups":[]}')  # 乐观锁

# 3) 生成链路（一条都不花钱）
expect 1 $H run start "$cid" --nodes "$nid" --dry-run --yes   # 节点没 model_id → 只报 problems，不发请求
expect 2 $H run start "$cid" --yes                            # 既没 --nodes 也没 --all → 拒绝隐式全画布扣费
run $H run list --limit 5

# 4) 后台读 + 写门禁
run $H admin models list --kind image
run $H admin free-quota get
expect 2 $H admin free-quota set --daily-grant 50             # danger 无 --yes → 用法错误，不发请求

# 5) 功能完整性底表（可重复跑、稳定 diff）
run $H coverage --stable --md-file /tmp/huabu-coverage.md

echo "== 结果：$([ $fail -eq 0 ] && echo 全绿 || echo 有失败项) =="
exit $fail
