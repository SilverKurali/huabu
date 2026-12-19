# MCP 与 CLI 使用说明（双套 100% 路由覆盖架构）

> 画布（huabu）提供两套严格隔离、零第三方依赖的 CLI + MCP 系统，合计覆盖服务端 **100% 全部 224 条活跃挂载路由**（不含业主决定 R98 下线未挂载的 4 条 `openapi.py` 路由）：
>
> - **系统 1 — 管理员 / 运维 CLI + MCP**（`tools/huabu-cli/`）：基于管理员 JWT（`auth login`），覆盖 **84 / 84（100%）** 条 `/api/admin/*` 后台路由（外加登录/自检/数据断言/覆盖盘点），支持 `--scope admin` / `HUABU_MCP_SCOPE=admin` 暴露纯管理面。
> - **系统 2 — 用户 / 创作者 CLI + MCP**（`tools/creator-plugin/`，单文件产物 `dist/huabu-plugin.mjs` 并同步至 `apps/server/plugin_dist/huabu-plugin.mjs`）：基于用户 API Key（`hb_xxx`），覆盖 **140 / 140（100%）** 条非后台用户/创作者/公开活跃路由，**物理零泄漏**后台与盘点代码/词元。
>
> 本文所有数字均来自 `node tools/huabu-cli/huabu.mjs coverage --stable` 与实跑单测，命令与退出码均可复跑。

---

## 1. 两套系统对照

| 维度 | 系统 1：管理员 / 运维（`tools/huabu-cli/`） | 系统 2：用户 / 创作者（`tools/creator-plugin/`） |
|---|---|---|
| **目标用户** | 运营管理员、开发者、CI、验收 Agent | 终端创作者与创作者自己的 AI 客户端 |
| **分发形态** | 仓库源码直跑（不发 npm） | 单文件 ESM（`huabu-plugin.mjs`，约 123 KB），唯一来源服务端 `GET /download/huabu-plugin.mjs` |
| **鉴权凭据** | 管理员 JWT（`~/.config/huabu/token.json`，权限 600，或 `HUABU_TOKEN`） | 创作者 API Key `hb_xxx`（`~/.huabu/plugin-key.json`，权限 600，或 `HUABU_KEY`）；公开只读接口支持无 Key |
| **CLI 入口** | `node tools/huabu-cli/huabu.mjs [--scope admin]` | `node /abs/path/huabu-plugin.mjs <域> <动作>` |
| **MCP 入口** | `node tools/huabu-cli/mcp.mjs --scope admin`（或 `HUABU_MCP_SCOPE=admin`） | `node /abs/path/huabu-plugin.mjs mcp` |
| **路由覆盖** | **84 / 84（100%）** 后台活跃路由（全量模式 `scope=all` 覆盖 224 / 224） | **140 / 140（100%）** 用户/创作者/公开活跃路由 |
| **工具数量** | 纯管理面 **90** 个 MCP 工具 / 91 条 CLI（全量 231 MCP / 232 CLI） | **144** 个 MCP 工具 / 144 条 CLI（零后台、零 `verify`/`coverage`） |
| **隔离保证** | 服务端 `require_admin` 强制鉴权；写操作全部 `danger: true` | 构建期物理裁剪 + `grep -i "admin\|coverage"` 零命中校验 |

公共传输层（`tools/huabu-cli/transport.mjs`）零第三方依赖，统一支持 JSON、`multipart/form-data` 文件上传（`--file`）、二进制下载（`--out` 或 base64）、SSE 事件流消费（`collectSse`）与声明式 `makeRouteOp`。

**退出码写死，只有这五个**：`0` 成功、`1` 断言失败（数据不对/业务 400）、`2` 用法错误（含 danger 缺 `--yes`，**零请求**）、`3` 环境不可用（服务不通/未登录/无权限/路由不存在）、`4` 冲突（乐观锁 409）。服务端错误码读响应体**顶层** `code`（`main.py` 的 `http_exception_handler` 会把 `HTTPException(detail=dict)` 摊平）。

---

## 2. 系统 1：管理员 / 运维 CLI + MCP

### 2.1 前置与登录

- Node ≥ 22（零第三方依赖，无需 `pnpm install`）。
- 服务端默认 `http://127.0.0.1:8000`，可用 `--base-url` 或 `HUABU_BASE_URL` 覆盖。

```bash
# 登录并把 JWT 写入 ~/.config/huabu/token.json（600）
HUABU_PASSWORD='...' node tools/huabu-cli/huabu.mjs auth login <admin_account>
node tools/huabu-cli/huabu.mjs doctor
node tools/huabu-cli/huabu.mjs --scope admin --help   # 仅列纯管理员面（91 条）
```

### 2.2 常用管理命令示例

