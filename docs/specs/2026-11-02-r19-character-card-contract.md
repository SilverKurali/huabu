# R19 角色卡节点契约（主会话冻结，子代理只读）

基线：`9ad05eb`（分支 `codex/canvas-flow-reliability`）。本文件是**唯一接口事实源**，改动只由主会话进行。

## 0. 设计主线：角色卡不引入任何新参数字段

角色卡承载三样东西，**全部复用既有字段**：

| 角色卡需要 | 存在哪 | 既有上限 |
|---|---|---|
| 角色名 | 节点 `title` | 既有 |
| 设定正文（外貌/服装/性格/口头禅） | 节点 `prompt` | `PARAM_PROMPT_MAX = 4000` |
| 参考图（最多 3 张） | 节点 `ref_asset_ids` | `PARAM_REFS_MAX = 3` |
| 音色 | 节点 `voice` | 既有 |

`EDITABLE_PARAMS`（`prompt / model_id / voice / ref_asset_ids`）**一个字都不用改**，服务端 schema、迁移、计费、队列全部不碰。这是 R18 定下的"节点即数据"原则的延续。

## 1. 文件所有权（写者唯一）

| 写者 | 文件 |
|---|---|
| 主会话 | 本契约、`docs/**`、`PROGRESS.md`、最终门禁 |
| 子代理 `character-core` | `packages/shared/src/types.ts`、`packages/shared/src/nodeKind.ts`、`packages/shared/src/nodeKind.test.ts`、`apps/client/src/store/graphCodec.ts`、`apps/client/src/canvas/connection.ts`、`apps/client/src/canvas/connection.test.ts`、`apps/client/src/canvas/PlacementLayer.tsx`、`apps/client/src/canvas/nodes/NodeCard.tsx`、`apps/client/src/canvas/nodes/NodeBody.tsx`、`apps/client/src/canvas/nodes/PromptPanel.tsx`、`apps/client/src/canvas/nodes/PromptPanel.test.tsx`、`apps/client/src/canvas/Canvas.tsx`、`apps/client/src/canvas/Dock.tsx`、`apps/client/src/canvas/Dock.test.tsx`、`apps/client/src/store/canvas.ts`、`apps/client/src/canvas/nodes/CharacterNode.tsx` |
| 子代理 `character-apply` | `apps/client/src/canvas/character/applyCharacter.ts`、`apps/client/src/canvas/character/applyCharacter.test.ts` |
| 子代理 `character-panel` | `apps/client/src/canvas/character/CharacterPanel.tsx`、`CharacterPanel.css`、`CharacterPanel.test.tsx` |

`character-core` 会 `import { CharacterPanel } from '@/canvas/character/CharacterPanel'`，该文件由 `character-panel` 提供（并行开发，签名已冻结，见 §4）。

## 2. NodeKind 注册（`character-core`）

`packages/shared/src/types.ts`：`NodeKind` 联合类型加 `'character'`。

`packages/shared/src/nodeKind.ts`：`MODEL_CHANNEL.character = 'image'`（**生成通道是 image**：角色卡生成的是定妆照，产物是 image asset，可以连线给下游图片/视频节点当参考图）。

必须同步的**穷举映射**（`Record<NodeKind, …>`，少一处就编译不过，这是防线不是负担）：

| 文件 | 常量 | `character` 的值 |
|---|---|---|
| `packages/shared/src/nodeKind.ts` | `MODEL_CHANNEL` | `'image'` |
| `apps/client/src/store/graphCodec.ts` | `NODE_KINDS` | 加 `'character'` |
| `apps/client/src/canvas/connection.ts` | `ALLOWED` | 见下 |
| `apps/client/src/canvas/PlacementLayer.tsx` | `LABEL` | `'角色卡'` |
| `apps/client/src/canvas/nodes/NodeCard.tsx` | `KIND_TEXT` | `'角色卡'` |
| `apps/client/src/canvas/nodes/NodeBody.tsx` | `LABEL` | `'角色卡'` |
| `apps/client/src/store/canvas.ts` | `TITLES` | `'角色卡'` |
| `apps/client/src/canvas/nodes/PromptPanel.tsx` | `FALLBACK_MODELS` | `['gemini-2.5-flash-image']` |
| `apps/client/src/canvas/nodes/PromptPanel.tsx` | `PRESETS` | `'2:3 · 1024 · 1张'` |

### 连线规则（`connection.ts` 的 `ALLOWED`）

