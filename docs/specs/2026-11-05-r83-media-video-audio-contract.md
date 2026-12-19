# R83 依赖模型能力 · 第二批：视频编辑 + 人声分离

> 依赖：R82 图片编辑（LiblibAI 适配器 + `/api/media/*` 模式）、供应商适配器体系、素材库。

## 目标

补齐「依赖模型能力」的第二批：视频编辑（增强/去字幕/抠图）+ 人声分离（人声/伴奏/音效）。
按 R82 的 LiblibAI 适配器 + `/api/media/*` 同步能力模式接入，镜像里的模型：
`volcano-video-upscaler`（增强）、`volcano-subtitle-eraser`（去字幕）、`volcano-portrait-matting`（抠图）、
`BS-Roformer`（人声分离，`taskType: vocal_split`）。

## 语义决策

1. **适配器扩展**（`providers/liblibai.py`）：
   - `edit_video(operation, video, **params) -> GenResult`：`video_enhance`/`subtitle_erase`/`video_matting`，
     任务接口提交+轮询（`timeout=600`），返回视频字节（mime video/mp4）。
   - `separate_audio(audio) -> GenResult`：`taskType="vocal_split"`，返回 `GenResult.stems`（R83 新增字段，
     多轨 `[(名, 音频字节), …]`，名序 vocals/background/sfx）。
   - 把 R82 的 `_task_edit`/`_poll_image` 泛化成 `_submit_task` + `_poll(task_id, parser, timeout)`，
     三个 parser（`_parse_image`/`_parse_video`/`_parse_stems`）各自多路径兜底。
2. **端点**（`routers/media.py`，同步能力，不扣积分、不入队）：
   - `POST /api/media/video/{id}/edit`，body `{operation}` → 新视频 `Asset`。
   - `POST /api/media/audio/{id}/separate` → 每轨一个新音频 `Asset`，返回 `MediaSeparateOut{stems}`。
3. **客户端**：
   - `client.ts`：`mediaEditVideo`、`mediaSeparateAudio`（超时 600s，视频任务最长 600s）。
   - `canvas/media-edit/nodeContext.ts`：把宫格切分的源节点上下文泛化到任意 kind（image/video/audio），
     供 R82/R83 复用（`readMediaNodeContext`/`isMediaNodeContextLive`）。
   - `canvas/video-edit/`：`videoEdit.ts` + `VideoEditAction/Dialog`（3 个操作），注册到 `VideoNode.tsx`。
   - `canvas/audio-separate/`：`audioSeparate.ts` + `AudioSeparateAction/Dialog`（一次插入多轨），注册到 `AudioNode.tsx`。

## ⚠️ 镜像对齐边界（同 R82）

镜像只含前端 JS，无精确请求/响应体与鉴权细节。视频/人声的 payload 与解析按镜像推导 + 多路径兜底，
真 Key 联调需按实际响应微调 `_video_payload`/`_parse_video`/`_parse_stems`（契约文档已标注）。

## 文件清单

- 改 `apps/server/app/providers/base.py`（`GenResult.stems`）。
- 改 `apps/server/app/providers/liblibai.py`（`edit_video`/`separate_audio` + 泛化任务轮询）。
- 改 `apps/server/app/schemas.py`（`MediaStemOut`/`MediaSeparateOut`）。
- 改 `apps/server/app/routers/media.py`（视频编辑 + 人声分离端点）。
- 改 `apps/server/tests/test_media.py`（+5 例，共 12）。
- 改 `apps/client/src/api/client.ts`（`mediaEditVideo`/`mediaSeparateAudio`）。
- 新 `apps/client/src/canvas/media-edit/nodeContext.ts`。
- 新 `apps/client/src/canvas/video-edit/`（4 文件）+ `apps/client/src/canvas/audio-separate/`（4 文件）。
- 改 `apps/client/src/canvas/nodes/VideoNode.tsx`、`AudioNode.tsx`。

## 门禁

typecheck / lint / build，服务端 pytest + 客户端 vitest，全 exit 0。
