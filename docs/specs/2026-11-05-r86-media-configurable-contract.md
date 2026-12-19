# R86 媒体编辑能力配置化 · 去 liblibai 硬编码

> 依赖：R82/R83 媒体编辑能力（`providers/liblibai.py` + `routers/media.py`）、供应商体系（Provider/ProviderKey/Model）。

## 目标

把 9 个媒体编辑能力（图片 7 + 视频 3 + 人声 1，共 11 个操作）从「硬编码
`adapter=="liblibai"` + 适配器内写死模型名/端点」改成**数据驱动**：每个操作 =
后台一条 `Model` 行，media 端点按操作从库解析供应商 / 上游模型名（`prompt.py`
的 `_provider_for` 样板）。用户之后拿到能出这些能力的供应商（中转或直连）时，
后台加一条即可用，无需改代码。

## 语义决策

1. **数据模型**：
   - `Model.media_operation: String(32) nullable`：NULL = 普通生成模型（行为不变）；
     非空 = 媒体编辑能力行，`id`=上游模型名，`kind`=输入媒体类型，`provider_id`=供应商。
   - `Provider.bridge_url: String(255) nullable`：媒体编辑网关推理域名（空回退
     `settings.liblibai_bridge_url`）。
2. **共享操作白名单** `schemas.MEDIA_OPERATIONS`（op → kind，11 项）是唯一事实来源，
   media.py 端点校验与后台模型校验共用。
3. **`routers/media.py`**：`_liblibai_provider()` → `_resolve_media_provider(session, operation)`：
   - 查 `Model.media_operation == operation` 且 enabled → 无则 `400 media_not_configured`；
   - 复用 `prompt._provider_for`（provider_id → Provider → pick_key → build_provider）；
   - 非媒体适配器（`media_capable` 缺失）→ `400 media_adapter_unsupported`；
   - 有 `bridge_url` 的适配器按供应商覆盖 bridge 域名；
   - 调 `edit_image/edit_video/separate_audio` 时把 `model.id`（上游模型名）透传进去。
4. **`providers/liblibai.py`**：`edit_image/edit_video/separate_audio` 增加 `model` 形参，
   替换 `_VIDEO_MODELS[op]` / `_SEPARATE_MODEL` / `_task_payload` 里写死的模型名（空则回退内置默认，
   向后兼容）；加类属性 `media_capable = True`。
5. **`providers/base.py`**：`Provider` Protocol 补 `edit_image/edit_video/separate_audio` 声明。
6. **`routers/generate.py` `list_models`**：加 `media_operation IS NULL`，媒体能力行不进生成模型目录。
7. **后台**：`admin_providers.py` 模型入参加 `media_operation`（白名单校验）、供应商入参加 `bridge_url`；
   `Providers.tsx` adapter 下拉暴露 `liblibai`（并补齐 minimax/dashscope/volcengine）+ `bridge_url` 字段；
   `Models.tsx` 新模型表单加「媒体操作」下拉 + 列表给媒体行加徽标；`platforms.py` 加 liblibai 模板。

## ⚠️ 边界（写进契约）

- 端点形状与 payload 仍是 `liblibai` 适配器的协议（去背景/抠图/擦除/重绘走 `/gateway/*/inference`，
  其余走 `/api/task/generation/*`）。换不同协议的上游 = 新增一个 adapter，不是本项。
- 这 11 个专用能力需要「媒体类上游」；`chat_completions`/`sapiens` 等做不了，配置它们不会解锁
  这些能力（media 会报 `media_adapter_unsupported`）。
- 模型名 / base_url / bridge_url / Key 已全部后台可配；`provider`/`scene`/`taskType` 等 payload 常量
  仍是适配器协议默认，如需改需改适配器。

## 文件清单

- 改 `apps/server/app/models.py`（Model.media_operation + Provider.bridge_url）。
- 改 `apps/server/app/migrate.py`（V_NEXT_COLUMNS）、`tests/test_migrate.py`、`tests/test_queue_migrate.py`。
- 改 `apps/server/app/schemas.py`（MEDIA_OPERATIONS + ModelOut.media_operation）。
- 改 `apps/server/app/providers/liblibai.py`、`providers/base.py`。
- 改 `apps/server/app/routers/media.py`、`routers/generate.py`、`routers/admin_providers.py`、`app/platforms.py`。
- 改 `apps/server/tests/test_media.py`（重写为数据驱动用例）。
- 改 `apps/admin/src/api.ts`、`pages/Providers.tsx`、`pages/Models.tsx`。

## 门禁

typecheck / lint / build，服务端 pytest + 客户端 vitest，全 exit 0。
