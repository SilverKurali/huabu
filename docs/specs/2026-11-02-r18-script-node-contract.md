# R18 剧本节点契约（主会话冻结，子代理只读）

基线：`aab2a11`（分支 `codex/canvas-flow-reliability`）。本文件是**唯一接口事实源**，改动只由主会话进行。

## 0. 为什么是"节点即数据"，不新造结构化存储

既有产品的既定原则是**画布上的真实节点就是数据**：分镜表不是独立的表，而是从「分组 + 图片节点 + 视频节点 + 连线」**派生**出来的；配音的台词就是那个 audio 节点的 `prompt`（见 `canvas/storyboard-table/rows.ts` 顶部注释）。

所以剧本节点**不得**引入 `params.script` 这种第二套结构化存储。原因有两条硬约束：

1. `store/graphCodec.ts` 的 `EDITABLE_PARAMS` 白名单只有 `prompt / model_id / voice / ref_asset_ids`，新增参数要同时改流程文件校验、本机备份校验、服务端图谱校验与 `maxStringLength: 2000` 上限——一处漏改就是"存得进去、读不回来"。
2. 一旦剧本有了独立结构，分镜表/字幕/配音三处读取方就会有两个数据源，必然漂移。

**结论：剧本正文 = `script` 节点的 `prompt`；"结构化"只体现为纯函数解析 + 拆镜动作。** 不改服务端 schema、不改 `EDITABLE_PARAMS`、不改既有节点字段。

## 1. 文件所有权（写者唯一）

| 写者 | 文件 |
|---|---|
| 主会话 | 本契约、`docs/**`、`PROGRESS.md`、`Canvas.tsx`（如需要注册）、最终接线与门禁 |
| 子代理 `script-parse` | `apps/client/src/canvas/script/scriptDoc.ts`、`apps/client/src/canvas/script/scriptDoc.test.ts` |
| 子代理 `script-ui` | `apps/client/src/canvas/nodes/ScriptNode.tsx`、`apps/client/src/canvas/script/ScriptPanel.tsx`、`apps/client/src/canvas/script/ScriptPanel.css`、`apps/client/src/canvas/script/ScriptPanel.test.tsx`、`apps/client/src/canvas/Dock.tsx`、`apps/client/src/canvas/Dock.test.tsx`、`apps/client/src/canvas/skill-library/SkillLibraryDialog.tsx`、`apps/client/src/canvas/skill-library/skillLibrary.test.tsx` |
| 子代理 `script-channel` | `packages/shared/src/nodeKind.ts`、`packages/shared/src/nodeKind.test.ts`、`apps/server/app/node_kinds.py`、`apps/server/tests/test_node_kinds.py`、`apps/server/app/routers/generate.py`、`apps/client/src/canvas/nodes/PromptPanel.tsx`、`apps/client/src/canvas/nodes/PromptPanel.test.tsx` |

`packages/shared/src/index.ts` 的导出由 `script-channel` 负责（只加一行 `export * from './nodeKind'`）。

## 2. 解析层契约（`canvas/script/scriptDoc.ts`）

```ts
export const MAX_SCENES = 12            // 与分镜上限一致
export const MAX_SCENE_BODY = 600       // = storyboard/planner.MAX_SHOT_PROMPT
export const MAX_SCENE_TITLE = 40       // = MAX_SHOT_TITLE
export const MAX_SCRIPT_TOTAL = 6000    // = MAX_STORYBOARD_SCRIPT

export interface ScriptDialogueLine { speaker: string; text: string }

export interface ScriptScene {
  index: number                 // 1 起
  title: string                 // 场次标题（识别到的标题行去掉前缀符号，或"开场"/"第 N 段"）
  body: string                  // 该场正文（含台词行原文，保留换行）
  dialogue: ScriptDialogueLine[]
}

export interface ScriptDoc { scenes: ScriptScene[]; source: 'heading' | 'blank-line' }

export type ScriptParseError =
  | { ok: false; code: 'empty'; message: string }
  | { ok: false; code: 'too_many_scenes'; message: string; count: number }
  | { ok: false; code: 'scene_too_long'; message: string; scene: number; length: number }
  | { ok: false; code: 'too_long'; message: string; length: number }

export type ScriptParseResult = { ok: true; doc: ScriptDoc } | ScriptParseError

export function parseScriptDoc(text: string): ScriptParseResult
export function toStoryboardShots(doc: ScriptDoc): { title: string; prompt: string; motion: string }[]
```

### 解析规则（确定性，界面不得说成"AI 自动写剧本"）

1. **场次标题行**（行首，`trim` 后）匹配任一即算：
   - `#` / `##` / `###` + 空格
   - `第<数字或中文数字>场`（后可跟 `：`/`: `/空格）
   - `场景<数字>`
   - `INT.` / `EXT.`（大小写不敏感）、`内景` / `外景`
2. 出现标题行即**开新场**；标题行之前的正文归"开场"场（标题 `开场`）。
3. **一个标题行都没有**时退回**空行分场**：每个非空段落算一场，标题 `第 N 段`。`source` 字段如实标注用了哪种规则。
4. **台词**：场内每一行匹配 `^([^\s:：][^:：]{0,19})[:：]\s*(.+)$`（说话人 1..20 字、冒号中英文均可）→ `dialogue.push({speaker, text})`；不匹配的行不算台词。
5. 长度一律按 **Unicode 码点**计（`Array.from(str).length`），与 `storyboard/planner.textLength` 同口径；**超限报错，绝不截断**。
6. `title` 超过 40 码点：截到 39 码点 + `…`（这是展示用的标题，不是正文，允许截断但必须在测试里钉住）。
7. `body` = 该场全部原文行（含台词行），保留原始换行，只去掉首尾空白。

