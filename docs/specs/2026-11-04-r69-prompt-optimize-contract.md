# R69 · 提示词优化（prompt-optimization）契约

> 对标 LibTV `POST /api/task/prompt-optimization`。用户在 prompt 框输入简单描述，
> 用文本模型把它扩写成详细、画面感强的生成提示词。这是第一个「依赖模型」的能力，
> 供应商已接入（InternAI / 商汤 / Agnes 的 text 模型）。
> 同步轻量 LLM 调用，不入队、不扣创作积分。

---

## 0. 语义决策

1. **同步调用 text 模型**（复用 `admin_agent.py` 的 `_provider_for` 模式），不写入任务队列、不扣积分。
2. **默认选第一个启用的 text 模型**（按 sort 最小）；前端可传 `model_id` 指定。
3. **只输出优化后的提示词**（system 约束：不解释、不加前缀、保留原意图）。

---

## 1. 后端契约

### `POST /api/prompt/optimize`（`routers/generate.py` 或新 `prompt.py`）

- 登录。body `{ prompt: str(≤2000), model_id?: str }`。
- 选 text 模型（`model_id` 指定或默认第一个启用的 text 模型）→ `build_provider` → `generate_text`。
- 优化模板：
  `你是 AI 短剧/图像生成提示词优化师。把用户的简单描述扩写成详细、具体、画面感强的中文提示词，明确主体/动作/场景/光线/镜头/风格，保留原意图，只输出优化后的提示词。\n\n用户描述：{prompt}`
- 成功返回 `{ optimized: str }`；上游失败 502（稳定码，不透传原文）。

---

## 2. 客户端契约

- `api/client.ts` 加 `optimizePrompt(prompt, modelId?)`。
- `PromptPanel` 的 prompt 输入框旁加「✨ 优化」按钮：点击 → 调 `optimizePrompt` → 回填输入框；
  优化中显示「优化中…」，失败给提示。

---

## 3. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/routers/prompt.py`（新建，或 generate.py） | 服务端 |
| `apps/server/app/schemas.py` | 服务端（OptimizeIn/Out） |
| `apps/server/app/main.py` | 服务端（include） |
| `apps/server/tests/test_prompt_optimize.py` | 服务端（新建） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/canvas/nodes/PromptPanel.tsx` | 客户端 |

**不碰**：`generate.py` 入队、`worker.py`、`admin_agent.py`。

---

## 4. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_prompt_optimize.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 5. 边界

1. 只做提示词优化；不做智能剪辑/去背景等其它模型能力（后续逐个做）。
2. 同步调用有超时上限（provider 层 timeout=180s）；不写积分流水。
3. 优化结果只回填，不自动提交生成。
