# 案例发布（把画布发布为案例）契约 · 2026-12-02

## 0. 为什么做

案例库现在是**构建产物**（`apps/server/app/data/case_catalog.json`，504 条，由
`scripts/build-case-catalog.mjs` 从外部素材生成），运营方只能靠改 JSON 加内容；
工作流又是另一张旁挂表（`case_workflows.json`）。两件事都要求"先有数据、再改文件、
再重启"，普通创作者无法贡献。

本契约新增一条**用户侧自增长**的通道：创作者把自己画布上跑通过的流程发布为案例，
运营审核通过后进入案例库，并且**天然带工作流**（从画布节点与连线直接抽取，不需要
人工再填一遍）。

## 1. 数据模型

新表 `case_submissions`（一次发布 = 一行，同一画布再次发布覆盖同一行）：

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | Uuid PK | |
| `owner_id` | Uuid FK users | 发布者 |
| `project_id` | Uuid FK projects | 来源项目（软删不影响已发布内容，快照式） |
| `canvas_id` | String(64) | 来源画布 id（画布表主键的 hex 形态） |
| `title` | String(64) | 案例名，2–64 字 |
| `description` | String(200) | 一句话简介，≤200 字 |
| `tags_json` | Text | JSON 数组，1–5 个，取值必须来自现有案例标签表 |
| `cover_asset_id` | Uuid nullable | 封面素材；为空时取画布上第一张图片节点的产物 |
| `workflow_json` | Text | `{note, nodes[{kind,title,prompt}], edges[[from,to]]}`，与案例库现有 `workflow` 同构 |
| `node_count` | Integer | 工作流节点数（列表页排序/展示用） |
| `status` | String(16) | `pending` / `approved` / `rejected` |
| `reject_reason` | String(200) | 驳回理由，默认空串；`approved` 时清空 |
| `created_at` / `updated_at` | DateTime | |
| `reviewed_at` | DateTime nullable | |
| `reviewer_id` | Uuid nullable | 审核人 |

约束：`UniqueConstraint(owner_id, project_id, canvas_id)`。

**迁移**：按 `AGENTS.md` §6.9 同步 `app/migrate.py` 的 `V_NEXT_COLUMNS`、
`tests/test_migrate.py` 的 `EXPECTED_NEW_TABLES`/`EXPECTED_NEW_COLUMNS`、
`tests/test_queue_migrate.py` 的 additions 集合，否则启动迁移会 fail-closed。

## 2. 工作流抽取规则

来源是该画布当前状态（发布那一刻的快照，之后改画布不影响已发布内容）：

1. 只取 `kind` 在白名单内的节点：`text` / `image` / `video` / `audio` /
   `transcribe` / `script` / `director` / `character`（与 `case_catalog.WORKFLOW_KINDS` 同一份，
   复用而不是复制一份常量）。
2. `title` = 节点标题（`canvas_nodes.title`），为空时用品类中文名。
3. `prompt` = 节点参数里的 `prompt`（截断 2000 字）；**占位提示词不许出现在案例里**
   （`store/templates.ts` 的 `PLACEHOLDER_PROMPTS` 同源，服务端按"是否等于模板占位语"判断，
   命中则置空并在 422 里提示去改提示词）。
4. `edges` 只保留两端都在保留集合内的连线，下标重排；去自环、去重边。
5. 上限 20 个节点；超过则 422 `workflow_too_large`（让用户拆画布，不做静默截断）。
6. 少于 2 个节点或 0 条连线 → 422 `workflow_too_small`（"单个节点不算流程"）。

## 3. 接口

### 3.1 用户侧（全部要求登录，`Authorization: Bearer <JWT>`）

```
POST   /api/cases/submissions            发布 / 覆盖（同一画布再次发布即回到 pending）
GET    /api/cases/submissions/mine       我的发布（含状态与驳回理由）
DELETE /api/cases/submissions/{id}       撤回（仅本人；approved 也可撤回，撤回=不再展示）
```

`POST` body：

```json
{ "project_id": "…", "canvas_id": "…", "title": "…", "description": "…",
  "tags": ["短剧"], "cover_asset_id": null }
```

返回 `{id, title, status, workflow:{nodes,edges,note}, node_count, created_at, reject_reason}`。

错误码（`detail={code,message}`，前端按 `code` 分支）：

