# R68 · 图片标注（image annotate）契约

> 对标 LibTV `image-tool:annotate`（图片编辑器画笔标注）。图片节点上画笔涂抹（箭头/圈选/文字），
> 合并到图片生成新图片节点。纯前端、无后端改动。

---

## 0. 语义决策

1. **标注 = 自由画笔涂抹**（Canvas 连续路径），单色 + 可调笔宽；不做文字/形状/智能识别。
2. **保存 = 画笔图层合并到原图** → PNG → 上传 → 新图片节点（复用 R63 的 `applyImageCrop` 流程）。
3. 资格判定复用 R13 口径：image + 有产物 + idle/succeeded + 无 task。

---

## 1. 客户端契约

- `apps/client/src/canvas/annotate/annotate.ts`：
  - `drawStroke(ctx, points, color, width)`（纯函数，画一条折线 stroke）
  - `composeAnnotatedBlob(source: Blob, strokes, color, width)`（原图 + 画笔图层 → PNG）
- `apps/client/src/canvas/annotate/ImageAnnotateAction.tsx` + `ImageAnnotateDialog.tsx`：
  - 图片预览 + 画笔涂抹（pointer 事件）+ 颜色/笔宽选择 + 保存。
- `applyTransform.ts` 加 `applyImageAnnotate(source, blob, label)`（复用 upload→insert 流程）。
- `ImageNode.tsx` 挂入口。

---

## 2. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/client/src/canvas/annotate/` | 客户端（新建） |
| `apps/client/src/canvas/transform/applyTransform.ts` | 客户端 |
| `apps/client/src/canvas/nodes/ImageNode.tsx` | 客户端 |

**不碰**：服务端、`transformImage.ts`、`image-crop/`。

---

## 3. 验收

```bash
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 4. 边界

1. 只做画笔涂抹（单色折线），不做文字/形状/撤销/图层（后续）。
2. 输出 PNG（与 R63 一致）。
3. 不依赖模型；`image-tool:erase/repaint` 等智能编辑不在本卡。
