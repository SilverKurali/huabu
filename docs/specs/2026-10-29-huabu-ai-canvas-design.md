# huabu · 节点式 AI 创作画布 —— 设计文档

> 版本：v0.1（初版设计基线）
> 日期：2026-10-29
> 状态：历史架构设计稿（后续迭代以各功能契约文档为准）
> 关联：[开源参考与许可矩阵](开源参考与许可矩阵.md)

---

## 1. 一句话定位

**一套可私有化部署的白标节点画布，让内容团队在同一张无限画布上，把"提示词 → 图 → 视频 → 成片"串成可复用的生产线，并按积分计量消耗。**

卖给一家公司，由它部署后服务自己的小工作室与个人创作者。

---

## 2. 背景与意图

- 竞品 LibTV 已证明"产物卡片 + 算子工具栏 + agent 面板"的形态成立，且能收费。
- 客户要的不是另一个 LibTV，而是**自己能掌控的一套**：数据在自己服务器、账号自己管、钱自己收、品牌是自己的。
- 因此本产品的价值不在画布本身（画布可被复制），而在**服务端权威 + 积分账本 + 白标交付 + 可持续运维**这四件事上。

---

## 3. 目标 / 非目标 / 反目标

### 目标（V1 内必须成立）
1. 用户能登录、打开画布、拖出节点、连线、生成图片与视频、看到结果。
2. 每次生成按模型倍率扣积分，失败自动退回，账目可对。
3. 客户管理员能开账号、发积分、配倍率、看用量、处理充值工单。
4. 一套 Docker 部署包 + Windows 安装包，在客户服务器上装得起来。

### 非目标（明确不做）
- 不做模型训练、不做算力、不做 GPU 调度
- 不做在线支付（P1 走线下转账 + 后台发放）
- 不做多人实时协作、不做移动端
- 不做内容审核（P2 作为可配置中间件）
- 不做插件市场、不做 MCP 外部控制、不做 3D 导演台

### 交付纪律：界面上每个能点的东西都必须真能用

- **不做占位 UI**。没接通的模型、没实现的算子、没做的上传，一律不出现在界面上。
- 新增节点类型的前置条件：该类型的生成链路已跑通（能生成、能扣积分、失败能退）。
- 需要预告的能力，写在文档和路标里，不写在按钮上。
- 理由：演示时客户点一下没反应，比少一个功能更伤信任；而且占位 UI 会让"完成了多少"变得不可判断。

### 反目标（技术做成了也算失败）
- 客户端能绕过积分或直接调供应商 API
- 客户第一眼觉得"不像那个产品"
- 演示现场崩溃或需要你远程救场
- 部署需要你到场才能装起来
- 积分算错一次（信任不可逆）

---

## 4. 角色与使用者

| 角色 | 是谁 | 关心什么 |
|---|---|---|
| 客户（付款方） | 一家公司，Linux 服务器，采购第三方模型 API | 成本可控、账号可管、品牌是自己的、出问题有人管 |
| 终端创作者 | 小工作室 / 个人创作者，Windows 电脑 | 上手快、生成快、别扣错积分 |
| 你（交付方） | 独立开发者 | 按期交付、可维护、不被无限改稿拖死 |

**核心张力**：付款方要控成本与可管理，创作者要自由试错。落点：生成前预扣、失败即退、倍率可见、余额实时。

---

## 5. 约束

| 类别 | 约束 |
|---|---|
| 工期 | 1 个月（20 个工作日），分 4 个版本交付 |
| 人力 | 1 人独立开发，AI 辅助编码 |
| 算力 | 无自有 GPU，全部走第三方 API（火山方舟 / 通义 / 混元等），Key 存客户服务器 |
| 部署 | 客户 Linux 服务器，Docker Compose；客户端 Windows |
| 网络 | 客户服务器需能访问供应商 API；客户端需能访问客户服务器 |
| 代码托管 | Git 私有/公开仓库 + CI 自动化门禁与脚本部署 |
| 许可 | 只用 MIT / Apache-2.0 依赖；不引入 GPL；不复制 source-available 项目代码 |

---

## 6. 系统架构

