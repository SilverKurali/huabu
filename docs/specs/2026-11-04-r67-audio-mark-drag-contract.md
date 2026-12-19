# R67 · 音频分割点在波形上拖拽（多点标记交互）契约

> 把音频分割（R64）的分割点从「数字输入列表」升级为**波形上点击添加 + 拖拽移动**，
> 对标 LibTV 时间轴上的标记拖拽。纯前端、无后端改动。

---

## 0. 语义决策

1. **分割点 = 波形上的黄色标记**，可点击添加、拖拽移动；列表仍保留（删除走列表）。
2. **点击波形空白处 → 添加分割点**；**拖拽现有标记 → 移动**（clamp 到 `(0,1)`）。
3. 与选区拖拽（R66）互斥：`WaveformTimeline` 有 `draggableMarks` 时进入标记模式。

---

## 1. 客户端契约

- `WaveformTimeline.tsx` 加 props：
  - `draggableMarks?: { id: string; ratio: number }[]`
  - `onMarkMove?: (id: string, ratio: number) => void`
  - `onClickAdd?: (ratio: number) => void`
  - 渲染可拖拽标记（黄色）；`mousedown` 命中标记（±8px）开始拖拽，`mousemove` 回调
    `onMarkMove`，点击空白回调 `onClickAdd`。
- `AudioSplitDialog.tsx`：用 `draggableMarks`（分割点）+ `onClickAdd`（添加）+ `onMarkMove`
  （移动）替代/增强数字输入；列表保留用于删除与精确查看。

---

## 2. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/client/src/canvas/waveform/WaveformTimeline.tsx` | 客户端 |
| `apps/client/src/canvas/audio-split/AudioSplitDialog.tsx` | 客户端 |

**不碰**：服务端、`waveform.ts`、`applyTransform.ts`、`VideoClipDialog.tsx`。

---

## 3. 验收

```bash
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 4. 边界

1. 只做点击添加 + 拖拽移动；删除走列表（不做拖出删除）。
2. 分割点最小间距不强制（相邻过近的段在 R64 已跳过）。
3. 不做音频分割的波形拖拽选区（分割是点，不是选区）。