```ts
character: ['image', 'video', 'text'],   // 定妆照 = 图片，可当参考图 / 读图
text: ['image', 'video', 'audio', 'text', 'character'],   // 文字设定 → 角色卡
image: ['image', 'video', 'text', 'character'],           // 参考图 → 角色卡
```

`inputLabel`：`sourceKind === 'character'` 时返回 `'角色参考图'`（`targetKind === 'text'` 时返回 `'读图'`）。

### 上游图片识别（`PromptPanel` + `store/canvas.ts` 的 `panelWouldRewrite`）

角色卡节点的产物是图片，必须被当成图片输入：把两处 `source?.data.kind === 'image'` 改成
「kind 是 `image` 或 `character`」。**其它节点语义不变。**

### React Flow 注册

`apps/client/src/canvas/Canvas.tsx`：`nodeTypes` 加 `character: CharacterNode`。

### Dock

`apps/client/src/canvas/Dock.tsx` 第 7 个入口：`{ kind: 'character', label: '角色卡', hint: '设定 · 参考图 · 音色', icon: 'image' }`（复用既有 icon key）。

## 3. 「应用角色」纯函数契约（`character-apply`）

```ts
// apps/client/src/canvas/character/applyCharacter.ts
import type { NodeKind } from '@huabu/shared'

export const CHARACTER_MARK_PREFIX = '【角色：'
export const MAX_TARGET_REFS = 3            // 与 graphCodec.PARAM_REFS_MAX 一致，导出用于测试断言
export const MAX_TARGET_PROMPT = 4000       // 与 graphCodec.PARAM_PROMPT_MAX 一致

export interface CharacterSource {
  /** 角色卡节点标题 = 角色名 */
  name: string
  /** 角色卡节点 prompt = 设定正文 */
  setting: string
  /** 角色卡节点 refAssetIds */
  refAssetIds: readonly string[]
  /** 角色卡节点 voice；没选就是 undefined */
  voice?: string
}

export interface ApplyTarget {
  id: string
  kind: NodeKind
  prompt: string
  refAssetIds: readonly string[]
}

export type ApplyCharacterOutcome =
  | { ok: true; id: string; patch: { prompt?: string; refAssetIds?: string[]; voice?: string }; notes: string[] }
  | { ok: false; id: string; reason: string }

export function characterMark(name: string): string      // `【角色：<name>】`
export function mergeCharacterPrompt(prompt: string, character: CharacterSource): string
export function applyCharacterToTarget(character: CharacterSource, target: ApplyTarget): ApplyCharacterOutcome
```

### 规则（确定性，逐条要测）

`name` 先 `trim`；为空 → 所有目标都 `ok:false`，`reason` = `'角色卡还没有名字'`。

**image / video 目标：**

1. `prompt`：若已包含 `characterMark(name)` 字面串 → **不再追加**（幂等，`notes` 加 `'提示词已包含该角色设定，未重复追加'`）；
   否则追加 `'\n\n' + mark + '\n' + setting`（`setting` 为空白时只追加 mark 一行，`notes` 加 `'这个角色还没有设定正文'`）。
2. 追加后码点长度 > 4000 → `ok:false`，`reason` = `'「<name>」的设定会让这个节点的提示词超出 4000 字上限'`。
3. `refAssetIds`：把角色的 id 按顺序**追加**到目标已有 id 之后并去重（已有顺序不动）。
   合并后条数 > 3 → `ok:false`，`reason` = `'这个节点已经有 <n> 张参考图，加上角色的 <m> 张会超过 3 张上限'`（**不静默裁剪**）。
   角色没有参考图 → 不改 `refAssetIds`，`notes` 加 `'这个角色没有参考图'`。
4. `patch` 只包含真正变化的键（没变化就不出现该键）。

**audio 目标：**

1. `voice`：角色有 `voice` → 写进 patch；没有 → `ok:false`，`reason` = `'这个角色还没有选音色'`。
2. 不动 `prompt`（那是台词）、不动 `refAssetIds`。

**其它目标（text / transcribe / edit / script / director / character）：**

- `ok:false`，`reason` = `'角色卡只能应用到图片、视频或音频节点'`。

## 4. 面板契约（`character-panel`）

```tsx
export interface CharacterPanelProps {
  nodeId: string
  data: CanvasNodeData
}
export function CharacterPanel({ nodeId, data }: CharacterPanelProps): JSX.Element
```

