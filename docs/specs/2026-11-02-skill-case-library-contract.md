# 技能库 / 案例库接入契约（主会话冻结，子代理只读）

基线：分支 `codex/canvas-flow-reliability`，工作树干净。本文件是**唯一接口事实源**，
改动只由主会话进行；子代理按本文实现，遇到与本文冲突的实现细节先回报，不自行改契约。

参考素材：本地或开源模板目录通过构建脚本参数/环境变量传入（**只读**，不写入源目录）。

## 0. 文件所有权（写者唯一，禁止并行覆盖）

| 写者 | 文件 |
|---|---|
| 主会话（串行） | `apps/client/src/api/client.ts`、`apps/client/src/canvas/TopBar.tsx`、`apps/client/src/pages/CanvasPage.tsx`、`apps/client/src/pages/CanvasPage.test.tsx`、`apps/client/src/canvas/TopBar.test.tsx`、`apps/client/src/store/canvas.ts`、`package.json`(如需要)、`docs/**`、`PROGRESS.md` |
| 后端子代理（catalog-server） | `apps/server/app/main.py`（只加两行 `include_router` + 两行 import）、`scripts/build-skill-catalog.mjs`、`scripts/build-case-catalog.mjs`、`apps/server/app/data/skill_catalog.json`、`apps/server/app/data/skill_docs.jsonl`、`apps/server/app/data/case_catalog.json`、`apps/server/app/skill_catalog.py`、`apps/server/app/case_catalog.py`、`apps/server/app/routers/skills.py`、`apps/server/app/routers/cases.py`、`apps/server/tests/test_skills_api.py`、`apps/server/tests/test_cases_api.py` |
| 客户端技能子代理（client-skills） | `apps/client/src/canvas/skill-library/**` |
| 客户端案例子代理（client-cases） | `apps/client/src/canvas/case-library/**` |

`apps/server/app/main.py` 由后端子代理独占（只加两个路由的 import 与 `include_router`，不动其它行）；客户端子代理不碰服务端。

## 1. 数据来源（只读）

| 用途 | 来源 | 实测规模 |
|---|---|---|
| 技能元数据 | `<source>/skill-templates.json`（`{source,total,list}`） | 模板元数据列表，`templateUuid` 唯一 |
| 技能正文 | `<source>/details/<templateUuid>.json` 的 `data.skill` | 含主 `SKILL.md` 正文 |
| 技能正文（备用源） | `<source>/skillfiles/*/SKILL.md` | 与 details 内容同源，仅用于交叉核对 |
| 案例 | `<source>/project-templates.json`（`{source,total,list}`） | 案例目录 |

细则：

- 正文优先级：`details/<id>.json → data.skill.skillFiles` 中路径为 `SKILL.md`（或 `*/SKILL.md`）的第一份；
  顶层 `skillFiles` 为空时回退解析 `snapshotData`（JSON 字符串）里的 `skillFiles`。
  仍为空 → `has_doc=false`、正文空串。
- 单条正文上限 20000 字符；超过则截断并置 `doc_truncated=true`（实测仅 3 条超限）。
- **不复制**任何图片/视频字节：`cover_url` / `final_output` 只保留原站 URL 字符串。
- 构建脚本必须**确定性**：同一输入两次运行输出逐字节一致（不写 `generated_at` 之类时间戳；
  需要版本号就写死的 `schema_version`）。

## 2. 目录数据契约（构建产物，随仓库提交）

`apps/server/app/data/skill_catalog.json`：

```json
{
  "schema_version": 1,
  "source": "catalog/skill-templates.json",
  "total": 1581,
  "categories": [{"key": "shot", "label": "分镜与镜头", "total": 123}],
  "list": [
    {
      "id": "001b4a324b684b5382500ce6e75c8ad8",
      "name": "软糯Q弹黏土风",
      "description": "",
      "version": "1.0.1",
      "result_type": 3,
      "node_kind": "video",
      "category": "image",
      "scenario": "…",
      "input_spec": "…",
      "output_spec": "…",
      "eval_result": "机器评审 9/10",
      "cover_url": "https://…",
      "author": "…",
      "like_count": 0,
      "use_pv": 0,
      "has_doc": true,
      "doc_chars": 5383
    }
  ]
}
```

