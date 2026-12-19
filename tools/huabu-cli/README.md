# huabu-cli —— 让 Agent 不碰 DOM、不截图就能驱动画布

> 想分清「给运维/Agent 用」与「给普通创作者用」两种形态，先读 [`docs/mcp-and-cli.md`](../../docs/mcp-and-cli.md)。本文是实现细节与验收清单。

给 AI Agent 用的**零依赖**命令行 + MCP 服务端：把「开浏览器、点控件、截图、读图」的验收换成**一条命令一段 JSON**。

- `huabu.mjs` —— CLI（`huabu [--scope all|admin|user] <域> <动作>`），stdout 只出紧凑 JSON，诊断走 stderr。
- `mcp.mjs` —— 同一张能力表的 MCP stdio server（JSON-RPC 2.0，零依赖；支持 `--scope admin` / `HUABU_MCP_SCOPE=admin` 暴露纯管理面 90 个工具）。
- `transport.mjs` —— 零依赖公共传输层（JSON / multipart `--file` / 二进制 `--out` / SSE 事件流 / 声明式 `makeRouteOp`）。
- `operations.mjs` + `domains/{admin-ops,admin-content,user-creation,user-community}.mjs` —— 唯一分域能力表，合计 232 条能力（覆盖 100% 全部 224 条活跃挂载路由：Admin 84/84 + User 140/140）。
- `coverage.mjs` —— 双系统三层覆盖盘点（服务端路由 ↔ Admin/User CLI 能力 ↔ 前端调用点），输出差集与 markdown 表。

零第三方依赖：只用 Node 24 内置的 `fetch`、`node:fs`、`node:path`、`node:test`、`node:crypto`。不装 SDK，不改 `pnpm-workspace` 依赖清单。

---

## 1. 一次验收到底贵多少（实测，不是估算）

同一个验收目标：**后台「模型 / 定价」页的数据是否正确**（53 个模型、6 家供应商、uid 不重复）。

| 方案 | 真实产物 | 体积 |
| --- | --- | --- |
| 截图路线：登录后台 → 打开 `/admin/#/models` → 截 1440×900 PNG | `/tmp/admin-models.png` | PNG **214,584 字节**；喂给模型要 base64 = **286,112 字符** |
| 断言路线：`huabu verify page-data admin-models` | 下面那段 JSON | **936 字节** |

差 **305 倍**（286,112 / 936）。截图那张按 Claude 的图像换算公式 `w*h/750` 估算约 **1,728 视觉 token**；而纯文本 base64 走文本分词器会膨胀到十万级字符，更糟。断言这 936 字节里还带 6 条逐项 `pass` 与分组事实，**能被 diff、能进 CI**，截图不能。

> 上述 PNG 是本次在 `/tmp/cli-test.db` 只读副本起的 8091 服务上，用 headless Chrome 真实登录 `cli-test` 后截的真实后台模型页（页面正文可见「共 53 个模型」），不是示意图。

```json
{"ok":true,"page":"admin-models","what":"后台模型页：/api/admin/models 按供应商分组非空、uid 不重复、字段齐全","source":{"method":"GET","path":"/api/admin/models","status":200},"checks":[{"expr":"status<400","actual":200,"pass":true},{"expr":"models.#>0","actual":53,"pass":true},{"expr":"provider_groups>0","actual":6,"pass":true},{"expr":"models.duplicate_uid==0","actual":0,"pass":true},{"expr":"models.missing_id==0","actual":0,"pass":true},{"expr":"models.missing_kind==0","actual":0,"pass":true},{"expr":"models.bad_credit_rate==0","actual":0,"pass":true}],"facts":{"total":53,"enabled":45,"free":32,"groups":[{"provider":"Agnes Sapiens","models":10},{"provider":"agnes cn","models":9},{"provider":"上海 InternAI","models":13},{"provider":"商汤 SenseNova","models":10},{"provider":"小米 MiMo","models":6},{"provider":"老张中转","models":5}]},"bytes":25019}
```

---

## 2. 快速开始