```
┌─────────────────────────┐
│  Windows 客户端 (Electron)│
│  React 19 + React Flow 12 │
│  Zustand · SSE · 本地缓存  │
└───────────┬─────────────┘
            │ HTTPS (JWT)
┌───────────▼──────────────────────────────────┐
│  客户 Linux 服务器 (Docker Compose)           │
│  ┌────────────┐  ┌──────────┐  ┌───────────┐ │
│  │ FastAPI    │  │ Worker   │  │ Admin     │ │
│  │ 认证/画布   │  │ 任务轮询  │  │ 后台      │ │
│  │ 积分账本    │  │ 进度推送  │  │ (sqladmin)│ │
│  └─────┬──────┘  └────┬─────┘  └───────────┘ │
│        │              │                       │
│  ┌─────▼──────────────▼─────┐  ┌───────────┐ │
│  │ PostgreSQL（业务数据）      │  │ MinIO     │ │
│  │ Redis（队列/进度）          │  │ 产物存储   │ │
│  └───────────────────────────┘  └───────────┘ │
└───────────┬──────────────────────────────────┘
            │ 供应商 API（Key 仅存服务端）
    ┌───────▼────────┬──────────────┐
    │ 火山方舟        │ 通义万相      │ 混元 …
    └────────────────┴──────────────┘
```

**权威原则**：客户端只做展示与交互，所有状态以服务端为准。客户端永远不持有供应商 Key，不计算最终积分。

---

## 7. 核心领域模型

```python
Project(id, owner_id, name, created_at)
Canvas(id, project_id, name, viewport_json, created_at)
Node(id, canvas_id, type, position, size, params_json, status, asset_id, source_node_ids)
   # type: image | video | audio | text | edit
   # status: idle | queued | running | succeeded | failed
Task(id, node_id, user_id, provider, model_id, params_json, status,
     provider_task_id, credit_cost, error_code, started_at, finished_at)
Asset(id, owner_id, kind, storage_key, width, height, duration, mime, bytes, created_at)
Model(id, provider, name, kind, credit_rate, params_schema, enabled, sort)
Ledger(id, user_id, kind, amount, balance_after, ref_type, ref_id, operator_id, created_at)
   # kind: recharge | consume | refund | adjust
RechargeRequest(id, user_id, amount_cny, credits, screenshot_key, status, operator_id, created_at)
User(id, phone/email, password_hash, role, credits, status, created_at)
   # role: user | admin | operator
```

**积分账本规则（不可妥协）**
1. 生成前在事务内 `冻结` 对应积分，余额不足以冻结则拒绝。
2. 任务成功 → 冻结转扣减；失败/超时 → 冻结释放。
3. 每次余额变更写一条 `Ledger`，带 `balance_after`，支持重算校验。
4. 幂等：同一 `Task` 只结算一次，用 `(task_id, kind)` 唯一索引兜底。

---

## 8. API 契约（客户端与后端共用的最小集合）

```
POST /api/auth/login            {account, password} -> {token, user}
GET  /api/me                    -> {user, credits}
GET  /api/models                -> [{id, provider, name, kind, credit_rate, params_schema}]
GET  /api/projects              -> [...]
POST /api/projects              {name} -> {project}
GET  /api/canvases/{id}         -> {canvas, nodes, edges}
PUT  /api/canvases/{id}         {viewport, nodes, edges} -> ok
POST /api/nodes/{id}/generate   {model_id, params} -> {task_id, credit_cost}
GET  /api/tasks/{id}            -> {status, progress, asset_id, error}
GET  /api/tasks/{id}/events     (SSE: progress | succeeded | failed)
GET  /api/assets/{id}/url       -> {url}   # 预签名，短时有效
POST /api/recharge-requests     {amount_cny, credits, screenshot_key} -> {id, status}
--- admin ---
GET  /api/admin/users           POST /api/admin/users
POST /api/admin/credits         {user_id, amount, reason}
GET  /api/admin/recharge-requests  POST /api/admin/recharge-requests/{id}/approve
GET  /api/admin/models          PUT /api/admin/models/{id}   # 倍率与开关
GET  /api/admin/usage           ?from=&to=  # 用量与积分消耗统计
```