```bash
# 看板 / 概览 / 趋势 / 用量与预算
node tools/huabu-cli/huabu.mjs admin dashboard
node tools/huabu-cli/huabu.mjs admin trends --days 7
node tools/huabu-cli/huabu.mjs admin usage-budget get

# 供应商 / Key / 模型 / 探测
node tools/huabu-cli/huabu.mjs admin providers list
node tools/huabu-cli/huabu.mjs admin providers probe <provider_id> --yes
node tools/huabu-cli/huabu.mjs admin models toggle <model_uid> --flip --yes

# 任务 / 账本 / 健康巡检 / CSV 导出（--out 落盘）
node tools/huabu-cli/huabu.mjs admin ledger health
node tools/huabu-cli/huabu.mjs admin tasks export --out /tmp/tasks.csv
node tools/huabu-cli/huabu.mjs admin ledger export --out /tmp/ledger.csv

# 管理助手（普通 & SSE 流式）
node tools/huabu-cli/huabu.mjs admin agent chat-stream --message "查今日失败任务" --model-id <uid> --yes

# 内容审核与社区治理（admin-content）
node tools/huabu-cli/huabu.mjs admin cases list --status pending
node tools/huabu-cli/huabu.mjs admin cases approve <submission_id> --yes
node tools/huabu-cli/huabu.mjs admin announcements create --title "维护通知" --body "…" --yes

# 双系统 100% 路由覆盖门禁
node tools/huabu-cli/huabu.mjs coverage --stable
```

### 2.3 管理员 MCP 配置（推荐 `--scope admin`）

```json
{
  "mcpServers": {
    "huabu-admin": {
      "command": "node",
      "args": ["/abs/path/to/huabu/tools/huabu-cli/mcp.mjs", "--scope", "admin"],
      "env": {
        "HUABU_BASE_URL": "http://127.0.0.1:8000"
      }
    }
  }
}
```

- `--scope admin`（或 `HUABU_MCP_SCOPE=admin`）下 `serverInfo.name` 为 `huabu-admin`，暴露 **90** 个运维/管理/验证工具（覆盖 **84 / 84** 条后台路由），不混入用户创作与社区工具。
- 省略 `--scope` 默认全量模式（`serverInfo.name = "huabu"`，暴露全部 231 个工具），向下兼容既有编排配置。
- 所有写操作管理接口均标记 `danger: true`，MCP 调用必须显式带 `"yes": true`，否则零请求返回 `danger_requires_confirmation`。

---

## 3. 系统 2：用户 / 创作者 CLI + MCP（`huabu-plugin.mjs`）

### 3.1 获取与配置 Key

唯一可信下载入口：`GET /download/huabu-plugin.mjs`（公开无需登录，带 `X-Plugin-Version` / `X-Plugin-Sha256`）。

```bash
# 在桌面客户端「关于」页生成 hb_xxx 后存到本机（600）
node /abs/path/huabu-plugin.mjs key set hb_xxxxxxxxxxxx
node /abs/path/huabu-plugin.mjs doctor
node /abs/path/huabu-plugin.mjs help upload    # 按域查看命令清单
```

### 3.2 创作者 MCP 配置

```json
{
  "mcpServers": {
    "huabu": {
      "command": "node",
      "args": ["/abs/path/huabu-plugin.mjs", "mcp"],
      "env": {
        "HUABU_BASE_URL": "http://127.0.0.1:8000",
        "HUABU_KEY": "hb_xxxxxxxxxxxx"
      }
    }
  }
}
```

- 暴露 **144** 个 `huabu_*` 工具，覆盖 **140 / 140（100%）** 条用户/创作者/公开活跃路由：
  - 创作链路：项目/画布/节点/快照/协作/回收站/总览、生成与算子（`--dry-run` + `--yes`）、提示词助手、画布 Agent、技能、音视频与图片上传（`--file`）、媒体编辑、素材库管理、ZIP/项目导出（`--out`）。
  - 账户与社区：注册/登录/个人资料/头像/个人 API Key、套餐与充值、案例与投稿、模板、角色卡、音色收藏、广场/课程/活动/公开分享、公告/站内信/论坛/反馈/举报、公开配置/主题与插件下载。
- 完整用法与各 AI 客户端配置见 [`tools/creator-plugin/README.md`](../tools/creator-plugin/README.md)。

---

## 4. 安全红线（两套系统通用）

- **绝不把管理员 JWT 交给最终用户**；创作者只使用自己签发、可随时吊销的 `hb_xxx` Key。
- **危险操作强制确认**：扣费（`scope=charge`）、删除、改密/改绑、Key 轮转/吊销、公开发布以及全部管理员写操作必须显式 `--yes` / `yes: true`，缺省零请求拒绝。
- **凭据隔离**：管理员用 `~/.config/huabu/token.json` / `HUABU_TOKEN`，创作者用 `~/.huabu/plugin-key.json` / `HUABU_KEY`，两者互不读取。
- **不恢复未挂载接口**：`openapi.py` 的 4 条路由（R98 下线）保持未挂载、不接入 CLI/MCP。

---

## 5. 复跑验证命令

```bash
node tools/creator-plugin/build.mjs                              # 构建 + 零禁用词/144工具自检 + 同步 server plugin_dist
node tools/huabu-cli/huabu.mjs coverage --stable                 # 224/224 活跃路由 = Admin 84/84 + User 140/140 (100%)
node --test "tools/huabu-cli/test/*.test.mjs"                    # 运维与分域单测
node --test "tools/creator-plugin/test/*.test.mjs"               # 创作者插件源码与产物单测
cd apps/server && .venv/bin/python -m pytest tests/test_plugin_download.py tests/test_api_keys.py -q
```
