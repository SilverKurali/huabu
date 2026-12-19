# R22 成片批量导出（ZIP）契约（主会话冻结，子代理只读）

基线：`bae66f7`（分支 `codex/canvas-flow-reliability`）。本文件是**唯一接口事实源**。

## 0. 为什么做这个

画布已经能产图片 / 视频 / 音频，剧本→分镜→配音→字幕→合片整条链也在（R6–R21），
但**用户拿不走**：每个节点只有自己的「下载」按钮，一次只能存一个文件。
要交给客户、上传平台、存档，就得一个个点。backlog B6 记的就是这条：
「合集/ZIP 导出、按剧集结账」——本轮做前半句。

不做"按剧集结账"（那是计费改动，需要真实账单口径）。

## 1. 文件所有权（写者唯一）

| 写者 | 文件 |
|---|---|
| 主会话 | 本契约、`docs/**`、`PROGRESS.md`、`apps/server/app/main.py`、`apps/client/src/api/client.ts`、`apps/client/src/canvas/Toolbar.tsx`、`Toolbar.test.tsx`、最终门禁 |
| 子代理 `export-server` | `apps/server/app/routers/export.py`、`apps/server/tests/test_export_zip.py` |
| 子代理 `export-client` | `apps/client/src/canvas/export/exportZip.ts`、`exportZip.test.ts`、`ExportAction.tsx`、`ExportAction.test.tsx` |

## 2. 服务端契约（`apps/server/app/routers/export.py`）

```
POST /api/export/zip
```

请求体：

```json
{ "items": [ { "asset_id": "uuid", "name": "镜头 01 图片" } ] }
```

响应：`application/zip`，`Content-Disposition: attachment; filename*=UTF-8''<urlencoded>`
（文件名含中文，必须用 RFC 5987 的 `filename*`，不能只用 `filename`）。

### 规则（逐条要测）

1. **必须登录**；未登录 401。
2. `items` 条数 `1..50`，越界 → 422（`code: 'too_many_items'` / `'no_items'`）。
3. `asset_id` 不是合法 UUID → 422（`code: 'invalid_asset_id'`）。
4. 归属规则与 `GET /api/assets/{id}` **完全一致**：`asset.owner_id == user.id` 或 `user.role == 'admin'`。
   不满足 → 403（`code: 'forbidden'`），**整批失败**，不静默跳过（越权请求要明确拒绝，不能装作部分成功）。
5. 素材不存在 / 文件已丢失 → **跳过这一项**，继续打包其它项，并在 zip 里附一份
   `_导出说明.txt`（UTF-8，`\n` 换行），内容形如：
   ```
   以下 N 项没有导出：
   - 镜头 03 视频：素材文件已丢失
   ```
   全部被跳过 → **不返回空 zip**，返回 409（`code: 'nothing_exported'`，message 说明原因）。
6. 单文件与总量上限：单文件 ≤ 200MB、合计 ≤ 512MB。超限 → 409
   （`code: 'too_large'`，message 带实际数字）。**在写 zip 之前先算总大小**，不要边写边炸。
7. 文件名：`name` trim 后为空 → 用 `asset-<id前8位><ext>`；去掉路径分隔符与 `..`；
   同名自动加 ` (2)`、` (3)` 后缀（zip 里同名条目会让解压互相覆盖）。
   扩展名按 `asset.mime` 推：`image/png → .png`、`image/jpeg → .jpg`、`image/webp → .webp`、
   `video/mp4 → .mp4`、`video/quicktime → .mov`、`video/webm → .webm`、
   `audio/mpeg → .mp3`、`audio/wav → .wav`，其它 → `.bin`。
8. 打包方式：`zipfile.ZipFile` + `ZIP_DEFLATED`，**流式**返回（用 `io.BytesIO` 或临时文件都行，
   但不要把全部素材读进内存后再拼一份更大的 bytes —— 512MB 上限下会打爆进程）。
   顺序 = 请求里 `items` 的顺序（用户看到的顺序就是解压出来的顺序）。
