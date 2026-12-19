# R63 · 图片裁剪（image crop）契约

> 对标 LibTV `image-tool:crop` 算子。图片节点上框选矩形区域，前端 Canvas 裁剪成新图片，
> 回存为新图片节点（与 R60 视频裁剪对称，补齐图片的裁剪能力）。纯前端、无后端改动。

---

## 0. 语义决策

1. **裁剪是前端 Canvas**（`drawImage` 截指定矩形 + `toBlob` PNG）：图片浏览器可精确处理，
   无需服务端 FFmpeg/PIL 依赖；复用 R43 变换的 `applyImageTransform` 流程。
2. **输出是新图片素材**（不覆盖源），复用 R13/R43 的 `upload → validateAssets → insertLibraryAssets` 单事务。
3. **选区是图片像素坐标的矩形**（`{x, y, w, h}`），由弹窗框选（拖拽矩形）。

---

## 1. 客户端契约

- `transformImage.ts` 加 `cropImageBlob(blob, rect)`：Canvas 裁剪 → PNG blob。
- `applyTransform.ts` 加 `applyImageCrop(source, rect, label)`：复用 `applyImageTransform`。
- 新建 `apps/client/src/canvas/image-crop/`：`ImageCropAction`（图片节点入口，仿 `GridSplitAction`）
  + `ImageCropDialog`（图片预览 + 拖拽框选 + 确认裁剪）。
- `ImageNode.tsx` 挂入口。

资格判定复用 R13 口径：image + 有产物 + idle/succeeded + 无 task。

---

## 2. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/client/src/canvas/transform/transformImage.ts` | 客户端 |
| `apps/client/src/canvas/transform/applyTransform.ts` | 客户端 |
| `apps/client/src/canvas/image-crop/` | 客户端（新建） |
| `apps/client/src/canvas/nodes/ImageNode.tsx` | 客户端 |

**不碰**：服务端、`canvas.py`、`VideoNode.tsx`。

---

## 3. 验收

```bash
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 4. 边界

1. 只做矩形裁剪，不做自由多边形/旋转裁剪。
2. 输出 PNG（与 R43 一致），不做格式保持。
3. 不依赖模型；`image-tool:erase/repaint/outpaint/removeBg` 等智能编辑不在本卡。
