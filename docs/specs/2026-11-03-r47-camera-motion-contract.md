# R47 · 视频运镜（camera-motion）契约

> 对标 LibTV `/api/video-control/camera-motion/*`。短剧的镜头语言核心：给视频节点选一个
> 运镜（推近/拉远/环绕…），生成时拼进提示词。纯前端、不依赖服务端、不改节点参数白名单。

---

## 0. 语义决策

1. **运镜是提示词片段，不新增节点参数**：选运镜 → 把运镜描述**追加到 prompt 文本**，
   用户可见、可编辑。不碰 `EDITABLE_PARAMS` 白名单、不改服务端。
2. **只对视频通道生效**：`modelChannel(data.kind) === 'video'` 时才显示运镜下拉。
3. **运镜可选**：不选运镜 = 不追加，生成行为与现在完全一致。

---

## 1. 运镜预设（`canvas/nodes/cameraMotions.ts`，新建，纯常量）

```ts
export interface CameraMotion {
  id: string
  label: string        // 中文名，如「推近」
  hint: string         // 提示词片段，如「镜头缓慢推近，聚焦主体」
}

export const CAMERA_MOTIONS: readonly CameraMotion[]
```

内置 10 个：推近、拉远、左摇、右摇、上摇、下摇、跟随、环绕、升降、手持。

---

## 2. PromptPanel 改动

- 视频通道：模型选择下方加「运镜」下拉（`<select>`，首项「无运镜」）。
- 选中运镜 → 把 `hint` 追加到 prompt 输入框末尾（`setText(t => (t.trim() ? t + '，' : '') + hint)`），
  并置空下拉（一次性插入，不维持选中态，避免重复追加）。
- 生成逻辑不变（prompt 已含运镜描述）。

---

## 3. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/client/src/canvas/nodes/cameraMotions.ts` | 客户端（新建） |
| `apps/client/src/canvas/nodes/cameraMotions.test.ts` | 客户端（新建，可选） |
| `apps/client/src/canvas/nodes/PromptPanel.tsx` | 客户端（运镜下拉） |

**不碰**：服务端、`store/canvas.ts`、`EDITABLE_PARAMS`。

---

## 4. 验收

```bash
cd apps/client && pnpm vitest run src/canvas/nodes/cameraMotions
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 5. 边界

1. 运镜是提示词片段（依赖模型理解），不做真机位参数（依赖供应商 camera-motion 参数，后续）。
2. 一次性插入、不持久化独立字段；用户可手动编辑 prompt 里的运镜描述。
3. 只做视频通道，图片/音频不加。
