# R82 依赖模型能力 · 第一批：图片编辑（去背景/抠图/擦除/重绘/扩图/补光/高清放大）

> 依赖：R69–R72 的同步能力端点模式（`routers/prompt.py`）、供应商适配器体系（`providers/`）、素材库（`Asset`/`upload`）。

## 目标

补齐「依赖模型能力」的第一批：图片编辑（image→image）6 个能力，服务端按 LiblibAI 接口实现，客户端挂在图片节点上。视频（增强/去字幕/补光/抠图）与人声分离按同一模式在后续批次接入。

## 语义决策

1. **新供应商适配器** `providers/liblibai.py`（`adapter="liblibai"`，Key 后台配置）：
   - 网关推理（同步，返回图片字节）`POST {bridge}/gateway/{api}/inference`：
     - `remove_background` → `remove-background-api`，`matting` → `segment-anything-api`，
       `erase` → `remove-object-api`，`redraw` → `remove-object-api-ldm`。
   - 任务接口（提交+轮询）`POST /api/task/generation/create` + `GET /api/task/generation/progress`：
     - `upscale` → `topaz-image-upscaler`，`relight` → `nebula-ultra`（scene=light-control），
       `outpaint` → `nebula-core`（scene=expand-image）。
   - `bridge` 宿主由 `settings.liblibai_bridge_url`（由运营方按需在环境变量/配置中指定），
     `api` 宿主由 `Provider.base_url`（后台配置，例如 `https://api.liblib.tv`）。
2. **端点**（新 `routers/media.py`，同步能力，不扣积分、不入队，对齐 `prompt.py`）：
   - `POST /api/media/image/{asset_id}/edit`，body `{operation, scale?, width?, height?, prompt?}`。
   - 流程：校验属主 → 读图 → 解析 `adapter=="liblibai"` 的启用供应商 + `keypool.pick_key` →
     `LiblibaiProvider.edit_image` → `save_asset` 落新 `Asset(kind=image)` → 返回 `MediaEditOut`。
   - 上游失败经 `_SAFE_UPSTREAM_CODES` 白名单映射，不透传上游原文；未知码归 `media_upstream_error`。
3. **客户端**（图片节点）：
   - `client.ts` 加 `mediaEditImage(assetId, operation, params)`（超时 360s，任务类操作最长 300s）。
   - `canvas/image-edit/imageEdit.ts`：`canImageEdit` 闸门（复用宫格切分口径）+ `saveImageEdit`
     编排（复用 `readGridSplitContext`/`isGridSplitContextLive` + `validateAssets` + `listModels`
     + `insertLibraryAssets`）。
   - `ImageEditAction.tsx` + `ImageEditDialog.tsx`：7 个操作按钮，选一个 → 服务端处理 →
     保存为新图片节点。注册到 `nodes/ImageNode.tsx`。
4. **模型归类**：媒体编辑**不**走 `Model.kind`（那是「生成」归类），按 `Provider.adapter=="liblibai"` 解析；
   镜像里的模型名是适配器内部参数，不在 `models` 表上架。

## ⚠️ 镜像对齐边界（重要）

早期接口推导仅基于公开前端协议形状（端点名 + 模型名 + 参数形状），**无服务端源码、无 Key、无精确请求/响应体**。
本批按镜像推导实现，响应解析做了多路径兜底；下列字段标注「待真 Key 联调确认」：
任务接口的请求体 `{provider, model, taskType, params, requestId}` 精确字段、`progress` 响应结构、
网关 `inference` 的请求/响应体、鉴权头（当前用 `Authorization: Bearer`）。真 Key 联调时按实际微调
`providers/liblibai.py` 的 `_task_payload`/`_parse_image`。

## 文件清单

- 新 `apps/server/app/providers/liblibai.py`；改 `providers/base.py`（`ADAPTERS` + `build_provider`）。
- 改 `apps/server/app/config.py`（`liblibai_bridge_url`）。
- 改 `apps/server/app/schemas.py`（`MediaEditIn`/`MediaEditOut`）。
- 新 `apps/server/app/routers/media.py`；改 `app/main.py`（挂载）。
- 新 `apps/server/tests/test_media.py`（7 例）。
- 改 `apps/client/src/api/client.ts`（`mediaEditImage`）。
- 新 `apps/client/src/canvas/image-edit/`（`imageEdit.ts`、`ImageEditAction.tsx`、`ImageEditDialog.tsx`、
  `ImageEditDialog.css`、`imageEdit.test.ts`）。
- 改 `apps/client/src/canvas/nodes/ImageNode.tsx`（挂 `ImageEditAction`）。

## 门禁

typecheck / lint / build，服务端 pytest + 客户端 vitest，全 exit 0。