```bash
# 服务端默认 http://127.0.0.1:8000，可用 --base-url 或 HUABU_BASE_URL 覆盖
node tools/huabu-cli/huabu.mjs doctor
node tools/huabu-cli/huabu.mjs auth login <account> --password '...'   # token 写入 ~/.config/huabu/token.json（600）
node tools/huabu-cli/huabu.mjs auth whoami
node tools/huabu-cli/huabu.mjs --scope admin --help                    # 仅列纯管理/运维面（91 条）
node tools/huabu-cli/huabu.mjs coverage --stable                       # 校验 224/224（Admin 84/84 + User 140/140）
```

建议给 shell 加个别名：`alias huabu='node /abs/path/tools/huabu-cli/huabu.mjs'`。

`doctor` 的真实输出（8091 + 只读副本）：

```json
{"ok":true,"base_url":"http://127.0.0.1:8091","server":{"reachable":true,"status":"ok","version":"0.3.0","build":{"version":"0.3.0","revision":null,"built_at":null,"dirty":null}},"token":{"present":true,"source":"file","valid":true,"account":"cli-test","role":"admin","admin":true},"token_file":"~/.config/huabu/token.json","cli":{"version":"0.1.0","node":"v24.22.1","operations":37}}
```

---

## 3. 退出码（写死，代码里只用这套）

| 码 | 含义 | 典型来源 |
| --- | --- | --- |
| `0` | 成功 | 断言全过、请求 2xx |
| `1` | **断言失败**（数据不对 / 业务 400） | `verify` 有 `pass:false`、`run wait` 拿到 `failed` |
| `2` | **用法错误**（参数缺、非法值、danger 没 `--yes`） | 一个请求都不会发出去 |
| `3` | **环境不可用**（服务不通、未登录、无权限、路由不存在） | `network_error` / `unauthorized` / `route_missing` |
| `4` | **冲突**（乐观锁） | 画布 `version` 落后、服务端 CAS 409 |

服务端错误一律读响应体**顶层** `code`（`main.py` 的 `http_exception_handler` 会把 `HTTPException(detail=dict)` 摊平）。

---

## 4. 命令速查

> 全部命令：`huabu --help`（走 stderr）；单条细节：`huabu <命令> --help`。
> 默认输出**一行紧凑 JSON**，`--pretty` 才缩进。`scope=write|charge` 且 `danger` 的命令必须加 `--yes`。

### auth / meta

| 命令 | 示例 | 输出要点 |
| --- | --- | --- |
| `auth login` | `huabu auth login admin --password '...'` | `{"ok":true,"account":"…","role":"admin","credits":1000,"token_file":"…"}`（**不回显 token**） |
| `auth whoami` | `huabu auth whoami` | `{"ok":true,"id":"…","account":"cli-test","role":"admin","credits":1000,"free_credits":40}` |
| `auth token` | `huabu auth token --raw` | 裸 token（给脚本用），stderr 有凭据警告 |
| `auth logout` | `huabu auth logout` | 删除本地 token 文件 |
| `doctor` | `huabu doctor` | 服务端可达性 + 版本 + token 是否有效 |
| `coverage` | `huabu coverage --stable` | 三层覆盖盘点（见 §8） |

### 项目 / 画布 / 节点

| 命令 | 示例 | 说明 |
| --- | --- | --- |
| `project create` | `huabu project create 验收项目` | 服务端会自动建「画布 1」 |
| `canvas list` | `huabu canvas list` / `huabu canvas list <project_id>` | 列项目/画布 |
| `canvas create` | `huabu canvas create <project_id> 第二块` | |
| `canvas get` | `huabu canvas get <canvas_id>` | 整篇状态（nodes/edges/groups/version） |
| `canvas save` | `huabu canvas get <id> > c.json && … && huabu canvas save <id> --file c.json` | **带乐观锁**：本地 `version` 落后即退出码 4，不写 |
| `canvas rename` / `canvas delete` | `huabu canvas delete <id> --yes` | 删除是 danger（软删） |
| `node add` | `huabu node add <canvas_id> --kind text --title 旁白 --prompt '深夜的巷子' --x 10 --y 20` | 品类白名单本地校验（image/video/audio/text/transcribe/edit/script/director/character） |
| `node set-prompt` | `huabu node set-prompt <canvas_id> <node_id> '雨夜'` | |
| `node connect` | `huabu node connect <canvas_id> <from_id> <to_id>` | 自环/悬空/重复边都在本地挡掉（重复边返回 `changed:false`） |
| `node delete` | `huabu node delete <canvas_id> <node_id>` | 连带删边，回 `removed_edges` |

