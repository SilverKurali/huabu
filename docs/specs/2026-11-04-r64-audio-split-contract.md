# R64 · 音频分割（audio custom split）契约

> 对标 LibTV `audio_custom_split` 算子。把一段长音频按用户指定的时间点切成多段，
> 生成多个音频节点（配音/旁白按镜头切分的刚需）。纯前端、无后端改动。

---

## 0. 语义决策

1. **分割是前端 Web Audio**（解码 → 按时间点切片 → 逐段编码 WAV），复用 R43 `transformAudio` 的解码/编码。
2. **分割点升序、去重、在 (0, duration) 内**；N 个分割点 → N+1 段。
3. **每段独立上传 + 落节点**（复用 R43 `upload → validate → insertLibraryAssets`），段数上限 30 防爆。

---

## 1. 客户端契约

- `transformAudio.ts` 加 `splitAudioBlob(blob, cutPoints, deps)`：返回 `{ wav: Blob; start: number; end: number }[]`。
- `applyTransform.ts` 加 `applyAudioSplit(source, cutPoints, label)`：逐段 upload + insert，返回结果。
- 新建 `apps/client/src/canvas/audio-split/`：`AudioSplitAction`（音频节点入口）+ `AudioSplitDialog`
  （播放预览 + 分割点列表：添加/删除时间点 + 确认分割）。
- `AudioNode.tsx` 挂入口。

资格判定复用 R16 音频提取口径：audio + 有产物 + idle/succeeded + 无 task。

---

## 2. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/client/src/canvas/transform/transformAudio.ts` | 客户端 |
| `apps/client/src/canvas/transform/applyTransform.ts` | 客户端 |
| `apps/client/src/canvas/audio-split/` | 客户端（新建） |
| `apps/client/src/canvas/nodes/AudioNode.tsx` | 客户端 |

**不碰**：服务端、`canvas.py`、`VideoNode.tsx`、`ImageNode.tsx`。

---

## 3. 验收

```bash
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 4. 边界

1. 只做自定义分割（用户给时间点），不做智能分割（`audio_smart_split` 依赖静音检测/模型）。
2. 每段输出 WAV（与 R43 一致）；段数上限 30。
3. 不做波形可视化（后续视觉优化）。