约定：错误统一 `{code, message}`；`code` 用稳定字符串，客户端按 code 做提示，不解析 message。

---

## 9. 技术路线与取舍

| 层 | 选择 | 被否的方案 | 理由 |
|---|---|---|---|
| 客户端壳 | **Electron** | Tauri 2 | 1 个月内学 Rust 是纯负债；Tauri 的收益（包小）此阶段无价值。V2 可换壳，画布代码不改 |
| 画布 | **React Flow 12** | 自研 canvas、tldraw | 生态成熟，省掉 60% 交互；AI-Canvas-tauri 已验证可行性 |
| 前端框架 | **React 19 + TS + Zustand** | Vue | 与 React Flow 同生态，AI 训练数据多 |
| 样式 | **Tailwind + CSS 变量令牌** | CSS-in-JS | 便于做白标换肤（一套变量改主题） |
| 后端 | **FastAPI (Python)** | NestJS | 熟悉 Python；主流模型供应商 SDK 以 Python 最全 |
| 队列 | **Redis + 自建 worker** | Celery | 任务形态简单（submit→poll），Celery 过重 |
| 数据库 | **PostgreSQL** | MySQL / SQLite | 事务与唯一索引满足账本需求；SQLite 并发不够 |
| 存储 | **MinIO** | 本地磁盘 | 视频文件大，需要 S3 语义与预签名 URL |
| 管理端 | **Web（Vite + React 19 + Ant Design 5 + ProComponents）+ PWA**，由后端托管静态文件 | 桌面 APP（Electron 包一层） | 管理端是"服务器的遥控器"，浏览器打开即可，多设备多人用、免更新、客户 IT 只需开一个端口。PWA 提供桌面图标；若客户坚持要独立 APP，V0.4 后可用 Electron 复用同一套代码包壳（半天） |
| 代码组织 | **monorepo**（pnpm workspace） | 多仓库 | 共享类型定义，一人维护成本最低 |

### 9.1 白标与主题架构（**一开始就做成可替换**）

三层令牌，从下往上：

```
L1 基础色板   --nt-cyan-400 / --nt-neutral-*  （原始色值，不直接用于组件）
L2 语义令牌   --canvas-bg / --canvas-node-bg / --brand / --text-* / --border-*
L3 组件局部   Tailwind 原子类 + CSS Modules
```

**主题配置对象**（服务端下发，客户端注入）：

```ts
type ThemeConfig = {
  brand: { name: string; logoUrl: string; faviconUrl: string; loginBgUrl?: string }
  colors: {
    primary: string; primaryHover: string; onPrimary: string
    canvasBg: string; nodeBg: string; nodeBorder: string; nodeBorderSelected: string
    canvasDot: string; edge: string; controlsBg: string; floatBg: string; bodyBg: string
    text: { primary: string; secondary: string; tertiary: string }
    border: { l1: string; l2: string; l3: string }
  }
  radius: { node: number; toolbar: number; button: number }
  typography: { fontFamily: string; baseSize: number }
}
```

**落地方式**
1. `packages/shared/theme.ts` 定义类型 + 默认主题（默认值直接采用 LibTV 的实测色板，见 §9.2）。
2. 服务端 `GET /api/public/theme`（免登录）返回客户的 ThemeConfig；后台可编辑并上传 logo。
3. 客户端启动时拉取，`ThemeProvider` 把每个字段写成 `document.documentElement.style.setProperty('--canvas-bg', ...)`。
4. Tailwind 只引用 CSS 变量（`bg-[var(--canvas-bg)]`），组件里不写死色值。
5. 登录页、后台、客户端共用同一套令牌——**换皮只改一份 JSON**。

**铁律**：任何组件里出现硬编码 `#xxxxxx` 都算 bug。V0.1 就要立这条规矩，否则 V0.4 再抽会返工三天。

### 9.2 默认主题色板（初始暗色主题，最新令牌详见 `design/contract/DESIGN.md`）