真实输出（把「先 GET→改→PUT」写回后打出的版本号）：

```json
{"ok":true,"changed":true,"canvas_id":"f154a344-…","version_before":4,"version_after":5}
```

冲突时（**这就是退出码 4 的样子**）：

```json
{"ok":false,"code":"conflict","message":"冲突：本地文档基于 version=5，服务端当前 version=6","canvas_id":"f154a344-…","expected_version":5,"server_version":6}
```

> `node *` 全部是「GET 整篇 → 内存里改 → 再 GET 比对 version → PUT」实现的，**没有给服务端加任何接口**。

### 生成任务

| 命令 | 示例 | 说明 |
| --- | --- | --- |
| `run start` | `huabu run start <canvas_id> --nodes id1,id2 --yes` | scope=charge/danger。不给 `--nodes` 也不给 `--all` 直接报用法错误（禁止隐式全画布扣费） |
| `run start --dry-run` | `huabu run start <id> --all --dry-run --yes` | 只 GET 画布 + 校验，输出 `planned[]`/`problems[]`，**一个 POST 都不发** |
| `run status` | `huabu run status <task_id>` | 读 `/api/tasks/{id}` |
| `run wait` | `huabu run wait <task_id> --timeout 120` | 轮询到终态；`failed` → 退出码 1，超时 `code:"timeout"` |
| `run cancel` | `huabu run cancel <task_id> --yes` | 走真实 `POST /api/tasks/{id}/cancel`，回 `refunded` |
| `run list` | `huabu run list --status failed --limit 20` | 任务历史 |

`run start` 的诚实之处：**先整体校验后发请求**——任一节点缺 `model_id`/`prompt` 就整体不提交，绝不"跑一半扣一半"。

```json
{"ok":false,"dry_run":true,"planned":[],"problems":[{"node_id":"2acb8672-…","error":"missing_model_id","kind":"text"}],"note":"dry-run：没有发出任何生成请求，也没有扣费"}
```

### 后台管理

