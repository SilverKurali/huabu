# R90 · 模型生成参数可调（比例 / 分辨率 / 时长）+ 后台自动匹配能力

日期：2026-11-05
关联：R86（媒体能力配置化）、R82/R83（媒体编辑）、队列契约（2026-10-31）

## 0. 用户诉求

1. 「图片比例应该是用户可调，然后分辨率是可以调的。再然后就是视频的比例，还有分辨率，还有秒数，都应该是用户可调」——此前节点上只有一段静态文案（`PRESETS`），真正发给上游的 size 写死 `1024x1024`，视频时长恒为上游默认。
2. 「每添加一个新的供应商呢，还有一个新的模型。就去后台自动匹配一下……它是支持怎样的秒数，怎样的分辨率，怎样的比例。还有图片也是。」——新建模型行时自动填能力表，不用管理员手查文档。

## 1. 数据模型

`Model` 加列 `supported_params JSON NULL`：

```json
{"ratios": ["16:9", "9:16"], "resolutions": [480, 720, 1080], "durations": [5, 10]}
```

- 空（NULL / `{}`）= 未声明：客户端回落通用兜底档，**不阻塞生成**。
- 迁移四件套：`models.py` + `migrate.py V_NEXT_COLUMNS` + `test_migrate.py EXPECTED_NEW_COLUMNS` + `test_queue_migrate.py` additions 集合。
- 白名单键只有 `ratios/resolutions/durations`，每键 ≤ 32 项（`admin.py::_validate_supported_params`）。

## 2. 自动匹配（诚实边界）

上游 `/models` 端点**只回模型 ID，不回能力清单**；「自动匹配」= `model_catalog.guess_capabilities(model_id, kind)` 按命名约定 + 已知系列覆盖表（来自各家公开文档与项目内适配器注释）：

- 图片：`IMAGE_RATIOS`（含 2:3 定妆照竖构图档）+ `IMAGE_RESOLUTIONS`，`durations` 恒空。
- 视频：`VIDEO_RATIOS` + `VIDEO_RESOLUTIONS` + `[5, 10]` 秒；系列覆盖：`agnes-video*` → `[4, 8, 12]`（官方 seconds 4-12）、`veo*` → `[4, 6, 8]`、`wan2*` → `[5]`。
- 其它 kind 返回 `{}`（文本/音频的参数走 voice 等别的字段）。

匹配是**初始建议**：`POST /api/admin/models`、`POST /api/admin/models/bulk` 在请求未显式传 `supported_params` 时自动填充；`GET …/available-models`（后台「从供应商导入」）对每个候选也返回匹配结果。管理员可在模型抽屉里改（PUT，逗号分隔文本），猜错不影响运行。

## 3. size / duration 约定（全链路统一）

| | 分辨率语义 | size 例子 | 换算 |
|---|---|---|---|
| 图片 | **长边**像素 | 1:1 + 1024 → `1024x1024`；16:9 + 1024 → `1024x576` | 客户端 `computeImageSize`，边长 8 对齐 |
| 视频 | **高度**像素（720 = 720P） | 16:9 + 720 → `1280x720` | 客户端 `computeVideoSize`，偶数对齐（yuv420） |

服务端链路：

- `GenerateIn` 加 `duration: int = 0`（0..120，0 = 未指定）；`size` 沿用。
- `generate` 路由：视频模型收到 schema 默认 `1024x1024`（图片档）时**归一为空串**再冻结进 task params——不把图片档塞给视频上游；图片模型不变。`_params_with_submission` 恒写 `duration` 键（0 = 未指定），节点快照结构稳定。
- `SubmitRequest` 加 `duration: int = 0`；worker `_build_submit_request` / video 分支透传。
- `Provider.generate_video` 协议签名加 `size: str = ""`、`duration: int = 0`（三个 stub 同步改签名但忽略）。

适配器各自换算：

- **agnes**：WxH → 高度档 `720P/1080P`；duration 钳进官方 4-12 秒，未指定 5。
- **minimax**：`duration > 0` 才传 `duration` 字段（协议字段名以官方为准，宁缺勿错）。
- **volcengine**：`size_to_ratio`（WxH → `16:9` 等，公共 helper 在 `providers/base.py`）+ `duration > 0` 才传。

## 4. 客户端（PromptPanel）

