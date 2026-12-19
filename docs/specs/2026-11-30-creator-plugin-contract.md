# 创作者插件（CLI + MCP 合并）契约

> 状态：**实施中**（2026-11-30）。三块并行：服务端凭据、插件产物、客户端接入入口。
> 本文是这三块之间唯一的事实源，任何一方与本文冲突以本文为准，改本文要同步通知另外两方。
> 不是给最终用户看的文档 —— 用户向说明在 `tools/creator-plugin/README.md`。

## 1. 要解决什么问题

用户装完桌面应用、登录之后，应该能把**一串命令**粘到自己的 AI 助手（Claude Desktop /
Cursor / Cherry Studio / Codex…）里，让那个 Agent 直接操作自己的画布：建项目、加节点、
改提示词、发起生成、查任务、取素材。

现在仓库里的 `tools/huabu-cli/` 是**运维与 Agent 验收工具**，不能直接发给用户：
它混着 7 条 admin 能力、暴露 `verify api`（能打任意内部接口）、要 `git clone` + Node、
文档全是退出码与 JSON。

## 2. 形态：一个插件，两个入口

```
huabu-plugin             # CLI 入口，参数风格与现有 huabu-cli 一致
huabu-plugin mcp         # MCP 入口，stdio，工具名沿用 huabu_*
```

- 同一份产物（单文件 `.mjs`，构建产物，minify、无 sourcemap）。
- 源码在仓库里可读（`tools/creator-plugin/src/**`），**不随安装包分发源码**。
- 能力表**复用** `tools/huabu-cli/operations.mjs`，插件层用白名单过滤；不复制第二份表。

### 2.1 能力白名单（只这些）

| 域 | 能力 |
|---|---|
| 身份 | `auth whoami`、`doctor` |
| 项目 | `project create`、`project list` |
| 画布 | `canvas list`、`canvas get`、`canvas create`、`canvas save`（带乐观锁） |
| 节点 | `node add`、`node set-prompt`、`node connect`、`node delete` |
| 生成 | `run start`（**必须支持 `--dry-run`**）、`run status`、`run wait` |
| 素材 | `library list`、`library get`（只读） |

**永不暴露**：任何 `admin_*`、`coverage`、`verify api`、`verify page-data`。
`verify api` 能打任意内部接口，对用户是越权面；`coverage` 要读本地源码，插件里没有源码。

### 2.2 凭据优先级

`--key hb_xxx` → 环境变量 `HUABU_KEY` → `~/.huabu/plugin-key.json`（权限 600）。

**不复用** `~/.config/huabu/token.json`（那是运维 CLI 的 JWT，两套生命周期不同，混用会让
「吊销插件 key」变成「把运维登录态一起废掉」）。

## 3. 凭据生命周期

```
用户在应用里登录 (JWT)
   └─ 应用调 POST /api/me/api-key  {name:"desktop"}
        ├─ created:true  → {ok, created, key:"hb_xxx"(只此一次), prefix, created_at}
        └─ created:false → {ok, created:false, key:null, prefix, created_at, last_used_at}
   └─ 应用把明文写 ~/.huabu/plugin-key.json (600)，界面上只显示前缀掩码
插件请求一律 Authorization: Bearer hb_xxx
```

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| `POST` | `/api/me/api-key` | JWT | 幂等签发；同名已存在则不新建、不返回明文 |
| `POST` | `/api/me/api-key/rotate` | JWT | 删旧建新，明文只返回一次，旧 key 立即失效 |
| `GET` | `/api/me/api-key` | JWT | 本人 key 元信息列表（**无明文、无 hash**） |
| `DELETE` | `/api/me/api-key/{id}` | JWT | 吊销本人 key；他人 key 返回 **404**（不当探针） |

服务端只存 `sha256(key)` 与 4 位前缀；key 明文与 hash 都不进日志、不进响应。

**只接受 JWT 的端点**：这四个端点必须用登录态调用，**key 不能签发 key**（防一把钥匙复制成无限把）。

## 4. 鉴权与边界

- `get_current_user` 同时接受 JWT 与 key；key 分支解析出 `user_id` 后，仍要过
  `status == "active"` 校验，再走**原有**的「只能操作自己的画布」判定。
