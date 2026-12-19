# R85 工作台更深集成 · 视频台导出格式选择 + GIF 回存

> 依赖：工作台集成层（`studios/`）、素材上传（`routers/upload.py`）、导出回存（`studios/integration.ts`）。

## 目标

把视频剪辑台（FilmCraft）的导出能力补完整：

1. **导出格式选择**：渲染导出从「只能 MP4（H.264）」放宽到 MP4 / MOV / GIF 三选一。
2. **GIF 回存**：GIF 导出此前会走错通道（`image/gif` 被塞进 `/api/upload/video`，服务端也不收 GIF），
   现在 GIF 正确回存为新图片素材。

## 语义决策

1. **服务端**（`routers/upload.py`）：
   - `IMAGE_TYPES` 加 `"image/gif": "gif"`；`sniff_image` 识别 `GIF87a` / `GIF89a` 两种签名；
     内容与声明不一致仍 400 `invalid_content`。体积上限沿用图片的 `MAX_IMAGE_MB = 10`。
2. **客户端回存**（`studios/integration.ts`）：
   - 去掉硬编码 `IMAGE_FORMATS = {png,jpg,jpeg,webp}`，改为按真实 MIME（`mediaKindOf`）路由：
     图片（含 gif/avif/tiff/bmp…）走图片上传，视频走视频上传。
3. **客户端宿主**（`studios/host/StudioHost.tsx`）：
   - 视频台渲染导出加「导出格式」下拉（MP4（H.264）/ MOV / GIF），默认 `h264` = 旧行为。
   - 值原样透传 `file.exportMedia` 的 `format`（桥接已按 `mov`/`gif`/其余→`mp4` 归一扩展名与 MIME），
     桥接层无需改动。
   - `runExport` 依赖数组补上 `exportFormat`（修掉闭包只读到初始值的问题）。

## 文件清单

- 改 `apps/server/app/routers/upload.py`。
- 改 `apps/server/tests/test_studio_uploads.py`（+2 例）。
- 改 `apps/client/src/studios/integration.ts`。
- 改 `apps/client/src/studios/host/StudioHost.tsx`。
- 改 `apps/client/src/studios/__tests__/integration.test.ts`（+1 例）、`host.test.tsx`（+1 例）。

## 边界

- GIF 走图片上限（10MB）：长动画 GIF 建议用 MP4，契约不为此单独放宽体积。
- MOV 回存本已可用（`video/quicktime` 在视频白名单内），本项补齐的是「可选格式」与「GIF 通道」。

## 门禁

typecheck / lint / build，服务端 pytest + 客户端 vitest，全 exit 0。