- 删掉 image/video/character 的静态 `PRESETS` 文案，换成 `Select` 控件组（`data-testid="gen-ratio"/"gen-resolution"/"gen-duration"`）：
  - 图片通道：比例 + 分辨率；视频通道：比例 + 分辨率 + 时长（模型没声明时长档则不显示时长控件）。
  - 选项优先取所选模型 `supported_params`，缺省用 `FALLBACK_PARAMS`（与服务端 guess 的默认集合一致）。
- 选择持久化进 `CanvasNodeData.ratio/resolution/duration`（新增三字段，`nodeDataToDto` 带进 params 上传）；**未交互的参数不写回**（避免空写快照），发送时用当前档位表第一档兜底。
- 模型切换后档位越界自动归位第一档（与音色重置同款 effect）。
- `generate()` API 增加第 7 参 `duration`。
- 其余节点品类（audio/text/transcribe/edit/script/director）保留原静态文案。

## 5. admin 后台

- 模型列表加「生成参数」列（摘要 + Tooltip 全档）；`_model_row` 顺带补上 R86 漏传的 `media_operation`。
- 「从供应商导入」候选表加「能力匹配」列。
- 模型抽屉加「生成参数（R90）」区：比例/分辨率/时长三段逗号分隔文本；diff/PUT 一次提交（沿用 A15 防线）；分辨率/时长非法输入在发送前拦截。

## 6. 测试

- `tests/test_model_catalog.py`（新）：guess_capabilities 各 kind、系列覆盖、size_to_ratio。
- `tests/test_generate.py`：视频 size/duration 冻结 + 图片默认档归一；corrupt-params 断言补 `duration: 0`。
- `tests/test_admin_wallet.py`：创建自动填充、显式传入优先、PATCH 白名单校验。
- 迁移三件套同步 `models.supported_params`。
- 客户端 `PromptPanel.test.tsx`：三控件选项来源、兜底档、WxH 换算 + duration 传参、图片通道无时长控件、参数写回节点。`selectHelpers` 的无 testId 断言改为「第一个 combobox」（模型下拉恒为第一个）。

## 7. 边界与不做

- 自动匹配基于命名约定，**不是**对上游的实时探测——上游没有能力查询端点；匹配错了在后台改一行即可，客户端只把 supported_params 当选项列表。
- 音频/文本模型不进这套体系（voice / 模型自带参数）。
- 视频上游若拒绝某档位，按普通 provider_error 失败退款，不做档位自动降级。

## 8. 模型目录实时同步（追加，2026-11-06）

用户反馈：后台新增/禁用模型后，客户端节点下拉不更新。原有机制只有「手动一键刷新」拉目录。

方案（轮询 + 门闸，无后端改动）：

- `canvas store` 新增 `modelsFetchedAt`（上次成功拉取时间）与 `refreshModelsIfStale(maxAgeMs=15s)`：
  - 目录非空且新鲜 → 吃缓存；空目录一律算过期；**in-flight 去重**（`modelsRefreshInFlight`）让同一时刻挂载的多个面板共用一次请求（`loadModels` 的 seq 护栏只保证落地顺序，挡不住重复发请求）。
  - 四处「发布复核目录」的 `set({ models: validatedModels })` 同步写 `modelsFetchedAt`（发布 = 刚拉取过）。
- `TopBar`（全页唯一实例）挂 30s 轮询 + `visibilitychange`/`focus` 补拉（20s 门闸）：后台改动最迟 30 秒同步，切回窗口立即同步。
- 目录一换，订阅 `models` 的所有下拉重渲染；已下架/禁用的选择由 PromptPanel 既有 `stillValid` effect 重置为有效模型。

## 9. 画布 Agent 建节点白屏修复（追加，2026-11-06）

用户反馈：侧边 AI 搭建节点/工作流时页面崩溃，一个节点都没出来。

根因：`applyOperations` 的 `add_node` 把模型输出的 `kind`（unknown）未校验直接写进节点 `type`。模型编造「storyboard」/中文「图片」等未注册类型时 React Flow 抛错白屏；脏节点被自动保存后**每次刷新都再崩**。

修复（三层）：

1. `add_node` 前过 `isKnownKind` 白名单（`TITLES` 的 9 个键）；非法操作丢弃，同批合法节点照常落地。
2. 其余操作字段（`source/target/id/prompt/model_id/ids`）全部先验类型再用；`run.ids` 非数组按未给处理，不再 `.map` 抛 TypeError。
3. `loadFromServer` 过滤服务器上的存量脏 kind 节点 + 清理指向它们的悬空边——已中招的画布能重新打开。
