# R72 · 图片 AI 描述（image describe / 图生文）契约

> 用 vision 文本模型（`supports_image_input=True` 的 text 模型，如商汤
> `sensenova-6.8-flash-lite`）读一张图片，生成中文画面描述，用于反推 prompt、
> 图生图参考、分镜描述。当前供应商已实测支持 OpenAI `image_url` 图生文。

---

## 0. 语义决策

1. **同步 vision 调用**（复用 `prompt.py` 的 `_generate_text` 链路，`reference_images` 传图）。
2. **默认选第一个启用的 vision 模型**（`kind=text` 且 `supports_image_input=True`）。
3. **只输出画面描述**（system 约束：主体/场景/光线/风格/镜头，中文，不解释）。

---

## 1. 后端契约

### `POST /api/prompt/describe-image`（`routers/prompt.py` 新增）

- 登录。body `{ asset_id: str }`。
- 校验 asset 存在、属于当前用户、是图片、文件在磁盘 → 读 bytes。
- system：
  `你是图像描述助手。详细描述这张图片的画面内容：主体、动作、场景、光线、风格、镜头。用中文，只输出描述，不要解释。`
- 成功返回 `{ description: str }`；无 vision 模型 400、上游失败 502。

---

## 2. 客户端契约

- `api/client.ts` 加 `describeImage(assetId)`。
- `ImageNode` 加「AI 描述」入口（`ImageDescribeAction` + 弹窗）：
  调用 `describeImage` → 展示描述（可复制、可「用作提示词」回填到某 text/image 节点的 prompt）。

---

## 3. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/routers/prompt.py` | 服务端 |
| `apps/server/app/schemas.py` | 服务端（DescribeImageIn/Out） |
| `apps/server/tests/test_prompt_optimize.py`（或新 test_describe_image.py） | 服务端 |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/canvas/describe/`（新） | 客户端 |
| `apps/client/src/canvas/nodes/ImageNode.tsx` | 客户端 |

**不碰**：`generate.py`、`worker.py`、`admin_agent.py`。

---

## 4. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_describe_image.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 5. 边界

1. 只做图生文描述；不做视频逐帧拉片（后续）。
2. 描述结果只展示/复制，不自动生成图片。
3. vision 模型按 `supports_image_input` 选，缺则 400 提示「没有启用的视觉模型」。
