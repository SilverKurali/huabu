# R33 项目总览（多集进度看板）契约（主会话冻结，子代理只读）

基线：`ac84e51`（分支 `codex/canvas-flow-reliability`）。本文件是**唯一接口事实源**。

## 0. 为什么做这个

数据模型只有两层（`apps/server/app/models.py:39-65`）：

```
Project ──< Canvas        # 画布 = 一集（隐含约定，没有字段表达）
```

于是"这部剧有几集、第 3 集做到哪了"这个问题**目前没有答案**：项目卡片上只有名字，
要逐张点进画布才知道每一集做到哪。短剧是按"集"交付的，这是产品结构上的缺口。

本轮加一个**只读**总览：一个项目下每张画布的节点数、有产物节点数、分组数、版本号。

## 1. 文件所有权

| 写者 | 文件 |
|---|---|
| 主会话 | 本契约、`docs/**`、`PROGRESS.md`、`apps/server/app/main.py`、`apps/client/src/api/client.ts`、`ProjectsView.tsx` 接线、最终门禁 |
| 子代理 `overview-server` | `apps/server/app/routers/overview.py`、`apps/server/tests/test_project_overview.py` |
| 子代理 `overview-client` | `apps/client/src/project/ProjectOverview.tsx`、`.css`、`.test.tsx` |

## 2. 服务端契约

```
GET /api/projects/{project_id}/overview
```

响应（snake_case，与客户端 DTO 一致）：

```json
{
  "project_id": "uuid",
  "name": "我的短剧",
  "canvases": [
    {
      "id": "uuid",
      "name": "第 1 集",
      "created_at": "2026-11-02T10:00:00Z",
      "version": 12,
      "nodes": 24,
      "images": 12,
      "videos": 12,
      "audios": 0,
      "done": 12,
      "groups": 6
    }
  ],
  "totals": { "canvases": 3, "nodes": 60, "done": 30 }
}
```

### 规则（逐条要测）

1. **归属**：项目必须属于当前用户（管理员可跨），否则 404 —— 与既有 `_owned_project`
   同一套语义（**不要返回 403**，避免暴露"这个 id 存在但不属于你"）。
2. **软删**：`Canvas.deleted_at IS NULL` 的画布才出现；被删的画布不计入 `totals`。
3. **计数口径**（全部按 `canvas_id` 聚合，**不要逐画布拉整图**——那是 N 次全量 JSON）：
   - `nodes` = 该画布节点总数
   - `images` / `videos` / `audios` = 对应 `kind` 的节点数
   - `done` = `asset_id IS NOT NULL` 的节点数
   - `groups` = 该画布分组数
4. 排序：`canvases` 按 `created_at` 升序（与 `list_canvases` 一致），保证同一份数据两次
   返回顺序相同。
5. 空项目（0 张画布）→ `canvases: []`、`totals` 全 0，不报错。
6. 查询次数：**固定几条聚合 SQL**，与画布数量无关（3~4 条：画布、节点按 kind 分组、
   产物体、分组）。不允许 N+1。
7. 只读：不改任何表、不写审计。

## 3. 客户端契约

### 3.1 `apps/client/src/project/ProjectOverview.tsx`

```tsx
export interface ProjectOverviewProps {
  projectId: string
  /** 关闭窗口；父层据此卸载 */
  onClose: () => void
  /** 打开某一集（画布） */
  onOpenCanvas: (canvasId: string) => void
}
```

- 打开时拉 `/overview`，`loading / ready / error` 三态分离：失败给「重试」，**不能**伪装成空列表。
- 每个画布一行：集名、`节点 24 · 产物 12 · 分组 6`、版本号、创建时间；
  右侧「打开」按钮调 `onOpenCanvas(id)`。
- 顶部概览：`共 N 集 · M 个节点 · K 个产物`。
- 「完成度」的措辞要**诚实**：这里只有"有产物节点占比"，不是"这一集做完了"——
  文案写成 `产物 12/24`，不要写成百分比进度或"完成"。
- 空项目：`这个项目还没有画布，先新建一集` + 关闭按钮。
- Esc / 遮罩点击关闭；卸载后不 setState。

### 3.2 `ProjectsView` 接线（主会话）

项目卡片上加「总览」按钮 → 打开 `ProjectOverview`（同一时刻只开一个）。
不改既有的新建/打开/删除行为。

## 4. 验收

| 项 | 命令 | 预期 |
|---|---|---|
| 服务端 | `cd apps/server && .venv/bin/python -m pytest tests/test_project_overview.py -q` | exit 0；§2 七条逐条 |
| 客户端 | `cd apps/client && pnpm vitest run src/project/ProjectOverview.test.tsx` | exit 0 |
| 静态 | 根 `npm run typecheck`、`npm run lint`、`npm run build` | exit 0 |

服务端用例必须**真的构造节点/分组行**再断言计数（不能只断言字段存在）。

## 5. 边界

- 不引入 `episode` 字段或迁移：**画布名就是集名**，本轮不改进数据模型。
- 不算"镜头数"（那要读每张图的节点关系并复用 `deriveRows`，等于把整图拉进内存）；
  `groups` 只是分组数，界面上不叫"镜头"。
- 不做跨项目的全局看板、不做排序/筛选、不做导出。
- 不新增依赖。