9. 响应头 `X-Exported-Count` / `X-Skipped-Count`（整数字符串），让客户端能显示"导出了 N 项，跳过 M 项"。

## 3. 客户端契约

### 3.1 `apps/client/src/canvas/export/exportZip.ts`

```ts
import type { CanvasNodeData } from '@huabu/shared'

/** 一次最多导出多少项：与服务端上限一致 */
export const MAX_EXPORT_ITEMS = 50

/** 可导出的节点：有产物、且是图片/视频/音频（文本与转文字没有文件可导） */
export function exportableNodes(
  nodes: readonly { id: string; data: CanvasNodeData }[],
): { id: string; assetId: string; name: string }[]

/** 把选中的节点整理成请求体；顺序 = 传入顺序（调用方已按画布顺序排好） */
export function buildExportItems(
  nodes: readonly { id: string; data: CanvasNodeData }[],
): { asset_id: string; name: string }[]

export interface ExportOutcome {
  ok: boolean
  blob?: Blob
  /** 服务端在响应头里回报的条数 */
  exported?: number
  skipped?: number
  /** 失败时的中文原因 */
  message?: string
}

/** 调 POST /api/export/zip；把 HTTP 错误翻译成中文原因，不抛异常 */
export function requestExport(items: { asset_id: string; name: string }[]): Promise<ExportOutcome>

/** 触发浏览器下载；用完必须 revokeObjectURL */
export function downloadBlob(blob: Blob, filename: string): void
```

- `exportableNodes` 只留 `kind ∈ {image, video, audio}` 且 `assetId` 非空的节点。
- `requestExport`：`items` 为空 → `{ ok: false, message: '先选中要导出的素材' }`，**不发请求**。
- 失败原因映射：401 → `'登录状态已失效，请重新登录'`；409 → 用服务端 message；
  其它 → `'导出失败，请稍后重试'`。

### 3.2 `apps/client/src/canvas/export/ExportAction.tsx`

props：`{ selected: { id: string; data: CanvasNodeData }[] }`

- `exportableNodes` 为空 → 不渲染（不摆禁用按钮）。
- 按钮文案：`导出 N 项`；点击后进入 `导出中…`（禁用防连点）。
- 成功后：`downloadBlob(blob, '华埠导出-<YYYYMMDD-HHmm>.zip')` + 中文结果提示
  （`已导出 N 项`，有跳过时追加 `，跳过 M 项（详见压缩包里的「_导出说明.txt」）`）。
- 失败：显示 `message`，不下载任何东西。
- 卸载后不 setState。

## 4. 验收（可执行命令）

| 项 | 命令 | 预期 |
|---|---|---|
| 服务端 | `cd apps/server && .venv/bin/python -m pytest tests/test_export_zip.py -q` | exit 0；§2 九条逐条 |
| 客户端纯函数 | `cd apps/client && pnpm vitest run src/canvas/export/exportZip.test.ts` | exit 0 |
| 客户端入口 | `cd apps/client && pnpm vitest run src/canvas/export/ExportAction.test.tsx` | exit 0 |
| 静态 | 根 `npm run typecheck`、`npm run lint`、`npm run build` | exit 0 |

服务端用例必须**真的解压**返回的 zip 并逐条断言（文件名、顺序、内容字节、说明文件里的原因），
不能只断言 status_code。

## 5. 边界

- 不新增依赖（Python 用标准库 `zipfile`/`io`；客户端用 `fetch` + `URL.createObjectURL`）。
- 不改既有 `GET /api/assets/{id}`、不改下载按钮、不改计费。
- 不打包用户素材以外的内容（不入 zip 的 manifest / 数据库导出）。
- 不做"按剧集结账"、不做断点续传、不做后台打包任务（同步打包，50 项封顶）。
