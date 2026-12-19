# R43 · 图片旋转/镜像 + 音频裁剪/变速（本地变换）契约

> 对标 LibTV 算子 `image-tool:rotateOrMirror`、`audio_trim`、`audio_speed`。
> 这是**本地变换**（不调模型、不扣积分、无轮询），与现有算子（高清/多角度/变体走模型生成）不同：
> 前端在浏览器内处理图片/音频，产出新素材，落成新节点。

---

## 0. 语义决策

1. **纯前端、无服务端依赖**：图片用 Canvas 处理，音频用 Web Audio 处理，复用现有
   `uploadImage` / `uploadAudio` 上传新素材。**不引入 FFmpeg/Pillow**。
2. **不扣积分、不生成**：本地变换即时产出新节点，与模型算子（付费）区分。
3. **图片变换**：旋转 90°/180°/270°、水平镜像、垂直镜像。
4. **音频变换**：裁剪（起止时间）、变速（倍速 0.5×~2.0×）。
   - 变速用**重采样近似**（改变时长），**音高会随之改变**（快放变高、慢放变低），
     界面如实标注「变速会改变音高」；真正的"保持音高变速"需相位声码器，留后续。

---

## 1. 纯逻辑层（新建）

### `canvas/transform/transformImage.ts`（纯函数 + 测试）

```ts
export type ImageTransform = { op: 'rotate'; angle: 90 | 180 | 270 }
  | { op: 'mirror'; direction: 'h' | 'v' }

/** 读 blob → 按变换画到新 Canvas → 返回新 blob */
export async function transformImageBlob(blob: Blob, t: ImageTransform): Promise<Blob>
```
- 用 `createImageBitmap`/`Image` + `canvas.drawImage`，旋转时交换宽高；
- 输出 PNG（`canvas.toBlob('image/png')`），返回 null 时抛错（不静默）。

### `canvas/transform/transformAudio.ts`（纯函数 + 测试）

```ts
export async function transformAudioBlob(
  blob: Blob,
  t: { op: 'trim'; start: number; duration: number } | { op: 'speed'; rate: number },
): Promise<Blob>
```
- 解码用 `AudioContext.decodeAudioData`（复用 `audioExtract` 的 PCM16 WAV 编码逻辑）；
- trim：取 `AudioBuffer` 切片；speed：按 `1/rate` 重采样（音高变，见 §0）；
- 输出 WAV（复用现有 WAV 编码，不新写）。

---

## 2. 落节点（复用 `saveExtractedAudio` 的简化版）

新增 `canvas/transform/applyTransform.ts`：
- 输入：源节点（image/audio）+ 变换结果 blob；
- 上传（`uploadImage`/`uploadAudio`）→ 拿新 asset → `insertLibraryAssets` 或等价入口落新节点；
- 位置摆源节点右侧，标题加变换后缀（如「旋转 · 原标题」）。

> 若复用现有 `saveExtractedAudio` 太耦合，则写一个精简版（claim 后直接 upload + insert，
> 不做异步 guard，因为本地变换是同步的）。

---

## 3. 客户端契约

- `Toolbar.tsx`：图片节点加「旋转」「镜像」入口；音频节点加「裁剪」「变速」入口。
  - 旋转/镜像：直接执行（旋转每次 +90°，镜像弹选择 h/v 或直接轮流）；
  - 裁剪/变速：打开 `AudioTransformDialog`（起止时间 / 倍速）。
- 新组件 `canvas/transform/AudioTransformDialog.tsx` + `.css`：音频裁剪/变速参数输入 + 预览说明 +「应用」。
- `api/client.ts`：复用 `uploadImage` / `uploadAudio`，不新增端点。

---

## 4. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/client/src/canvas/transform/transformImage.ts` | 客户端（新建） |
| `apps/client/src/canvas/transform/transformAudio.ts` | 客户端（新建） |
| `apps/client/src/canvas/transform/transformImage.test.ts` | 客户端（新建） |
| `apps/client/src/canvas/transform/transformAudio.test.ts` | 客户端（新建） |
| `apps/client/src/canvas/transform/applyTransform.ts` | 客户端（新建） |
| `apps/client/src/canvas/transform/AudioTransformDialog.tsx` + `.css` | 客户端（新建） |
| `apps/client/src/canvas/Toolbar.tsx` | 客户端（加算子入口） |

**不碰**：服务端任何文件、`generate.py`、`operators.py`、`models.py`。

---

## 5. 验收

```bash
cd apps/client && pnpm vitest run src/canvas/transform
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 6. 边界

1. 变速音高会变（重采样近似），保持音高变速留后续（FFmpeg atempo / soundtouch）。
2. 只支持图片/音频节点（视频裁剪/旋转不在此卡）。
3. 本地变换不扣积分，与付费模型算子（高清/多角度/变体）明确分开。
