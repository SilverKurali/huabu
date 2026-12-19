# huabu-plugin —— 画布创作者插件

**一句话**：一个文件（`dist/huabu-plugin.mjs`，约 123 KB），装一次，就能让命令行或 AI 客户端（Claude / Cursor / Cherry Studio / Codex）**全量操作你在画布里的创作与社区能力**（144 条能力，覆盖 **140 / 140 = 100%** 全部用户/创作者/公开活跃路由）：画布/节点/快照/生成/算子/提示词/Agent/上传/媒体编辑/素材库/导出，以及账号/充值/案例/模板/角色卡/课程/活动/分享/社区。

它不打开浏览器、不截图，一次调用返回一段 JSON。生成走的是你自己的账号额度（和你在桌面客户端里点「运行」扣的是同一份积分/免费额度）。

---

## 1. 先拿到 Key（只做一次）

1. 打开桌面客户端 → 「关于」页 → 「生成 API Key」；
2. 明文**只显示这一次**（形如 `hb_xxxxxxxxxxxx`），复制走，关掉页面就再也看不到明文；
3. 把 Key 存到本机：

```bash
# 推荐：写进 ~/.huabu/plugin-key.json（目录 700、文件 600）
node /path/to/huabu-plugin.mjs key set hb_xxxxxxxxxxxx

# 看看存好了没（Key 会打码，只露两头）
node /path/to/huabu-plugin.mjs key show
```

不想落盘也可以，用环境变量：`export HUABU_KEY=hb_xxxxxxxxxxxx`。

**Key 的优先级**（从高到低，代码里只有这一处实现）：

| 顺序 | 来源 | 适用场景 |
|---|---|---|
| 1 | `--key hb_xxx` | 临时用一把别的 Key，只影响这一次 |
| 2 | 环境变量 `HUABU_KEY` | CI / 容器 / 不想写文件 |
| 3 | `~/.huabu/plugin-key.json`（600） | 日常使用，装一次就够 |

> 本插件**不读** `~/.config/huabu/token.json`，也不认 `HUABU_TOKEN`：那是运维/验收工具的账号密码登录 token，跟创作者 Key 是两条线，互不影响。

### 关于安全（请读这一遍）

- **Key 只存你本机**：`~/.huabu/plugin-key.json`，权限 600，只有你自己的账号能读；
- **服务端只存摘要**：服务器上留的是不可逆的哈希 + 前缀，漏库也拿不回明文；所以**明文只有你本机这一份**，丢了只能吊销重发；
- 插件里所有请求都是 `Authorization: Bearer hb_xxx`，走的是**你本人**的用户接口，扣的是**你自己**的积分/免费额度；
- 换机器 / 怀疑泄露：在「关于」页**吊销**旧 Key（或调 `DELETE` 接口），再生成新的 —— `key clear` 只删本地副本，不动服务端。

---

## 2. 两种用法，同一个文件

```bash
node /path/to/huabu-plugin.mjs --help        # 看全部 144 条能力（按域分组）
node /path/to/huabu-plugin.mjs help upload   # 只看某个域的命令（如 upload / library / forum）
node /path/to/huabu-plugin.mjs mcp           # 作为 MCP stdio server 启动（给 AI 客户端用）
```

### 2.1 命令行（CLI）

```bash
# 服务通不通 / Key 有没有效 / 我是谁 / 还剩多少额度
node huabu-plugin.mjs doctor
node huabu-plugin.mjs auth whoami

# 找到我的画布：先列项目，再列某个项目下的画布
node huabu-plugin.mjs canvas list
node huabu-plugin.mjs canvas list <project_id>
node huabu-plugin.mjs canvas get <canvas_id>

# 新建项目 / 画布
node huabu-plugin.mjs project create --name "猫咪短剧"
node huabu-plugin.mjs canvas create <project_id> --name "第一集"

# 摆节点 → 写提示词 → 连线
node huabu-plugin.mjs node add <canvas_id> --kind image --x 100 --y 200
node huabu-plugin.mjs node set-prompt <canvas_id> <node_id> --prompt "屋顶上的一只橘猫，黄昏"
node huabu-plugin.mjs node connect <canvas_id> --from <上游节点id> --to <下游节点id>
node huabu-plugin.mjs node delete <canvas_id> <node_id>

# 发起生成：先 dry-run 看请求体（不花钱、不发请求），确认后加 --yes 真跑
node huabu-plugin.mjs run start <canvas_id> --nodes <node_id> --dry-run
node huabu-plugin.mjs run start <canvas_id> --nodes <node_id> --yes

# 查进度 / 阻塞等结果（run start 会回 task_id）
node huabu-plugin.mjs run status <task_id>
node huabu-plugin.mjs run wait <task_id> --timeout 180      # 单位是秒，默认 120

# 素材库列表 / 上传本地图片 / 导出 ZIP 到本地文件
node huabu-plugin.mjs library list --kind image --limit 20
node huabu-plugin.mjs upload image ./hero.png
node huabu-plugin.mjs export zip --items '[{"asset_id":"<id>"}]' --out ./assets.zip

# 公开接口无需 Key 也可直接查
node huabu-plugin.mjs app config
node huabu-plugin.mjs course list
```

