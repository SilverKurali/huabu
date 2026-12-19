# R65 · 波形时间轴可视化（剪辑/分割视觉增强）契约

> 给视频剪辑（R60-R62）与音频分割（R64）加**音频波形时间轴**，让用户在波形上直观看到
> 节奏/静音段，精确设置入点/出点/分割点。对标 LibTV `videoClipBar` 的时间轴波形。
> 纯前端、无后端改动。

---

## 0. 语义决策

1. **波形 = 单声道峰值包络**：解码音频（Web Audio）→ 分帧采样峰值 → 归一化到 0–1。
2. **一个可复用组件 `WaveformTimeline`**，视频剪辑（视频音轨）与音频分割（音频）共用。
3. **波形只读展示 + 点击跳播**：本卡先做「显示波形 + 点击定位播放头」，
   入点/出点/分割点仍由现有控件设置（滑块/数字输入），不做波形上直接拖拽选区（后续）。

---

## 1. 客户端契约

- `apps/client/src/canvas/waveform/waveform.ts`：
  - `computeWaveform(samples: Float32Array, bins: number): number[]`（纯函数，分帧峰值）
  - `extractWaveformFromBlob(blob: Blob, bins: number): Promise<number[]>`（解码 + 采样）
- `apps/client/src/canvas/waveform/WaveformTimeline.tsx` + `.css`：
  - Canvas 渲染波形；`progress`（当前播放头）+ `marks`（入点/出点/分割点）叠加；点击回调 `onSeek(ratio)`。
- 接入 `VideoClipDialog`（波形 + 入点/出点标记）与 `AudioSplitDialog`（波形 + 分割点标记）。

---

## 2. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/client/src/canvas/waveform/` | 客户端（新建） |
| `apps/client/src/canvas/video-clip/VideoClipDialog.tsx` | 客户端 |
| `apps/client/src/canvas/audio-split/AudioSplitDialog.tsx` | 客户端 |

**不碰**：服务端、`applyTransform.ts`、`clipVideo.ts`、`AudioSplitAction.tsx`。

---

## 3. 验收

```bash
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 4. 边界

1. 只做峰值包络波形（单声道），不做多声道/频谱图。
2. 波形只读 + 点击跳播，不做波形上拖拽选区（后续视觉优化）。
3. 视频的波形来自其音轨（无音轨的视频波形为空，展示占位）。
