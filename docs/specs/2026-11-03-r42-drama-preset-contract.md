# R42 · 爆款题材预设（剧本设定器）契约

> 对标 LibTV 的「爆款预设 Top 8 + 题材树 + 剧本结构 20 集」。
> 把选题/编剧的隐性知识固化成**题材模板**：选一个爆款题材 → 一键在画布生成
> 剧本节点（分集大纲）+ 角色卡建议，再走 R18 拆镜铺开分镜生产线。
> 纯确定性规则（不调模型），可本地验证。

---

## 0. 语义决策

1. **题材预设是纯前端常量**（参照 `guided/templateSpecs.ts` 的纯定义模式），不进数据库、不调服务端。
2. **「新建短剧」= 选题材 → 落一个 script 节点**：正文 = 分集大纲文本（N 集，每集
   `第 X 集｜主题钩子`），复用 R18 已有的 script 节点 + 拆镜，**不新增节点类型、不新增参数字段**。
3. **角色卡可选生成**：题材预设里带一个「角色设定建议」，用户可勾选「同时生成角色卡」，
   生成一张 character 节点（名字/设定来自预设），复用 R19 角色卡四字段。
4. **不承诺 AI 效果**：分集大纲是预设模板（确定性），不是模型生成的剧本。

---

## 1. 题材预设数据（`canvas/preset/presetSpecs.ts`，新建，纯定义）

```ts
export interface DramaPreset {
  id: string
  name: string          // 题材名，如「玄幻修仙逆袭」
  genre: string         // 题材树，如「玄幻修仙」
  description: string   // 一句话简介
  audience: string      // 目标受众
  era: string           // 时代背景
  highlight: string     // 核心看点
  artStyle: string      // 画风
  episodes: string[]    // 分集大纲，每集一句话主题（8~20 集）
  character: {          // 角色卡建议
    name: string
    setting: string
  }
}
export const DRAMA_PRESETS: readonly DramaPreset[]
```

内置 8 个预设（对标 LibTV 爆款预设 Top 8）：玄幻修仙逆袭、现实职场成长、末世生存基建、
非遗国潮视觉、古代女频甜宠、规则怪谈悬疑、重生复仇爽剧、仙门团宠日常。每集大纲一句话即可，
全量 `episodes` 写实（不是占位）。

---

## 2. 计划构建（`canvas/preset/planDrama.ts`，新建，纯函数）

```ts
export interface DramaPlan {
  scriptPrompt: string     // 剧本节点正文（分集大纲拼成的文本）
  scriptTitle: string      // 剧本节点标题
  character?: { name: string; setting: string; artStyle?: string }  // 勾选角色卡时的角色
}
export function planDrama(preset: DramaPreset, opts: { withCharacter: boolean }): DramaPlan
```

- `scriptPrompt` = 题材说明（简介/受众/时代/看点/画风）+ 逐集「第 X 集｜钩子」；
- `withCharacter=true` 时 `character` = 预设角色卡（设定正文拼接题材受众/时代/看点）。

---

## 3. 客户端契约

- 新组件 `canvas/preset/DramaPresetDialog.tsx` + `.css`：题材网格（8 卡，名/简介/题材标签），
  选一个 → 预览（分集大纲 + 角色建议 +「同时生成角色卡」勾选）→「创建」。
- 入口：项目工作台「新建短剧」按钮（在「+ 新建项目」旁），或画布 Dock。
- 落节点：复用 `useCanvasStore.addFilledNode('script', pos, { title, prompt })`；勾选角色卡时
  再 `addFilledNode('character', pos2, { title, prompt, ... })`。
- 拆镜：创建后提示「已生成剧本，可打开剧本节点一键拆镜」（复用 R18，不另写拆镜）。

---

## 4. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/client/src/canvas/preset/presetSpecs.ts` | 客户端（新建，8 预设常量） |
| `apps/client/src/canvas/preset/planDrama.ts` | 客户端（新建，纯函数） |
| `apps/client/src/canvas/preset/planDrama.test.ts` | 客户端（新建） |
| `apps/client/src/canvas/preset/DramaPresetDialog.tsx` + `.css` | 客户端（新建） |
| `apps/client/src/project/ProjectsView.tsx` | 客户端（「新建短剧」入口） |

**不碰**：服务端任何文件（纯前端功能）、`store/canvas.ts`（只调 `addFilledNode`）。

---

## 5. 验收

```bash
cd apps/client && pnpm vitest run src/canvas/preset
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 6. 边界

1. 分集大纲是确定性模板，不是 AI 剧本；题材预设数量先 8 个，可后续扩充。
2. 不新增节点类型/参数（复用 script + character 节点）。
3. 不做「融合题材」「自动生成角色」等高级能力（依赖模型，后续）。