输出约定：**紧凑 JSON 到 stdout**（`--pretty` 才缩进），帮助/警告走 stderr。
退出码：`0` 成功 / `1` 断言失败 / `2` 用法错误 / `3` 环境不可用（服务不通、Key 无效）/ `4` 冲突。

全局选项：`--key KEY` `--base-url URL` `--timeout MS` `--pretty` `--yes` `--help`。
自建服务器时用 `--base-url https://你的域名` 或 `export HUABU_BASE_URL=…`（默认 `http://127.0.0.1:8000`）。

### 2.2 MCP（给 AI 客户端用）

服务名 `huabu-plugin`，工具名全部沿用 `huabu_*` 前缀（`huabu_canvas_get`、`huabu_run_start`、`huabu_upload_image`…），共 **144 个**，覆盖全部 140 条用户/创作者/公开活跃路由，零后台/验收代码。
下面所有配置里的 `/绝对/路径/huabu-plugin.mjs` 都要换成你机器上的真实路径 —— **必须是绝对路径**，客户端的工作目录不一定是你的家目录。

> 桌面客户端安装包里也带了一份（`resources/creator-plugin/huabu-plugin.mjs`），可以直接指过去。

#### Claude Desktop

`~/Library/Application Support/Claude/claude_desktop_config.json`（macOS）或 `%APPDATA%\Claude\claude_desktop_config.json`（Windows）：

```json
{
  "mcpServers": {
    "huabu": {
      "command": "node",
      "args": ["/绝对/路径/huabu-plugin.mjs", "mcp"],
      "env": { "HUABU_KEY": "hb_xxxxxxxxxxxx" }
    }
  }
}
```

#### Claude Code（CLI）

```bash
claude mcp add huabu -- node /绝对/路径/huabu-plugin.mjs mcp
```

或者等价的 JSON（`~/.claude.json` 的 `mcpServers` 段）：

```json
{
  "mcpServers": {
    "huabu": {
      "command": "node",
      "args": ["/绝对/路径/huabu-plugin.mjs", "mcp"],
      "env": { "HUABU_KEY": "hb_xxxxxxxxxxxx" }
    }
  }
}
```

#### Cursor

`~/.cursor/mcp.json`（全局）或项目里的 `.cursor/mcp.json`：

```json
{
  "mcpServers": {
    "huabu": {
      "command": "node",
      "args": ["/绝对/路径/huabu-plugin.mjs", "mcp"],
      "env": { "HUABU_KEY": "hb_xxxxxxxxxxxx" }
    }
  }
}
```

#### Cherry Studio

设置 → MCP 服务器 → 添加：

- 名称：`huabu`
- 类型：`标准输入/输出（stdio）`
- 命令：`node`
- 参数：`/绝对/路径/huabu-plugin.mjs` `mcp`
- 环境变量：`HUABU_KEY` = `hb_xxxxxxxxxxxx`

（也可以把 `env` 那行去掉，改用 `node … key set hb_xxx` 存到本机文件，让插件自己去读。）

#### Codex

`~/.codex/config.toml`：

```toml
[mcp_servers.huabu]
command = "node"
args = ["/绝对/路径/huabu-plugin.mjs", "mcp"]

[mcp_servers.huabu.env]
HUABU_KEY = "hb_xxxxxxxxxxxx"
```

Windows 路径写成 `"C:\\\\Users\\\\you\\\\huabu-plugin.mjs"`（JSON/TOML 里反斜杠要转义，或者干脆用正斜杠）。

添加完重启客户端，在工具列表里应该能看到 `huabu_doctor`、`huabu_canvas_list` 等 144 个用户/创作者工具（不含任何后台工具）。
第一句可以这么问：**「用 huabu 工具 doctor 一下，再说说我有哪些画布」**。

---

## 3. 能做什么 / 不能做什么

### ✅ 能做（144 条能力，覆盖 140 / 140 = 100% 用户/创作者/公开路由）