| 命令 | 示例 | scope |
| --- | --- | --- |
| `admin models list` | `huabu admin models list --kind image --enabled true --full` | read（默认裁剪字段） |
| `admin models toggle` | `huabu admin models toggle seedream-4 --provider ark --flip --yes` | write/**danger** |
| `admin users list` | `huabu admin users list --q demo --page 1 --size 20` | read |
| `admin users adjust-credits` | `huabu admin users adjust-credits demo --amount 100 --reason '活动补发' --yes` | charge/**danger** |
| `admin providers list` | `huabu admin providers list` | read（只给 key_count，**不透 keys 明文**） |
| `admin dashboard` | `huabu admin dashboard --window 7d` | read |
| `admin overview` | `huabu admin overview` | read |
| `admin usage` | `huabu admin usage --window 7d` | read |
| `admin tasks` | `huabu admin tasks --status failed --size 20` | read（`/api/admin/console/tasks`） |
| `admin ledger` | `huabu admin ledger --size 20 --wallet paid` | read |
| `admin ledger health` | `huabu admin ledger health --rule balance_gap` | read |
| `admin free-quota get` | `huabu admin free-quota get` | read |
| `admin free-quota set` | `huabu admin free-quota set --daily-grant 50 --yes` | write/**danger** |

真实输出：

```json
{"ok":true,"uid":"8972ebbc-…","id":"sensenova-u1.5-fast","provider":"abe4b740-…","enabled_before":true,"enabled_after":false}
{"ok":true,"user_id":"6243f117-…","amount":5,"credits_after":1005,"ledger_id":"8f6062e1-…","reason":"验收补发"}
```

---

## 5. `verify` —— 把「截图看对不对」改写成断言

### 5.1 任意接口

```bash
huabu verify http GET /api/models --expect-status 200 --expect-json '#.>0'
huabu verify http GET /api/tasks --expect-json 'items.#>=0' --echo-limit 0
huabu verify http POST /api/admin/users/<id>/credits --body '{"amount":1,"reason":"probe"}' --expect-status 200
```

JSONPath 子集：

| 写法 | 含义 |
| --- | --- |
| `a.b.c` | 逐级取键（数字段取数组下标：`a.0.id`） |
| `#` | 数组长度 / 字符串长度 / 对象键数 |
| `?` | 存在性（`kpis.tasks?`） |
| 比较 | `> >= < <= == !=`，值必须是数字或字符串字面量 |

输出恒为 `{"ok":…,"checks":[{"expr":…,"actual":…,"pass":…}]}`，任一 `pass:false` → 退出码 **1**。

### 5.2 内置页面（把「页面数据对不对」变成一条命令）

| page | 背后的真实接口 | 断言要点 |
| --- | --- | --- |
| `models` | `GET /api/models` | 非空、每条有 id/供应商/品类、按供应商分组非空 |
| `tasks` | `GET /api/tasks?limit=50` | 结构正确、**失败率 < 1**、状态值合法、有 `next_cursor` |
| `admin-models` | `GET /api/admin/models` | 分组非空、uid 不重复、`credit_rate` 合法 |
| `admin-users` | `GET /api/admin/users?page=1&size=20` | 账号不重复、**无 `password_hash` 泄漏**、余额非负 |
| `admin-dashboard` | `GET /api/admin/dashboard/summary?window=1d` | 有 KPI、窗口桶非空 |
| `admin-tasks` | `GET /api/admin/console/tasks` | 结构正确、失败率 < 1 |
| `admin-ledger` | `GET /api/admin/console/ledger` | 行字段齐全、有窗口元信息 |
| `ledger-health` | `GET /api/admin/ledger/health` | 规则表非空、**高危规则无命中** |
| `free-quota` | `GET /api/admin/free-quota/policy` | `grant_hour ∈ [0,23]`、`daily_grant >= 0` |
| `canvas` | `GET /api/canvases/{id}`（需 `--canvas <id>`） | 版本号正常、品类合法、**连线不悬空**、节点 id 不重复 |

```bash
huabu verify page-data admin-models
huabu verify page-data canvas --canvas <canvas_id>
huabu verify page-data models --expect-json 'provider_groups>=3'   # 内置断言之外再加条件
```

---

## 6. MCP 接法（Claude Desktop / Cursor / 任何 MCP 客户端）

```json
{
  "mcpServers": {
    "huabu": {
      "command": "node",
      "args": ["/abs/path/to/huabu/tools/huabu-cli/mcp.mjs"],
      "env": { "HUABU_BASE_URL": "http://127.0.0.1:8000" }
    }
  }
}
```

- 工具名与 CLI 一一对应：`huabu_canvas_get`、`huabu_node_add`、`huabu_verify_page_data`、`huabu_admin_models_list`…
- 协议：自己实现的 JSON-RPC 2.0（行分隔），`initialize` / `notifications/initialized` / `tools/list` / `tools/call` / `ping`。
- 参数是 `JSON Schema draft-07` 子集（`type/properties/required/additionalProperties`）；位置参数保持 snake（`canvas_id`），选项 snake 会自动折成 kebab（`expect_json` → `expect-json`）。
- **危险操作必须传 `yes: true`**，否则返回 `isError` + `code=danger_requires_confirmation`，服务端零请求 —— 上层编排器可以据此拦截扣费/删除/发布。
- 结果里带 `structuredContent` 与 `_meta.exitCode`，和 CLI 的退出码语义一致。
- `coverage` 是 CLI 独有能力（要读本地源码），不暴露成 MCP 工具。

---

## 7. 怎么用它做功能验收（可直接复制的清单）

```bash
#!/usr/bin/env bash
# 仓库里已存好同名脚本：在仓库根目录执行 `bash tools/huabu-cli/acceptance.sh`
# （下面就是它的全文，--base-url 由 HUABU_BASE_URL 或 --base-url 指定）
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
```

要点：`verify` 只证明**数据与逻辑**；交互（拖拽、拖出连线、右键菜单动画）与观感仍然要靠人或浏览器。别把上面全绿当成"页面能用"，它证明的是"页面背后的数据是对的、该有的接口都还在"。

---

## 8. `coverage`：功能完整性底表

```bash
huabu coverage --stable                 # JSON（含 markdown 字段）
huabu coverage --stable --markdown      # 只出 markdown 表
huabu coverage --stable --md-file /tmp/cov.md
huabu coverage --wide                   # 前端也扫 apps/client/src 全量、apps/admin/src 全量
```

三层来源：

1. **服务端**：`apps/server/app/routers/*.py` 的 `APIRouter(prefix=…)` + `@router.<method>("…")`（支持一个文件多 router、折行装饰器），并用 `main.py` 的 `include_router` 标出**未挂载**的 router。
2. **CLI/MCP**：能力表里静态 `http` 条目自动推导；local 条目读声明的 `routes`。
3. **前端**：`apps/client/src/api/**` 与 `apps/admin/src/api.ts` 里的 `/api/...` 字面量（模板插值收成参数段、查询串丢弃、注释跳过）。

输出四组差集（全部排序、`--stable` 去时间戳与绝对路径，所以**同一份代码跑两次 diff 必为空**）：

| 差集 | 含义 |
| --- | --- |
| `uncovered_by_cli` | 有路由但 CLI 没包 |
| `frontend_missing_route` | **前端在调但路由表里没有 → 潜在 404** |
| `orphan_routes` / `orphan_no_consumer` | 有路由但前端不调 / 连 CLI 都没包（死接口候选） |
| `unmounted_routes` | 声明了但 `main.py` 没挂载（服务端根本不响应） |

本次实测（`--stable`，仓库当前状态）：

```
服务端真实路由（42 个 router 文件）        213
CLI/MCP 已包（同路径即算覆盖）              33（15.5%）
前端调用点（扫了 5 个文件）                 165 条路径
有路由但 CLI 没包                           180
前端在调但路由表没有（潜在 404）              0
有路由但前端不调（孤儿）                     17（其中 CLI 也没包：16）
重复声明的路由                                0
声明了但 main.py 没挂载（注释掉的 router）     4（openapi 全部）
```

---

## 9. 诚实边界：这些事它做不到

**做不到（只能靠浏览器 / 人眼，或需要补接口）**

| 做不到 | 原因 | 要补什么才能变成可调用 |
| --- | --- | --- |
| 判断「长得好看不好看」：间距、对齐、配色和谐、品牌青用量 | 断言只能读数据，读不到渲染结果 | 需要视觉回归基线（截图 diff 服务），CLI 侧只能断言"数据对不对" |
| WASM 工作台内部（PhotoCraft / FilmCraft 的图层、滤镜、时间轴状态） | 状态活在 iframe 里的 WASM 内存，服务端没有对应资源 | 工作台导出工程 JSON 的接口（目前只有画布 ↔ 素材同步），否则只能靠 `bridge/` RPC 走浏览器 |
| 拖拽 / 拖出连线 / 双击重命名这类**交互**本身 | 这些是 DOM 事件，没有 HTTP 语义 | 不需要补接口 —— 该用组件测试（vitest + jsdom）而不是 CLI；CLI 只验"改完之后的数据对不对" |
| Electron 壳相关（窗口控制、本地文件授权、协议处理器） | 不在服务端 API 面 | Electron 侧已有 Playwright/spectron 类入口，不走 CLI |
| 生成结果**内容**好不好（图美不美、配音自不自然） | 需要真看产物；`run status` 只给状态与错误码 | 已经有 `GET /api/assets/{id}` 可以拉二进制，但要人/多模态模型去评；CLI 不打这类请求（省 token，也不误触发上游） |
| 第三方 OAuth / 邮件验证码 / 短信验证码的完整登录流 | 依赖外部服务 | `POST /api/auth/send-email-code` + `register` 已存在，可半自动；验证码本身只能人工 |
| 二进制上传/下载的体积断言 | CLI 目前只走 JSON | 需要给 `assets` 加「只回头部」的 HEAD 或在 JSON 里回 `size` 字段 |
| 纯客户端状态（草稿、撤销栈、面板折叠） | 只存在 renderer 内存/localStorage | 无接口可补，属于组件测试范围 |

**能力表当前没包的真实路由（180 条，`huabu coverage` 可复跑）**：管理 Agent 会话与提案、公告/私信/论坛/举报的后台写操作、供应商 key 增删改与探活、模型批量上架与回填参数、人工充值审批、账本导出、邮箱配置、模板/技能/课程/角色卡/社区、回收站、分享、素材库与上传、openapi（未挂载）等。**这不是"能用但没包"，是"确实还没包"**——每一条都在 `coverage` 的 `uncovered_by_cli` 里带 `文件:行号`，补的时候照着加能力表条目即可。

**发现的服务端事实（不许自己加接口，只报告）**

- `POST /api/tasks/{id}/cancel` **存在**（`generate.py`，返回 `{ok,task_id,status,error_code,refunded}`）——客户端 `cancelTask` 有对应实现，CLI 已包。（早期核对时因服务进程启动早于该路由合入，一度误判为缺失，重启 uvicorn 后消失。）
- `POST /api/canvases/{id}/snapshots` + `GET …/snapshots` + `POST …/snapshots/{sid}/restore` 三个路由都真实存在（restore 的装饰器是**折行写法**，粗粒度的 grep 会漏），CLI 未包。
- 当前 `frontend_missing_route = 0`：前端调用的每条路径都能在路由表里找到，没有潜 404。
- `openapi` 路由在 `main.py` 里是注释状态（4 条路由声明但未挂载），按仓库约定不恢复。

---

## 10. 路由盘点方法（自己复跑一遍）

```bash
grep -rhoE '@router\.(get|post|put|patch|delete)\("[^"]+"' apps/server/app/routers/*.py | sort | uniq -c | sort -rn | head
node tools/huabu-cli/huabu.mjs coverage --stable     # 带 prefix、多 router、折行装饰器、未挂载标记
```

注意两个坑：① 上面的 grep **漏折行装饰器**（`@router.post(\n "/path", …)`）；② 路由文件里的 `APIRouter(prefix="/api/admin")` 才是真实前缀，只拼路径会得到假路径。`coverage` 两种都处理了。

---

## 11. 开发与测试

```bash
node --test "tools/huabu-cli/**/*.test.mjs"    # 121 条，全绿
cd tools/huabu-cli && node --test              # 等价写法
```

测试全部用**假 HTTP server**，不依赖真服务端、不碰真库：

| 文件 | 覆盖 |
| --- | --- |
| `test/jsonpath.test.mjs` | 断言表达式解析与求值 |
| `test/parse.test.mjs` | argv 解析、类型转换、必填校验 |
| `test/http.test.mjs` | 请求构造、超时、退出码映射、token 文件权限 |
| `test/canvas.test.mjs` | 乐观锁（改到一半被写→不写）、品类白名单、连线合法性 |
| `test/run.test.mjs` | 先校验后发请求、dry-run 零请求、部分失败退出码 |
| `test/admin.test.mjs` | 危险面清单、id 撞车不猜、free-quota 先读后写 |
| `test/verify.test.mjs` | 状态码/JSON 断言、10 个页面断言、404 不装作正常 |
| `test/coverage.test.mjs` | 三层解析、三组差集、两次跑结果一致、真实仓库自洽 |
| `test/cli.test.mjs` | 子进程真跑 CLI：退出码 0/1/2/3、`--pretty`、danger 门禁、token 600 |
| `test/mcp.test.mjs` | JSON-RPC 全链路、schema、danger 需 `yes:true`、CLI/MCP 同表 |

本地要起真服务端做手工验收时（**不要写真实库**）：

```bash
cd apps/server && .venv/bin/python - <<'PY'
import sqlite3; src=sqlite3.connect('file:data/huabu.db?mode=ro', uri=True); dst=sqlite3.connect('/tmp/cli-test.db'); src.backup(dst)
PY
cd apps/server && DATABASE_URL=sqlite:////tmp/cli-test.db \
  JWT_SECRET="$(.venv/bin/python -c 'import secrets;print(secrets.token_urlsafe(48))')" \
  .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8091
```
