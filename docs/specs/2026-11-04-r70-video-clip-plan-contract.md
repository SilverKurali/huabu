# R70 · 智能剪辑（video.clip 自由剪辑）契约

> 对标 LibTV `video-clip` 节点的 default「自由剪辑」模式：用户「添加视频 + 描述想剪成什么效果」，
> 文本模型把描述转成**剪辑方案（片段起止点）**，交给 R60 的 FFmpeg 截取执行。
> 这是第二个「依赖模型」能力，text 模型已接入。

---

## 0. 语义决策

1. **AI 只负责「理解意图 → 生成片段方案」**，实际截取复用 R60 的 FFmpeg（`-c copy`）。
2. **方案是 JSON 片段列表** `[{ start, end, note }]`（秒，升序，在 [0, duration] 内），text 模型输出，后端解析校验。
3. **多片段先做单选**：AI 生成多个候选片段，前端列表展示 + 应用其中一个到选区；多段拼接后续。

---

## 1. 后端契约

### `POST /api/prompt/clip-plan`（`routers/prompt.py` 新增）

- 登录。body `{ prompt: str(≤2000), duration: float }`。
- text 模型理解 → 输出 JSON `{"segments":[{"start":1.5,"end":4.2,"note":"…"},…]}`；
  解析失败 / 片段非法（start>=end / 越界 / 空）→ 502/400 稳定码。
- 成功返回 `{ segments: [{start,end,note}] }`（clamp 到 [0, duration]）。

---

## 2. 客户端契约

- `api/client.ts` 加 `planClip(prompt, duration)`。
- `VideoClipDialog` 加「AI 剪辑」区：描述输入 + 「生成方案」按钮 → 方案片段列表
  （点选应用到入点/出点选区）。复用现有选区拖拽/确认。

---

## 3. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/routers/prompt.py` | 服务端 |
| `apps/server/app/schemas.py` | 服务端（ClipPlanIn/Out） |
| `apps/server/tests/test_prompt_optimize.py`（或新 test_clip_plan.py） | 服务端 |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/canvas/video-clip/VideoClipDialog.tsx` | 客户端 |

**不碰**：`generate.py` 入队、`worker.py`、FFmpeg clip 端点（R60 已就绪）。

---

## 4. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_clip_plan.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 5. 边界

1. 只做「自由剪辑」的默认模式；讲解视频/批量广告/素材混剪依赖 TTS/视频生成，后续。
2. 多片段先单选（应用一个到选区），多段拼接后续。
3. AI 方案只建议，不自动截取（用户确认后走 R60 clip）。