| 分组 | 代表命令（`huabu-plugin help <域>` 查明细） | 说明 |
|---|---|---|
| 自检与认证 | `doctor` / `auth whoami` / `auth login` / `auth register` / `auth captcha` | 服务自检、查询余额、注册与账号登录（`auth login` 不覆盖本机 Key 文件） |
| 项目与画布 | `project *` / `canvas *` / `node *` / `snapshot *` / `recycle *` | 完整项目/画布 CRUD、乐观锁写回、快照恢复、协作者、分享与回收站 |
| 生成与智能工具 | `run *` / `operator *` / `prompt *` / `agent *` / `skill *` | 发起/轮询/取消生成、算子、5 类提示词助手、画布 Agent、技能查询 |
| 上传、编辑与导出 | `upload *` / `media *` / `library *` / `export *` | `--file` 上传图/音/视/文档、音频分离与图/视编辑、素材管理、`--out` 导出 ZIP |
| 账号与计费 | `account *` / `api-key *` / `billing *` / `recharge *` | 头像/邮箱/手机/改密、个人 API Key 轮转/吊销、充值套餐与凭证上传 |
| 市场、内容与社区 | `case *` / `case-submission *` / `template *` / `character *` / `voice *` / `explore *` / `course *` / `event *` / `share *` / `announcement *` / `message *` / `forum *` / `feedback *` / `report *` / `app config` / `theme get` / `plugin download` | 案例/模板/角色卡/音色/广场/课程/活动/分享/公告/站内信/论坛/反馈/举报与公开配置 |

### ❌ 不能做（构建期物理裁掉，产物中零残留）

- **没有任何后台管理能力**：供应商、模型上下架、用户与积分调整、账本、看板、免费额度策略、运营审核 —— 全部由独立管理员系统（`tools/huabu-cli`）承载；
- **没有 `coverage` / `verify`**：那是研发与验收工具，不进入创作者插件；
- **不包含未挂载的 `openapi` 路由**（R98 下线）。

### 扣费与危险操作护栏

- 所有会扣积分（`scope=charge`，如 `run start`、`operator run`、`prompt *`、`agent *`、`media *`、`character redeem`）以及删除/改密/轮转 Key/公开发布等破坏性写操作，均标 `danger: true`；
- 不带 `--yes`（MCP 里不带 `"yes": true`）→ **直接拒绝执行**，一个请求都不发；
- 支持 `--dry-run`（MCP：`"dry_run": true`）的扣费工具可先预览请求体，**不扣费、不发真实调用**。

建议流程永远是：**先 `--dry-run` 看一眼 → 确认无误 → 再去掉 `--dry-run` 加 `--yes`**。

---

## 4. 装 / 升级 / 排障

```bash
# 只要一个文件，拷过去就能用（要求 Node >= 20；产物无第三方依赖）
cp dist/huabu-plugin.mjs ~/.local/bin/huabu-plugin && chmod +x ~/.local/bin/huabu-plugin
huabu-plugin doctor
```

- **升级**：换掉这个 `.mjs`（桌面客户端装新版时会一起更新它带的副本），Key 不用重新填；
- **任何命令报 `missing_key`（退出码 3）**：还没有 Key，插件不会把请求裸着发出去 —— 按上面「1. 先拿到 Key」三种方式任选其一；
- **`doctor` 报 3（环境不可用）**：先看 `--base-url` 对不对、服务有没有起来，再看 Key 是不是被吊销了；
- **`key show` 说 `loose_permissions: true`**：文件权限被放开了（比如从别处拷过来），重跑一次 `key set` 就会回到 600；
- **Windows**：路径用正斜杠或转义反斜杠；`~` 指 `%USERPROFILE%`。

### 分发方式：只有服务端一份（2026-11-30 改）

插件**不再随桌面安装包发**（原先 `apps/client/package.json` 的 `extraResources` 已移除）。
用户从服务端下载：

```
GET /download/huabu-plugin.mjs      # 公开，不需要登录；带 X-Plugin-Version / X-Plugin-Sha256
```

理由：远端部署的网页版用户机器上没有仓库，只能下载；而桌面端如果再塞一份进安装包，
同一台机器就会出现"打包的一份 + 下载的一份"，版本一漂就是"我明明更新了但 Agent 还在用旧的"。

改了 `src/**` 之后要两步，缺第二步线上下的还是旧文件：

```bash
node tools/creator-plugin/build.mjs        # 打包 + 六项自检
node scripts/sync-plugin-dist.mjs          # 同步到 apps/server/plugin_dist/ 并写 VERSION.json
```

公开可下载不等于放弃防线：插件里没有任何秘密，凭据是用户自己的 `hb_…` key，
真正的防线是「key 必须登录签发 + 每次生成扣自己额度 + 按 key 限流 + 可吊销」。

### 发行形态（给维护者看）

`dist/huabu-plugin.mjs` 是 **esbuild 打包的 minify 单文件**（无 sourcemap、无 legal comments、一行 banner），
源码不随发行物明文分发：

```bash
node tools/creator-plugin/build.mjs     # 打包 + 自检（--help 能跑 / mcp 往返 / grep 不到 admin|coverage）
node --test "tools/creator-plugin/**/*.test.mjs"
```

需要更强保护时，**发行前可换 Node SEA 单可执行**（`node --experimental-sea-config`，把同一个产物塞进 node 二进制），
代价是每个平台/架构各出一个包、体积变成几十 MB。当前选择「minify 单文件」是为了跨平台一个文件搞定。
