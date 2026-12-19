# R34 多角色拆镜（分镜表单支持多张参考图）契约（主会话冻结，子代理只读）

基线：`8028af9`（分支 `codex/canvas-flow-reliability`）。本文件是**唯一接口事实源**。

## 0. 为什么做这个

R28 的「带角色拆镜」一次只能带**一个**角色，因为 `StoryboardForm` 只有一个
`referenceAssetId`（`planner.ts:43`）。真实短剧一个镜头里常常有 2–3 个角色：
现在要么只带一个（其余角色只进提示词、没有参考图），要么手动去每个图片节点上补。

本轮把「一个参考图」扩展成「一组参考图」，条件是两个**既有上限**不变：
- 每个图片节点最多 3 张参考图（`graphCodec.PARAM_REFS_MAX`，服务端也挡）
- 统一设定正文最多 800 码点（`planner.MAX_STORYBOARD_CONTEXT`）

## 1. 文件所有权

| 写者 | 文件 |
|---|---|
| 主会话 | 本契约、`docs/**`、`PROGRESS.md`、最终门禁 |
| 子代理 `multiref-core` | `apps/client/src/canvas/storyboard/planner.ts`、`planner.test.ts`、`apps/client/src/store/canvas.ts`（只改 `insertStoryboard` 的证明校验段）、`apps/client/src/store/canvas.storyboard.test.ts`（若无则新建） |
| 子代理 `multichar-ui` | `apps/client/src/canvas/character/mergeCharacters.ts`、`mergeCharacters.test.ts`、`apps/client/src/canvas/script/ScriptPanel.tsx`、`ScriptPanel.test.tsx` |

## 2. 分镜表单契约（`multiref-core`）

`StoryboardForm` 新增可选字段，**`referenceAssetId` 保持原样不动**（旧调用不受影响）：

```ts
export interface StoryboardForm {
  // …既有字段不变…
  /** 单张参考图（R9 起就有）；与 referenceAssetIds 合并去重 */
  referenceAssetId?: string
  /** 多张参考图（R34 新增）；与上面合并后最多 3 张 */
  referenceAssetIds?: readonly string[]
}
```

### 归一与校验

```ts
/** 把两处来源合并成一个去重列表；顺序 = referenceAssetId 在前，其余按传入顺序 */
export function normalizeStoryboardRefs(form: {
  referenceAssetId?: string
  referenceAssetIds?: readonly string[]
}): { ok: true; ids: string[] } | { ok: false; blocker: string }
```

规则：
1. 两处都为空 / 只有空白 → `ids: []`（无图模式）。
2. 每个 id 必须是合法 UUID 形态（复用既有的 `ASSET_UUID_RE`）→ 否则
   `blocker: '参考图参数无效，请重新选择'`。
3. 去重（保持首次出现顺序）。
4. 合并后超过 3 张 → `blocker: '一个镜头最多 3 张参考图（现在 N 张），请去掉一些'`。
5. **`referenceAssetId` 传了非字符串**（数字/对象/null）→ 与既有
   `readStoryboardReferenceId` 同口径：**整批拒绝**，不静默当成没选。

### `planStoryboard` 的改动

- `needReference` 改为 `ids.length > 0`（原来只看单张）。
- 每个图片节点的 `refAssetIds` 写成整个 `ids`（原来是 `[referenceId]`）。
- `referenceAssetId` 与 `referenceAssetIds` 都为空时，行为与现在**完全一致**。

### store 的证明校验（`canvas.ts` 的 `insertStoryboard`）

现在的逻辑是"有 `referenceAssetId` 就必须在 `validatedAssets` 里找到同 id 且 `kind === 'image'` 的证明"。
改成：**合并后的每一个 id 都要有证明**，缺任何一个 → 整批拒绝，`message` 指出缺的是哪一张
（用 `validateAssets` 的语义：返回的列表里没有 = 不属于你或已丢失）。

## 3. 多角色合并契约（`multichar-ui`）