| 场景 | 状态码 | code |
|---|---|---|
| 项目不属于本人 / 画布不在该项目 | 404 | `not_found` |
| 标题长度不合法 | 422 | `invalid_title` |
| 简介过长 | 422 | `invalid_description` |
| 标签为空 / 超过 5 个 / 含未知标签 | 422 | `invalid_tags` |
| 流程节点太少 / 太大 | 422 | `workflow_too_small` / `workflow_too_large` |
| 命中占位提示词 | 422 | `placeholder_prompt` |
| 封面素材不属于本人 | 422 | `invalid_cover` |

### 3.2 运营侧（`require_admin`）

```
GET  /api/admin/case-submissions?status=pending|approved|rejected&cursor=&size=
POST /api/admin/case-submissions/{id}/approve
POST /api/admin/case-submissions/{id}/reject   body {reason}（必填，≤200 字）
```

审核动作写 `record_manual_audit(action="case.approve" / "case.reject")`，与后台其它
人工动作同一套审计。重复审核已终态的提交 → 409 `already_reviewed`。

### 3.3 案例库合并（只读侧）

`GET /api/cases` 的结果里，**已通过审核的提交**排在构建产物之前，字段映射：

| 案例库字段 | 来源 |
|---|---|
| `id` | `local:<submission_id>` |
| `name` / `description` / `tags` | 提交本身 |
| `author` | 发布者 `account` |
| `cover_url` | 由 `cover_asset_id` 走既有素材 URL 规则生成 |
| `final_output` | 画布上第一个视频产物（没有就空串） |
| `like_count` | 0（案例库点赞是外部目录字段，本轮不接） |
| `published_at` | `reviewed_at` |
| `workflow` | `workflow_json` |

标签计数要按合并后的集合重算（`case_catalog.tags()` 现有逻辑同样处理）。

## 4. 前端

### 4.1 客户端

- 画布顶栏项目菜单里加「把这张画布发布为案例」（`FormDialog` + `useDialogFocus`，
  不用原生 confirm）：标题（预填画布名）/ 简介 / 标签多选（取自 `GET /api/cases` 的
  `tags`，限 5 个）/ 封面（默认"用画布上第一张图"）。
- 提交成功后给出**审核中**的去向说明（不假装已上架）。
- 个人中心「我的内容」加一节「我发布的案例」：状态徽标（审核中/已上架/未通过 + 理由）、
  撤回按钮。

### 4.2 管理后台

新页「案例审核」（`/case-review`）：待审/已通过/已驳回三个 tab，列表显示标题、作者、
节点数、提交时间；详情显示工作流形状（`文本 → 图片 ×3 → 视频`）与每个节点的标题/提示词
摘要；通过（二次确认）/ 驳回（原因必填，≤200 字）。驳回后作者能在个人中心看到理由。

## 5. 验收清单（每一项都要真实退出码或可观察断言）

服务端：

1. `pytest tests/test_case_submissions.py` 覆盖：发布成功 / 覆盖回 pending /
   标题长度 / 标签非法 / 覆盖素材非本人 / 流程太少 / 流程太大 / 占位提示词 / 撤回 /
   他人撤回 404 / 审核通过后出现在 `/api/cases` / 驳回后不出现且作者能看到理由 /
   重复审核 409 / 审计留痕 / 非管理员 403。
2. `pytest tests/test_migrate.py tests/test_queue_migrate.py tests/test_startup.py` 全绿（新表迁移）。
3. `node scripts/lint-workspace.mjs` 0。

客户端：

4. `vitest run src/canvas/publish-case src/pages` 全绿（新组件单测 + 个人中心）。
5. `tsc --noEmit` 0、`node scripts/check-client-styles.mjs` 0。

管理后台：

6. `vitest run src/pages` 全绿（新页单测）。
7. `pnpm --filter @huabu/admin exec tsc --noEmit` 0。

端到端（演练栈，假上游，不花钱）：

8. 用 `trial-user` 把 `画布 1`（3 组文本→图片→视频 链）发布为案例 → 个人中心显示「审核中」；
   用 `trial-admin` 在后台通过 → 案例库出现 `local:` 案例，工作流预览能插入画布。

## 6. 明确不做

- 不做案例点赞/评论（`like_count` 恒 0）。
- 不做自动审核、不做按热度排序（本地案例恒按发布时间倒序排在产物之前）。
- 不把发布做成"一键发布到外部站"，也不回写 `case_catalog.json`（构建产物保持只读）。
