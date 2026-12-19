# R35 · 模板市场（发布 + 浏览 + 复制 + 点赞）契约

> 对标 LibTV `/api/canvas/project/{publish,template/*}` 与 `/api/community/project/template/*`。
> 范围经用户确认：**最小闭环**——发布画布项目为模板 → 市场列表/详情 → 复制到我的工作区 + 复制计数 + 点赞。
> **只放用户发布的画布项目模板**（技能库/案例库保持独立入口）；**不带评论**（评论归 A5 单独卡）。
> 本契约是实现的唯一事实源；实现不得偏离冻结接口。

---

## 0. 语义决策（先读，改动前必看）

1. **快照式，不是引用式**：模板存发布那一刻的**完整快照**（`snapshot_json`），复制时从快照还原，
   **不引用源项目**。源项目后续改动、软删都不影响已发布模板。
2. **一项目一模板**：`source_project_id` 唯一；再次发布同一项目 = **更新**该模板（覆盖快照与元数据）。
3. **素材共享引用**：快照里节点的 `asset_id` 原样保留，复制后仍指向发布者上传的素材，**不复制媒体文件**。
   私有化单租户部署下合理（LibTV 的 `imageList` 同样是 URL 引用）。
4. **执行态不入快照**：`status`（复制后一律 `idle`）、`task_id`、`billing` 都是任务派生态，不进快照。
5. **市场要求登录**：与技能库/案例库一致，目录不做匿名接口。

---

## 1. 数据模型（`apps/server/app/models.py` 新增两表）

```python
class ProjectTemplate(Base):
    __tablename__ = "project_templates"
    __table_args__ = (UniqueConstraint("source_project_id", name="uq_template_source_project"),)

    id: uuid.UUID 主键 default uuid4
    owner_id: uuid.UUID  FK users.id  index          # 发布者
    source_project_id: uuid.UUID  FK projects.id     # 来源项目（唯一：一项目一模板）
    name: str(64)
    description: str(200) default ""
    cover_asset_id: uuid.UUID | None                 # 封面（可空，空则前端占位）
    snapshot_json: Text                               # 完整快照（见 §2）
    canvas_count: int default 0                       # 快照画布数（冗余列，列表不 parse 大快照）
    like_count: int default 0
    copy_count: int default 0
    published_at: datetime  default _utcnow           # 首次发布或最近一次更新时间
    created_at: datetime  default _utcnow
    deleted_at: datetime | None                       # 软删（取消发布）

class TemplateLike(Base):
    __tablename__ = "template_likes"
    __table_args__ = (UniqueConstraint("owner_id", "template_id", name="uq_template_like"),)

    id: uuid.UUID 主键
    owner_id: uuid.UUID  FK users.id  index
    template_id: uuid.UUID  FK project_templates.id  index
    created_at: datetime  default _utcnow
```

迁移：新增表由 `ensure_schema`（空库）与 `python -m app.migrate`（旧库，自动 `tables_to_create`）处理，
**不手写迁移版本**；`schema_init.REQUIRED_TABLES` 在 import 时自动含新表。

---

## 2. 快照结构（`snapshot_json`，`json.dumps(..., ensure_ascii=False)`）

```jsonc
{
  "canvases": [                       // 项目所有未软删画布，按 created_at 升序
    {
      "name": "画布 1",
      "viewport": { "x": 0, "y": 0, "zoom": 1 },
      "nodes": [
        { "id": "image-1", "kind": "image", "title": "...",
          "x": 0.0, "y": 0.0, "params": {}, "asset_id": "uuid|null" }
      ],
      "edges": [ { "id": "e1", "source": "image-1", "target": "video-1" } ],
      "groups": [ { "id": "g1", "name": "分组", "x": 0, "y": 0, "w": 0, "h": 0,
                    "member_ids": ["image-1"] } ]
    }
  ]
}
```

- 节点 `status` **不存**（复制时写 `"idle"`）；`asset_id` 可空字符串存 `null`。
- 节点 id / 边 id / 分组 id **原样保留**（它们只在画布内唯一，新画布 id 不同，不冲突）。

---

## 3. API 契约（`apps/server/app/routers/templates.py`，prefix `/api/templates`）

全部端点 `user: User = Depends(get_current_user)`。错误沿用既有约定：
`HTTPException(status, detail={"code": ..., "message": 中文})`；422 由 main.py 统一消毒。

### 3.1 `POST /api/templates` — 发布 / 更新模板

body（`TemplateIn`）：
```jsonc
{ "project_id": "uuid", "name": "模板名(≤64)", "description": "(≤200, 可空)", "cover_asset_id": "uuid|null" }
```

- 项目不存在 / 已软删 → 404 `not_found`；非 owner 且非 admin → 403 `forbidden`。
- `name.strip()` 空 → 400 `invalid_name`。
- `cover_asset_id` 为 null 时：自动扫描快照里**第一个 `kind=="image"` 且 `asset_id` 非空**的节点作封面。
- 该 `source_project_id` 已有**未软删**模板 → 更新 `name/description/cover_asset_id/snapshot_json/published_at`，返回 200；
  否则新建，返回 201。
- 响应 `TemplateOut`（含 `canvas_count` = 快照画布数）。

### 3.2 `GET /api/templates` — 市场列表

query：`q`（≤60 字，匹配 `name`/`description` 字面子串，大小写不敏感）、`page`（≥1）、`page_size`（1..48）。
排序：`copy_count desc, like_count desc, published_at desc, id asc`（跨页稳定）。
只返回 `deleted_at IS NULL`。响应 `TemplatePage`：`{ items: [TemplateSummary], total, page, page_size }`。

### 3.3 `GET /api/templates/{template_id}` — 模板详情