```ts
// apps/client/src/canvas/character/mergeCharacters.ts
import type { CharacterShotParams } from './characterToStoryboard'

export interface MergedCharacters {
  /** 拼进每个镜头 prompt 的统一设定；空串表示没有一个角色写了设定 */
  context: string
  /** 合并后的参考图（去重、最多 3 张） */
  referenceAssetIds: string[]
  /** 参与合并的角色名，按传入顺序 */
  names: string[]
  /** 被丢掉的参考图数量（超过 3 张时 > 0） */
  droppedRefs: number
  /** 整体不可用的中文原因；可用时为空串 */
  blocker: string
}

/**
 * 合并多个角色卡的分镜参数。
 * 单个角色时行为与 R28 完全一致（context 不加角色标记）。
 */
export function mergeCharacters(chars: readonly CharacterShotParams[]): MergedCharacters
```

规则（逐条要测）：
1. **0 个角色** → `{ context: '', referenceAssetIds: [], names: [], droppedRefs: 0, blocker: '' }`（等价于"不带角色"）。
2. **1 个角色** → `context` **不加** `【角色：X】` 标记（与 R28 完全一致，避免破坏已有用例语义）。
3. **≥2 个角色** → 每段设定前加 `【角色：<名>】\n`，段间用**两个换行**分隔。
   只有一个角色写了设定、其余没写 → 仍按多角色格式（每段带标记），因为名字本身是信息。
4. 参考图按角色顺序拼接、去重；超过 3 张 → 截到 3 张，`droppedRefs` 记数量，**不报错**
   （拆镜仍然可用，只是参考图少了；界面要把这个数字显示出来）。
5. `context` 超过 `MAX_STORYBOARD_CONTEXT`（800 码点，从 planner import）→
   `blocker: '合并后的角色设定超过 800 字，请精简角色卡或减少角色'`。
6. 名字为空、设定为空、参考图为空的角色：跳过它们的对应部分，但名字仍进 `names`。
7. 纯函数：不改入参。

## 4. 剧本面板（`multichar-ui`）

把 R28 的单选 `<select>` 换成**多选复选框列表**：
- 画布上每个 `character` 节点一行（角色名 + 已有设定/参考图的小字说明）
- 勾选顺序 = 画布顺序（不做拖拽重排）
- 选中的角色交给 `mergeCharacters`；面板下方显示合并结果摘要：
  `已选 2 个角色 · 参考图 2 张` + 若 `droppedRefs > 0` 追加 `（另有 1 张因超出 3 张上限被略过）`
  + 若 `blocker` 非空则显示红字并**禁用拆镜按钮**
- 拆镜时 `form.referenceAssetIds = merged.referenceAssetIds`，`form.context = merged.context`，
  **不再传 `referenceAssetId`**
- 未选任何角色时行为与 R28 之前完全一致（`context: ''`、无参考图字段）

## 5. 验收

| 项 | 命令 | 预期 |
|---|---|---|
| 归一与规划 | `cd apps/client && pnpm vitest run src/canvas/storyboard/planner.test.ts` | exit 0；§2 逐条 |
| store | `cd apps/client && pnpm vitest run src/store/canvas.storyboard.test.ts` | exit 0；缺任一证明整批拒绝 |
| 合并 | `cd apps/client && pnpm vitest run src/canvas/character/mergeCharacters.test.ts` | exit 0；§3 逐条 |
| 面板 | `cd apps/client && pnpm vitest run src/canvas/script/ScriptPanel.test.tsx` | exit 0 |
| 静态 | 根 `npm run typecheck`、`npm run lint`、`npm run build` | exit 0 |

## 6. 边界

- **不改服务端**：最多 3 张参考图是既有约束（`PARAM_REFS_MAX` + 服务端校验），本轮只是让前端能填满它。
- 不改 `referenceAssetId` 的既有语义（R9 起的单参考图路径必须原样可用）。
- 不做"角色组"这种新概念，不引入节点字段。
- 不重排、不拖拽；勾选顺序 = 画布顺序。