### 拆镜适配

`toStoryboardShots(doc)` → `{ title, prompt, motion }[]`：
- `title` = 场次标题（按上面 40 码点规则）
- `prompt` = `body`
- `motion` = `storyboard/planner.DEFAULT_STORYBOARD_MOTION`（不要另写一句）
- 顺序 = 场次顺序，1..12 条

## 3. 生成通道契约（`script` 节点借用 text 模型）

现状：服务端 `generate.py` 用 `model.kind != node.kind` 拒绝，客户端 `PromptPanel` 用 `m.kind === data.kind` 过滤模型 ⇒ `script` 节点今天**生成不了**。

约定一张通道表，两侧各存一份实现、含义必须一致：

| NodeKind | 生成通道（model.kind） |
|---|---|
| `script` | `text` |
| 其余 7 种 | 与自身相同 |

- 客户端：`packages/shared/src/nodeKind.ts` 导出 `MODEL_CHANNEL` 与 `modelChannel(kind: NodeKind): NodeKind`；`PromptPanel` 的模型列表过滤、默认模型选择都用 `modelChannel`。
- 服务端：`apps/server/app/node_kinds.py` 导出 `MODEL_CHANNEL: dict[str, str]` 与 `model_channel(kind: str) -> str`；`generate.py` 里 `model.kind != node.kind` 改为 `model.kind != model_channel(node.kind)`，输入素材白名单 `accepted` 也按通道取（`accepted[model.kind]` 不变，但判定节点能力时用通道）。
- **不得**把 `script` 加进 `EDITABLE_PARAMS`、`NODE_KINDS` 之外的新枚举——`script` 本来就在 `NodeKind` 里。

## 4. 剧本节点界面契约（`nodes/ScriptNode.tsx` + `canvas/script/ScriptPanel.tsx`）

- 节点卡仍由 `NodeCard`/`NodeBody` 承载；面板替换掉原来的 `PromptPanel`。
- 面板内容：
  1. **正文编辑区**（多行 textarea，`value` = 节点 `prompt`，改动经 `updateNodeData(id, { prompt })` 写回；不新建字段）
  2. **场次预览**：序号 / 标题 / 字数 / 台词条数；解析失败时显示具体错误（`too_many_scenes` 等的中文文案），**不显示半成品**
  3. **「拆成 N 个镜头」按钮**：解析成功且 N ≥ 1 才可用
- 拆镜动作（不新造链路，复用分镜已有的受控入口）：
  1. `listModels()` 取目录；用与 `store/canvas.ts` 的 `defaultModelFor` 相同口径挑 image 模型（和 video 模型）
  2. 没有可用 image 模型 → 按钮禁用 + 中文原因，不弹窗、不插入
  3. `canvasBinding()` 取绑定 → `useCanvasStore.getState().insertStoryboard(form, origin, models, binding)`
  4. `form` = `{ script: 正文, context: '', mode: 有 video 模型 ? 'image-video' : 'image', imageModelId, videoModelId, shots: toStoryboardShots(doc) }`
  5. 落点：节点右下方（不与自身重叠的固定偏移），插入成功提示"已拆成 N 个镜头（可撤销）"，失败按 store 返回的 `message` 显示
- `Dock.tsx` 增加第 6 个创建入口：`kind: 'script'`、`label: '剧本'`、`hint: '场次 · 拆镜'`，走既有 `setPlacement(kind)` 通道（不新写落点逻辑）。
- 技能库「插入到画布」：`skill.category === 'script'` 时**插入 `script` 节点**（其余仍按 `node_kind`），提示文案区分（"已插入「X」剧本节点，可直接拆镜"）。

## 5. 验收（可执行命令）

| 项 | 命令 | 预期 |
|---|---|---|
| 解析层 | `cd apps/client && pnpm vitest run src/canvas/script/scriptDoc.test.ts` | exit 0；标题/空行两种规则、台词提取、四种错误码、40 码点标题截断、12 场上限 |
| 生成通道（前端） | `cd packages/shared && pnpm vitest run src/nodeKind.test.ts` | exit 0；8 种 kind 全覆盖，`script → text` |
| 生成通道（服务端） | `cd apps/server && .venv/bin/python -m pytest tests/test_node_kinds.py -q` | exit 0；`model_channel('script')=='text'`、未知 kind 原样返回 |
| 剧本面板 | `cd apps/client && pnpm vitest run src/canvas/script src/canvas/nodes/ScriptNode` | exit 0 |
| Dock 入口 | `cd apps/client && pnpm vitest run src/canvas/Dock.test.tsx` | exit 0 |
| PromptPanel | `cd apps/client && pnpm vitest run src/canvas/nodes/PromptPanel.test.tsx` | exit 0 |
| 静态 | 根 `npm run typecheck`、`npm run lint` | exit 0 |

## 6. 边界

- 不新加节点字段、不改 `EDITABLE_PARAMS`、不改服务端 schema/迁移、不改计费、不改队列。
- 不改既有 `text` 节点的任何行为（它继续直接选 text 模型）。
- 不自动生成剧本、不自动扣费：拆镜只插图片/视频节点，**不触发任何生成**。
- 不做"AI 自动拆稿"的宣传口径：解析是确定性规则，界面文案要如实。
- 不碰 `edit` / `director` 占位节点（本轮只做 `script`）。