- **不加新权限面**：插件能做的事，用户在网页版登录后本来就能做；key 只是换一种凭据形式。
- 生成仍然走同一套预扣/结算/退款 —— **扣的是这个账号自己的积分与每日免费额度**。
- 按 key 的进程内限流：读写分档，`run start` 最严。限流实现沿用 `app/auth_guard.py`
  的滑动窗口（单进程、重启清零、多实例各算一份，这一限制已在源码注释里写明，不谎称分布式）。
- 上传四个路径（`app/early_auth.py` 保护的）**本轮不支持 key**，插件里不暴露上传命令。

## 5. 「源码不是明文」能做到什么、不能做到什么

必须说清，别把它当安全边界：

- **能**：用户拿到的是压缩后的单文件，没有注释、没有内部路径、没有 admin 能力名，
  抄不成一套新客户端；`build.mjs` 自检会在产物里 grep `admin` / `coverage`，命中即构建失败。
- **不能**：JS 是本地执行的，能抓包、能反混淆、能看清调了哪些接口。**混淆只是提高门槛**。
- **真正的防线在服务端**：① key 必须由登录态签发（没账号就没有 key）② 每次生成扣本人额度
  （免费额度每日 40，刷不出算力）③ 按 key 限流 ④ 可 rotate / 吊销。
- **不做的**：不在前端藏 secret、不在请求里放"证明自己是官方客户端"的固定令牌
  （那东西一定会被抄走，反而制造虚假安全感）。

若日后要真不给源码：Node SEA 打单可执行（体积 ~80MB/平台、构建链更重）。本轮不做，
`tools/creator-plugin/src/` 顶部注释里留了迁移说明。

## 6. 客户端入口

位置：设置页新增「Agent 接入」分区（或「关于」页 section，实施方按现有页面结构选，
报告中说明理由）。内容：

1. 一句人话说明：「把这个粘贴到你的 AI 助手里，它就能帮你操作画布」。
2. **可复制命令块**，两种形态：
   - CLI 一行最小示例
   - MCP 配置 JSON（`{"mcpServers": {"huabu": {"command": …, "args": […], "env": {"HUABU_KEY": "…"}}}}`）
3. **key 区**：默认掩码 `hb_abcd••••••••`；显示/隐藏、重新生成（rotate）、吊销。
   rotate 与吊销必须二次确认（`FormDialog`），文案写明「旧 key 立即失效」。
4. 无 key 时显示「生成我的 key」按钮；生成后立刻展示明文与命令，之后重进只见掩码。
5. key 明文只在内存持有当次会话，**不写 localStorage**。
6. 接口未上线（404/网络失败）时显示运营口径降级文案，不暴露接口路径。

## 7. 验收清单（集成阶段我来跑，全绿才算完）

```bash
# 1) 服务端：签发 / 幂等 / rotate / 吊销
POST /api/me/api-key            → created:true 且返回 hb_ 开头的明文
POST /api/me/api-key            → created:false 且 key 为 null
GET  /api/me/api-key            → 列表里没有 hash、没有明文
POST /api/me/api-key/rotate     → 旧 key 立刻 401

# 2) 插件：用 key 走通创作者链路（不扣费）
huabu-plugin doctor                                  # 退出码 0，报告 key 有效性与账号
huabu-plugin canvas list                             # 只能看到自己的画布
huabu-plugin canvas get <别人的画布>                  # 必须 404/403，不能读到内容
huabu-plugin run start <canvas> --dry-run            # 退出码 0，且服务端零任务

# 3) 越权与护栏
huabu-plugin admin overview                          # 命令不存在（退出码 2）
grep -c "admin\|coverage" dist/huabu-plugin.mjs      # 必须 0
huabu-plugin run start <canvas>                      # 不带 --yes/--dry-run 必须拒
```

## 8. 未定与风险

- 免费额度策略未定：插件首次 `run start` 是否强制先 `--dry-run`（建议强制，让用户先看清价格）。
- 多设备：同名 key 幂等意味着"第二台机器"拿不到明文 → 需要 `--name` 区分设备，或在 UI 上
  明确「每台设备一把 key」。
- PostgreSQL 未验（本项目默认 SQLite）；并发 rotate 与并发首次调用未压测。