`apps/server/app/data/skill_docs.jsonl`：每行 `{"id": "<templateUuid>", "doc": "<markdown>", "truncated": false}`，
只含 `has_doc=true` 的 789 条，行序按 `id` 升序。

`apps/server/app/data/case_catalog.json`：

```json
{
  "schema_version": 1,
  "source": "catalog/project-templates.json",
  "total": 504,
  "tags": [{"key": "短片剧集", "label": "短片剧集", "total": 119}],
  "list": [
    {
      "id": "b8905a33993f45e5b6fc12c24a44fd0e",
      "name": "原创AI剧集-《死神十三》第三集",
      "description": "关于规则的故事",
      "cover_url": "https://…",
      "final_output": "https://…",
      "author": "Chuwei",
      "like_count": 108,
      "tags": ["仿真人", "全网点赞30万+"],
      "published_at": "2026年10月26日 12:13"
    }
  ]
}
```

**必须丢弃**原站字段：`recommendOtherRes`、`utLogMap`、`ownerId`、`ownerUuid`、`auditBy`、
`avatar`、`snapshotId`、`projectUuid`、`isLike`、`isTop`、`score`（埋点/内部 id，前端不用）。

## 3. 分类规则（确定性，服务端单点实现）

`node_kind` 由 `resultType` 归一：`1→text`、`2→image`、`3→video`、`4→audio`、其它→`text`。

`category` 按下列**顺序**逐个匹配 `name + description + scenario` 拼接串，命中即止：

| 顺序 | key | label | 关键词（任一命中） |
|---|---|---|---|
| 1 | `audio` | 音频与配音 | 音频, 配音, 音乐, 歌曲, 音色, 配乐, 口播, BGM, 播客, 词曲 |
| 2 | `prompt` | 提示词工程 | 提示词, prompt, 反向词, 咒语 |
| 3 | `shot` | 分镜与镜头 | 分镜, 镜头, 运镜, 升镜, 拉片, 分场, 景别 |
| 4 | `script` | 剧本创作 | 剧本, 脚本, 台词, 剧情, 故事, 短剧, 小说, 改编, 场次 |
| 5 | `character` | 角色与人物 | 角色, 人物, 定妆, 造型, 表情, 情绪, 脸 |
| 6 | `commerce` | 电商与广告 | 电商, 商品, 产品, 广告, TVC, 带货, 主图, 橱窗 |
| 7 | `video` | 视频与成片 | 视频, 成片, 短片, 剪辑, 片头, 转场, 合成, 动画, 剧场 |
| 8 | `image` | 图像与风格 | 图片, 图像, 插画, 风格, 画质, 摄影, 渲染, 3D, 写实, 二次元, 海报, 场景 |
| 9 | `other` | 其他 | 以上都不命中 |

9 个分类**全部**要在 `categories` 里出现（`total` 可以是 0），保证前端标签栏稳定。

## 4. HTTP API 契约

两者都要登录（沿用 `app.routers.auth.get_current_user`），未带 token → 401。

### 4.1 `GET /api/skills`

| 参数 | 规则 |
|---|---|
| `q` | 可选，去空白后**字面子串**（`%`/`_` 不当通配），大小写不敏感，匹配 `name`/`description`/`scenario`；超过 60 字符 → 422 |
| `category` | 可选，9 个 key 之一；未知 key → 422 |
| `page` | 默认 1，`>=1`，越界回空 `items` + 真实 `total` |
| `page_size` | 默认 24，范围 1..48，越界 → 422 |

响应与客户端 `SkillCatalogPage` 同构（snake_case）：
`{"items":[SkillSummary...],"total":n,"page":p,"page_size":ps,"categories":[{"key","label","total"}...]}`。
排序：`use_pv` 降序，再 `like_count` 降序，再 `id` 升序（稳定）。

### 4.2 `GET /api/skills/{id}`

200 → `SkillDetail`（`SkillSummary` 全部字段 + `version`、`result_type`、`input_spec`、`output_spec`、
`eval_result`、`doc`、`doc_truncated`）。未知 id → 404，`{"detail": "…"}`。