| 用途 | 令牌 | 值 |
|---|---|---|
| 品牌主色 | `primary` | `#04caf6` |
| 品牌 hover | `primaryHover` | `#3fdafd` |
| 品牌上的文字 | `onPrimary` | `#000`（品牌青底配黑字，不是白字） |
| 画布底 | `canvasBg` | `#1a1a1a` |
| 节点底 | `nodeBg` | `#191e26`（偏蓝，不是纯灰） |
| 节点描边 / 选中 | `nodeBorder` / `nodeBorderSelected` | `#363636` / `#a8a8a8` |
| 点阵 | `canvasDot` | `#474747` |
| 连线 | `edge` | `#86909c` |
| 浮动控件底 | `controlsBg` | `#262626` |
| 浮层底 | `floatBg` | `#1f1f1f` |
| 页面底 | `bodyBg` | `#121212` |
| 文字三级 | `text.*` | `#ffffff` / `#ffffff99` / `#ffffff4d` |
| 边框三级 | `border.*` | `#ffffff14` / `#ffffff1f` / `#ffffff29` |

**尺寸**：节点默认宽 350（兜底高 220）；工具栏圆角 14 / padding 4 / 按钮 32px 圆角 10 字号 13；顶栏 48；左栏 240；缩放范围 0.1–8，默认 1。

**点阵实现**：不启用 React Flow 自带 `Background`（原站把它 `visibility:hidden`），改为自渲染 —— `gap = clamp(16, round(16/zoom), 80)`，点 `size=1`，色 `--canvas-dot`。

### 9.3 供应商策略（POC 与生产分离）

| 阶段 | 供应商 | 理由 |
|---|---|---|
| POC / V0.1–V0.3 开发 | **OpenAI 兼容聚合网关** | 一个 Key 快速验证多模型，图片侧覆盖主流生图模型，省掉早期逐家对接的时间 |
| 生产交付 | 客户自选（火山方舟 / 通义 / 混元，或继续用中转） | 稳定性与合规由客户决定；Key 存客户服务器 |
| 视频链路 | **必须另接**：聚合网关早期无视频模型 | 候选：火山方舟 Seedance、可灵、即梦 |

**结论**：网关必须做成"多 provider 适配器"结构，聚合中转只是其中一个 provider（`openai-compatible`），不能把单一中转站的接口形态写进业务代码。

### 9.4 管理后台（核心要求：功能多 + 简洁 + 普通人能操作）

**先否掉一个方案**：`sqladmin` 这类自动生成 CRUD 的库不满足要求——它把数据库字段直接摊在界面上，运营人员看到 `credit_rate`、`provider_task_id` 会懵。后台要专门做。

**信息架构（6 个页面，V0.4 全交付）**

| 页面 | 核心内容 | 高频操作 |
|---|---|---|
| 1. 概览 | 今日生成数、消耗积分、活跃用户、失败率、余额告警、待处理工单数 | 一眼看清今天发生了什么 |
| 2. 用户 | 列表（搜索/筛选/排序）、详情（余额、用量、最近任务）、启用/禁用、重置密码、发积分 | 找人、加积分、封号 |
| 3. 充值工单 | 待办列表、转账截图预览、一键通过（自动发放积分）、驳回并填原因 | 审核到账 |
| 4. 模型与倍率 | 模型清单、启用开关、倍率编辑、**实时试算**（"这张图会扣 15 积分"） | 调价、上下架模型 |
| 5. 用量统计 | 按用户/模型/时间维度聚合、消耗排行、导出 CSV | 月底对账 |
| 6. 系统设置 | 白标主题（名称/logo/主色）、供应商 Key 管理、公告 | 换皮、换 Key |

**"普通人能操作"的五条硬规矩**

1. **术语翻译**：界面上不出现 `provider`、`credit_rate`、`task_id`。统一用"模型来源""每张扣多少积分""任务编号"。
2. **每个页面顶部一句话说明**：这个页面是干什么的、最常用的是哪个按钮。
3. **危险操作二次确认 + 说明影响面**："将为 37 位用户各发放 1000 积分，共 37000 积分。确认？"
4. **表单给默认值和即时校验**：倍率输入框旁边直接显示"按当前设置，生成一张 2K 图扣 15 积分"，改完立刻看到结果。
5. **操作有明确反馈**：成功/失败都要说清楚"影响了谁、影响多少"，不能只弹一个"操作成功"。

