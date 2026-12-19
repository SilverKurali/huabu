# R66 · 波形上拖拽选区（剪辑条真·时间轴交互）契约

> 把视频剪辑的入点/出点从「双滑块」升级为**波形上直接拖拽选区**，对标 LibTV
> `videoClipBar` 的移动选区 / 扩展收缩选区。纯前端、无后端改动。

---

## 0. 语义决策

1. **选区 = `{ start, end }`（ratio 0–1）**，在波形上渲染高亮 + 左右边缘手柄。
2. **三种拖拽**：
   - 拖左边缘 → 改入点（clamp 到 `< end`）；
   - 拖右边缘 → 改出点（clamp 到 `> start`）；
   - 拖选区中间 → 整体平移（保持长度，clamp 到 `[0,1]`）。
3. 点击选区外 → 跳播（保留 R65 行为）；边缘命中阈值用像素（约 8px）。

---

## 1. 客户端契约

- `WaveformTimeline.tsx` 加 props：`selection?: { start: number; end: number }` 与
  `onSelectionChange?: (start: number, end: number) => void`。
  - 渲染选区高亮 + 边缘手柄；
  - 指针拖拽：边缘改 start/end、中间平移；`data-testid` 保留。
- `VideoClipDialog.tsx`：快速调整模式用波形拖拽选区（替代原双滑块，滑块作为兜底保留在精确模式）。

---

## 2. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/client/src/canvas/waveform/WaveformTimeline.tsx` | 客户端 |
| `apps/client/src/canvas/waveform/WaveformTimeline.css` | 客户端 |
| `apps/client/src/canvas/video-clip/VideoClipDialog.tsx` | 客户端 |

**不碰**：服务端、`waveform.ts`、`clipVideo.ts`、`AudioSplitDialog.tsx`。

---

## 3. 验收

```bash
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 4. 边界

1. 只做视频剪辑的选区拖拽；音频分割点多点拖拽（后续）。
2. 不做「按住快速调整」「整数秒吸附拖拽」的交互细节，现有吸附按钮继续作用于确认前的数值。
3. 选区最小长度 > 0（边缘拖拽 clamp 保证）。