### 4.3 `GET /api/cases`

参数规则同 4.1（`tag` 用标签 label 精确匹配，未知 label → 422；`q` 匹配 `name`/`description`）。
响应与 `CaseCatalogPage` 同构，另带全量 `tags` 计数。
排序：`like_count` 降序，再 `published_at` 倒序，再 `id` 升序。

## 5. 客户端窗口契约

两个窗口都由 `CanvasPage` 挂载，props 只有 `{ onClose: () => void }`；两个窗口与既有五个窗口**互斥**
（同时只开一个），切画布/切账号时一律关闭（主会话接线，子代理不碰）。

### 5.1 技能库（`canvas/skill-library/SkillLibraryDialog.tsx`）

- 搜索：输入框 + 300ms 防抖；清空即回全量。
- 分类：横向标签（全部 + 9 类），点击切换并回到第 1 页。
- 列表：每页 24，卡片显示名称、`category_label`、`node_kind` 中文名、点赞/使用量、封面（`<img>` 允许加载失败静默）。
- 详情：点卡片打开右侧详情，展示描述、适用场景、输入/输出规格、`doc` 的 Markdown
  **纯文本预格式展示**（不引新依赖、不渲染 HTML），`doc` 为空时明确写"这条技能没有附带正文"。
- 插入画布：按钮文案「插入到画布」；节点类型 = `node_kind`；标题 = 技能名；
  prompt 使用**纯函数** `composeSkillPrompt(skill)` 生成（自行定义并在测试里断言），
  内容至少包含：技能名、`description`、`scenario`、`output_spec`。
  插入只调用一次 store 动作，可被一次撤销移除。
- 错误态：列表失败给可重试按钮，不伪装成空列表；401 时提示"登录状态已失效"。

### 5.2 案例库（`canvas/case-library/CaseLibraryDialog.tsx`）

- 搜索 + 标签筛选 + 分页（24/页），卡片显示封面、名称、作者、点赞数、标签。
- 点卡片展开详情：描述、标签、`published_at`、原始成片链接（`<a target="_blank" rel="noreferrer">`，仅文案链接，不内嵌播放器）。
- 「插入到画布」→ 建一个 `text` 节点，prompt = `composeCasePrompt(item)`（含名称、描述、标签），可撤销。
- 同一批错误态要求。

### 5.3 插入动作（主会话已提供，直接调用）

`useCanvasStore` 上已新增：

```ts
addFilledNode: (
  kind: NodeKind,
  position: XYPosition,
  patch: { title?: string; prompt?: string },
) => string
```

它把「建节点 + 填标题/提示词」包在一次 `edit()` 里 ⇒ **一次撤销整体移除**。
窗口不要再自己拼 `addNode` + `updateNodeData`（那会留两条历史）。
落点自己算（例如对话框外的固定偏移），不要写死到 (0,0) 覆盖已有节点。



## 6. 验收（可执行命令）

| 项 | 命令 | 预期 |
|---|---|---|
| 构建数据 | `node scripts/build-skill-catalog.mjs` | exit 0；`skill_catalog.json` total=1581、`skill_docs.jsonl` 789 行、分类 9 个 |
| 确定性 | 连续跑两次后 `sha256sum` 三个产物 | 两次一致 |
| 构建案例 | `node scripts/build-case-catalog.mjs` | exit 0；total=504 |
| 服务端用例 | `cd apps/server && .venv/bin/python -m pytest tests/test_skills_api.py tests/test_cases_api.py -q` | exit 0 |
| 客户端用例 | `cd apps/client && pnpm vitest run src/canvas/skill-library src/canvas/case-library` | exit 0 |
| 类型/静态 | 根目录 `npm run typecheck`、`npm run lint` | exit 0 |

## 7. 边界（不做的事）

- 不改既有素材中心、分镜表、模板、工作台、Agent 的任何行为。
- 不新增第三方依赖（不引入 markdown 渲染库、不求 icons 包）。
- 不下载、不转存任何竞品图片/视频；只保留 URL 字符串。
- 构建脚本对输入源目录严格只读。
- 不在源码里 `console.log`（lint R6 会拦）。
