# R60 · 视频剪辑（FilmCraft 快捷剪辑）契约

> 配合「视频工作台」（FilmCraft）做基础剪辑：在画布的视频节点上做**快捷剪辑**——拖选入点/出点，
> 用 FFmpeg 无损截取（`-c copy`）生成新视频，回存为素材/新视频节点。对标 LibTV 的
> `videoClipBar`（剪辑条：移动选区 / 设入点出点 / 确认剪辑 / 编码中）。
> 纯工程、可验证（系统已有 FFmpeg 8.1.3）。

---

## 0. 语义决策

1. **裁剪是服务端 FFmpeg 无损截取**（`-c copy`，不重编码）：前端 `<video>` 无法精确截流，
   重录会二次编码损失质量。
2. **输出是新视频素材**（不覆盖源），回存走既有 `Asset` 落库（与 `upload_video` 同源语义）。
3. **入点/出点是源视频时间轴的秒数**（`start < end`），由前端剪辑条给出。

---

## 1. 后端契约

### `POST /api/assets/{asset_id}/clip`（`routers/upload.py` 或 `library.py` 新增）

- 源 `asset` 必须是 `video` 且 owner/admin；不存在或非视频 404/400。
- body `{ start: float, end: float }`（秒），`0 <= start < end`，`end - start <= 300`（最长 5 分钟）。
- 执行 `ffmpeg -ss {start} -to {end} -i {input} -c copy -y {output}`；非零退出码 → 400（不落库、不残留）。
- 成功后 `promote_temp` → 新 `Asset(video)`，返回 `{ asset_id, kind, mime, bytes, filename }`。
- FFmpeg 缺失（环境无 `ffmpeg` 可执行）→ 503 `ffmpeg_unavailable`。

### 部署：`apps/server/Dockerfile` 加 ffmpeg

`python:3.12-slim` 需 `apt-get install -y ffmpeg`（`-c copy` 无损流复制无需 libx264）。

---

## 2. 客户端契约

- `api/client.ts`：`clipVideoAsset(assetId, start, end)`。
- `VideoClipAction`（视频节点入口，仿 `AudioExtractAction`）+ `VideoClipDialog`：
  - 播放 `<video>` 预览（`fetchAssetBlob` objectURL）；
  - 剪辑条：入点/出点滑块（默认全片），「确认剪辑」→ 调 `clipVideoAsset` → 插入新视频节点。
  - 资格判定同音频提取（video + 有产物 + idle/succeeded + 无 task）。

---

## 3. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/routers/upload.py`（或 library.py） | 服务端（clip 端点） |
| `apps/server/app/schemas.py` | 服务端（ClipIn） |
| `apps/server/Dockerfile` | 服务端（ffmpeg） |
| `apps/server/tests/test_video_clip.py` | 服务端（新建） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/canvas/video-clip/` | 客户端（新建 VideoClipAction + Dialog + 逻辑） |
| `apps/client/src/canvas/nodes/VideoNode.tsx` | 客户端（挂入口） |

**不碰**：`generate.py` 入队、`canvas.py` 归属、`_owned_canvas`。

---

## 4. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_video_clip.py -q
npm run typecheck && npm run lint && npm run test && npm run build
# 手动：docker build 验证 ffmpeg 已装
```

---

## 5. 边界

1. 只做**无损截取**（`-c copy`），不做转码/变速/滤镜/拼接（依赖 FFmpeg 复杂滤镜或模型）。
2. 最长 5 分钟、最短 >0；不做整数秒吸附/循环播放（后续视觉优化）。
3. 智能剪辑（`video-clip` 节点的 4 种 mode）依赖模型，不在本卡范围。
