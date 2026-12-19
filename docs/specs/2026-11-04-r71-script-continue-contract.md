# R71 · 剧本续写（script continue）契约

> 剧本节点（script）已有「AI 拆镜」（剧本→分镜），缺剧本正文本身的 AI 续写。
> 用户在剧本正文写了一段，点「AI 续写」，文本模型按已有风格/人物/节奏续写下一段，
> 回填（追加）到正文。纯 text、同步调用、不扣积分。

---

## 0. 语义决策

1. **续写 = 在已有剧本后追加下一段**（不回填覆盖，保留用户已写内容）。
2. **同步 text 调用**（复用 `prompt.py` 的 Provider 解析），不扣积分、不入队。
3. **只输出续写内容**（system 约束：不重复已有、不解释）。

---

## 1. 后端契约

### `POST /api/prompt/expand-script`（`routers/prompt.py` 新增）

- 登录。body `{ content: str(≤8000) }`（已有剧本正文）。
- system：
  `你是短剧编剧。根据用户已写的剧本，续写下一段剧情（1-2 场），保持风格、人物、节奏一致，推动情节。只输出续写的内容，不要重复已有内容，不要解释。`
- 成功返回 `{ continuation: str }`；上游失败 502 稳定码。

---

## 2. 客户端契约

- `api/client.ts` 加 `continueScript(content)`。
- `ScriptPanel` 的「剧本正文」textarea 旁加「AI 续写」按钮：
  调用 `continueScript(text)` → 把续写内容**追加**到正文（`updateNodeData` 写 `prompt`）；
  已有正文为空则提示先写一段。

---

## 3. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/routers/prompt.py` | 服务端 |
| `apps/server/app/schemas.py` | 服务端（ContinueScriptIn/Out） |
| `apps/server/tests/test_prompt_optimize.py`（或新 test_script_continue.py） | 服务端 |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/canvas/script/ScriptPanel.tsx` | 客户端 |

**不碰**：`generate.py`、`worker.py`、`AiStoryboardSplitter`、`planner`。

---

## 4. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_script_continue.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 5. 边界

1. 只做「续写」（追加），不做「改写/摘要/扩写当前段」（后续）。
2. 续写结果只回填，不自动拆镜、不自动生成图片。
3. 正文上限 8000 字（服务端校验）。