**批量能力**（运营人员最需要）：批量发积分、批量通过工单、批量启用/禁用用户、表格列可配置。

**技术选型**：Vite + React 19 + **Ant Design 5 + ProComponents**（ProLayout 布局、ProTable 列表、ProForm 表单）。理由：搜索/分页/批量选择/表单校验开箱即用，中文生态完整，与客户端共用 React 技术栈。**不用 sqladmin，也不用 Refine**（Refine 偏开发者工具，定制成"普通人能用"的界面反而更费时）。

**工期影响**：从"自动生成 1 天"变成"专门做 3–4 天"。这 3 天换的是客户运营人员能不能自己上手——**如果后台要你远程教，交付就等于没完成**。

---

## 10. 版本范围与验收

### V0.1（第 1 周末）骨架与视觉
**做**：Electron 壳；React Flow 无限画布（平移/缩放/小地图/框选/多选）；五类节点卡片空壳（image/video/audio/text/edit）；贝塞尔连线 + 端口校验；浮动工具栏骨架；右侧面板骨架；底部工具栏；FastAPI 骨架 + JWT 认证 + User/Credits 表；Docker Compose。
**验收**：客户打开客户端，看到的是"那个产品"——能拖节点、能连线、能缩放，视觉与 LibTV 同一水准。

### V0.2（第 2 周末）第一条真链路
**做**：模型网关（统一 `submit/poll` 抽象 + 一家适配，如火山方舟图生图）；Task 表 + Redis 队列 + worker 轮询；SSE 进度；MinIO 存储 + 预签名 URL；积分冻结/结算/退款账本；模型倍率表。
**验收**：登录 → 拖图片节点 → 输入 prompt → 出图 → 积分实时减少 → 重启客户端后画布与结果还在。

### V0.3（第 3 周末）多链路与算子
**做**：视频生成（首帧生视频，一家）；长任务进度与超时；三个算子（高清、多角度、图生图）；素材引用连线（图片节点 → 视频节点作为首帧）；失败原因透传。
**验收**：图 → 视频全链路跑通；算子点一下在画布上分叉出新节点；视频失败积分自动退回。

### V0.4（第 4 周末）后台与交付
**做**：管理后台 6 页（概览 / 用户 / 充值工单 / 模型与倍率 / 用量统计 / 系统设置），按 §9.4 的五条规矩做，含批量操作与倍率试算；electron-builder 打包 + JS 混淆；Docker Compose 部署包 + 安装文档；客户服务器实装一遍；License 校验与心跳（基础）。
**验收**：客户拿到两个包，在干净服务器上按文档装起来，端到端跑通；后台能查到每一笔积分消耗；**找一个没参与开发的人，不看文档、只靠界面，独立完成"给某个用户加 1000 积分"和"通过一笔充值工单"**。

---

## 11. 风险清单

| 风险 | 影响 | 应对 |
|---|---|---|
| 供应商 API 未开通/无额度 | V0.2 阻塞 | 第 1 周内确认；备选第二家；先用 mock 适配器开发 |
| 客户服务器访问不了供应商 | 上线阻塞 | 第 2 周做网络连通性验证 |
| 视觉返工（客户说"不像"） | V0.1 阻塞 | 扒 LibTV 前端拿到真实色板与尺寸；V0.1 就交付截图确认 |
| 积分算错 | 信任崩塌 | 账本模型 + 唯一索引 + 对账脚本 |
| 工期估算偏乐观 | 全盘 | 每周末交付可演示版本，早暴露 |
| 客户无限改稿 | 拖死 | 合同写明 4 个里程碑的验收标准，改稿走变更单 |

---

## 12. 待定项（交付前需与客户确认）

1. 供应商具体哪一家已开通？有无额度？（阻塞 V0.2）
2. 客户服务器能否访问外网 / 供应商域名？（阻塞 V0.4）
3. 白标要求：是否替换 logo、名称、主题色、域名？
4. 终端用户规模预期（并发数），决定是否需要多 worker 与限流参数。
5. 是否需要内容审核（P2 才做，但要确认客户是否强制要求）。
6. 交付时是否需要提供源码？源码交付方式影响打包与混淆策略。
