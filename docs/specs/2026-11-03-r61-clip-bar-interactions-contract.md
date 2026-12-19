# R61 · 剪辑条交互增强（吸附 / 循环 / 精确模式）契约

> 补全 R60 剪辑条对标 LibTV `videoClipBar` 的剩余交互：整数秒吸附、选区循环播放、精确模式。
> 纯前端，无后端/迁移改动。

---

## 0. 语义决策

1. **整数秒吸附（snap）**：开启后入点/出点滑块 `step=1` 并对齐整数秒；关闭恢复 `step=0.1`。
2. **选区循环播放（loop）**：开启后 `<video>` 播放到出点自动 `seek` 回入点（`timeupdate` 监听）。
3. **精确模式（precise）**：默认「快速调整」（双滑块）；开启后切换为两个数字输入框，精确输入入点/出点秒。

---

## 1. 客户端契约

- `VideoClipDialog.tsx` 增加三个 toggle：`snap` / `loop` / `precise`。
- 三者在「确认剪辑」前后都保持各自状态，互不影响；`snap` 只影响滑块粒度，
  `precise` 切换控件形态（滑块 ↔ 数字输入），`loop` 只影响播放行为。

---

## 2. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/client/src/canvas/video-clip/VideoClipDialog.tsx` | 客户端 |
| `apps/client/src/canvas/video-clip/VideoClipDialog.css` | 客户端 |

**不碰**：`clipVideo.ts` 保存编排、服务端、`VideoNode.tsx`。

---

## 3. 验收

```bash
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 4. 边界

1. 不做「移动选区 / 扩展收缩选区」的手势拖拽（`videoClipBarMove`），只做吸附/循环/精确。
2. 不做「按住快速调整」的指针交互细节，滑块即快速调整。