- 角色名：单行输入，写回节点 `title`（`updateNodeData(nodeId, { title })`）；空名时不拦住打字，但「应用角色」按钮禁用并说明原因。
- 设定正文：多行 textarea，写回 `prompt`；显示码点计数 `已用 N / 4000`（与 `PARAM_PROMPT_MAX` 一致，**不要写死 4000**）。
- 参考图：最多 3 张。复用 `@/components/LibraryPicker`（与 `PromptPanel` / `StoryboardReference` 同一套选择器，**不要另造上传入口**），选中后写 `refAssetIds`；支持逐张移除；显示缩略图（`fetchAssetBlob`，卸载/更换要释放 URL）。
- 音色：仅在当前节点 `modelId` 对应模型有 `voices` 时显示下拉（数据来源 `useCanvasStore` 的 `models`，按 `modelChannel('character') === 'image'` 找模型——注意：**音色与 image 模型无关**，所以音色下拉的候选来自「目录里任一 audio 模型的 voices 合并去重」，并明确标注这是给配音用的角色音色，不是本节点生成要用的）。
- 生成入口：直接复用 `PromptPanel`（`<PromptPanel nodeId={nodeId} data={data} />`）放在面板底部，不另写生成逻辑。
- 「应用到所选节点」按钮：
  - 目标 = 当前选中的节点里**排除自己**的所有节点（`useCanvasStore.getState().nodes.filter(n => n.selected && n.id !== nodeId)`）
  - 没有选中任何其它节点 → 按钮禁用 + 中文原因
  - 点击后调 `useCanvasStore.getState().applyCharacter(nodeId)`（由 `character-core` 提供，见 §5），把返回的 `{ applied, skipped }` 显示成中文提示：
    `'已应用到 N 个节点'` + 跳过项逐条原因
  - 只产生**一条**撤销历史（store 内部实现已保证）
- 面板不生成、不扣费（除 PromptPanel 自己的生成按钮）。

## 5. store 动作契约（`character-core` 提供）

```ts
// apps/client/src/store/canvas.ts 的 CanvasStore 接口新增
/** 把角色卡节点应用到当前选中的其它节点；整批一次 edit（一条撤销） */
applyCharacter: (characterNodeId: string) => {
  applied: number
  skipped: { id: string; title: string; reason: string }[]
  message?: string
}
```

实现要求：
- 角色卡节点不存在 / 不是 `character` kind → `{ applied: 0, skipped: [], message: '角色卡节点不存在' }`
- 选中集合里除自己外为空 → `{ applied: 0, skipped: [], message: '先选中要应用角色的节点' }`
- 对每个目标调 `applyCharacterToTarget`（`character-apply` 提供），成功的收集 patch，失败的收进 `skipped`
- **只在一个 `edit()` 里**用 `updateNodeData` 逐条写回（`edit` 已有嵌套保护，一次撤销整体回退）
- 不做归属校验、不发请求、不生成、不扣费

## 6. 验收（可执行命令）

| 项 | 命令 | 预期 |
|---|---|---|
| 类型/通道 | `cd packages/shared && pnpm vitest run src/nodeKind.test.ts` | exit 0；9 种 kind 全覆盖，`character → image` |
| 连线 | `cd apps/client && pnpm vitest run src/canvas/connection.test.ts` | exit 0；character 三种上游/下游组合 + 非法组合各一例 |
| 应用纯函数 | `cd apps/client && pnpm vitest run src/canvas/character/applyCharacter.test.ts` | exit 0；§3 每条规则至少一例 |
| 面板 | `cd apps/client && pnpm vitest run src/canvas/character/CharacterPanel.test.tsx` | exit 0 |
| Dock | `cd apps/client && pnpm vitest run src/canvas/Dock.test.tsx` | exit 0；7 个入口齐全 |
| 静态 | 根 `npm run typecheck`、`npm run lint` | exit 0 |

## 7. 边界

- 不新增节点参数字段、不改 `EDITABLE_PARAMS`、不改服务端（`accepted` 白名单里 image 已能接 image，无需改）。
- 不改既有 8 种节点的任何行为，除了两处必须扩的"上游图片识别"（`character` 也算图片输入）。
- 应用角色**不生成、不扣费**，也不自动连线。
- 不做「角色一致性保证」的宣传：界面上只能说"参考图与设定有助于保持一致，实际效果取决于模型"。
- 角色卡放进分镜分组会被分镜表整组跳过（派生规则只认 image/video/audio）——这是既有行为，**不改**，但面板与文档要写明。