不存在 / 已软删 → 404。响应 `TemplateDetail`（`TemplateSummary` + `owner_id` + `liked`）。

### 3.4 `POST /api/templates/{template_id}/copy` — 复制到我的工作区

- 不存在 / 已软删 → 404。
- 从 `snapshot_json` 还原：新建 `Project(owner_id=当前用户, name=模板名)` → 逐画布新建 `Canvas`/`CanvasNode`/`CanvasEdge`/`CanvasGroup`；
  节点 `status="idle"`，`asset_id` 原样保留；`viewport_json` 写回。
- `copy_count += 1`。
- 响应 `TemplateCopyOut`：`{ project_id, canvas_id }`（新项目 + 首画布 id）。

### 3.5 `POST /api/templates/{template_id}/like` — 点赞 toggle

- 不存在 / 已软删 → 404。
- 查 `TemplateLike(owner_id=当前用户, template_id)`：存在则删（`like_count-=1`，`liked=false`），
  不存在则加（`like_count+=1`，`liked=true`）；同事务写 `like_count`。
- 响应 `TemplateLikeOut`：`{ liked, like_count }`。

### 3.6 `DELETE /api/templates/{template_id}` — 取消发布（软删）

- 不存在 / 已软删 → 404；非 owner 且非 admin → 403。
- 写 `deleted_at`；点赞行与快照不动。

---

## 4. 客户端契约

### 4.1 `api/client.ts` 新增 DTO + 函数（snake_case 字段）

- DTO：`TemplateSummary` / `TemplateDetail` / `TemplatePage` / `TemplateCopyOut` / `TemplateLikeOut`。
- 函数：`publishTemplate(body)`、`listTemplates(q?, page, pageSize)`、`getTemplate(id)`、
  `copyTemplate(id)`、`likeTemplate(id)`、`unpublishTemplate(id)`。
- 一律走既有 `request<T>(path, init)`（自动 Base URL + Bearer）。

### 4.2 `project/store.ts`

- `view` 联合类型扩为 `'projects' | 'canvas' | 'market'`。
- 新增 `goMarket()`、`backToProjects()`（复用 `beginNavigation()` 作废在飞定位）。
- 复制模板动作：组件内 `await copyTemplate(id)` 得 `{ project_id }` 后走既有 `openProject(project_id)`
  （沿用现有导航/加载/未保存保护），**不在 store 另写导航**。

### 4.3 `App.tsx`

`view === 'market'` 时渲染 `<MarketView onBack={...} />`（保持 `projects`/`canvas` 分支不变）。

### 4.4 新组件（`apps/client/src/project/`）

- `MarketView.tsx` + `MarketView.css`：市场列表页。搜索框 + 卡片网格（封面/标题/作者/点赞/复制数）；
  点卡片开详情弹窗；详情内「复制到我的工作区」「点赞」。
- `PublishDialog.tsx`：发布对话框（标题必填、描述选填），提交 `publishTemplate`，成功提示"已发布/已更新"。
- `ProjectsView.tsx`：左侧 rail 加「模板市场」导航；项目卡片加「发布」按钮（打开 PublishDialog）。

### 4.5 交互细节

- 复制成功：`openProject(新 project_id)` 进入画布；复制中按钮禁用（防双击）。
- 点赞：乐观更新本地 `liked/like_count`，失败回滚并提示。
- 封面空：卡片用占位色块（不引外部图）。

---

## 5. 文件所有权（并行子代理不得越界）

| 文件 | 归属 | 说明 |
|---|---|---|
| `apps/server/app/models.py` | 服务端 | 追加两表 |
| `apps/server/app/schemas.py` | 服务端 | 追加 Template* schema |
| `apps/server/app/routers/templates.py` | 服务端 | 新建 |
| `apps/server/app/main.py` | 服务端 | 加 `templates.router` include + import |
| `apps/server/tests/test_templates.py` | 服务端 | 新建 |
| `apps/client/src/api/client.ts` | 客户端 | 追加 DTO + 函数 |
| `apps/client/src/project/store.ts` | 客户端 | view 扩展 + goMarket/backToProjects |
| `apps/client/src/App.tsx` | 客户端 | market 分支 |
| `apps/client/src/project/MarketView.tsx` + `.css` | 客户端 | 新建 |
| `apps/client/src/project/PublishDialog.tsx` | 客户端 | 新建 |
| `apps/client/src/project/ProjectsView.tsx` | 客户端 | rail 导航 + 发布按钮 |
| `apps/client/src/project/MarketView.test.tsx` | 客户端 | 新建（可选但建议） |

**不得改动**：`store/canvas.ts`、`routers/canvas.py`、`generate.py`、`tx.py`、任何 `.venv`/`node_modules`。

---

## 6. 验收命令（全部 exit 0 才算过）

```bash
# 服务端单测
cd apps/server && .venv/bin/python -m pytest tests/test_templates.py -q

# 客户端组件测试（如写了）
cd apps/client && pnpm vitest run src/project

# 全量门禁（lint 与 build 分开跑，勿并行）
npm run typecheck
npm run lint
npm run test
npm run build
```

---

## 7. 边界 / 风险（诚实标注）

1. **素材共享**：复制后节点引用发布者 Asset；当前无 Asset 级访问控制，单租户私有化下可接受，跨租户需另议。
2. **计数非严格**：`like_count`/`copy_count` 是冗余字段，低并发下够用，不做强一致。
3. **模型能力无关**：纯工程，不碰 `generate`/供应商/真实模型。
4. **不做**：评论、关注、榜单、跨租户模板、模板编辑、模板预览渲染（只展示元数据卡片，不渲染画布缩略）。
