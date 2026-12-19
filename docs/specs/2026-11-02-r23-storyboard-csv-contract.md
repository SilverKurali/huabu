# R23 分镜清单导出（CSV）契约（主会话冻结，子代理只读）

基线：`927ec77`（分支 `codex/canvas-flow-reliability`）。本文件是**唯一接口事实源**。

## 0. 为什么做这个

R22 解决了"媒体文件怎么一次拿走"（ZIP）。但交付给剪辑、客户、存档时还需要另一件东西：
**镜头清单**——第几镜、画面提示词是什么、台词是什么、现在做到哪一步了。
现在这些只存在于分镜表窗口里，用户只能截图。

不做"导出 Excel/xlsx"（要引依赖）；CSV 用 Excel/Numbers/WPS 都能直接打开。

## 1. 文件所有权

| 写者 | 文件 |
|---|---|
| 主会话 | 本契约、`docs/**`、`PROGRESS.md`、`StoryboardTableDialog.tsx` 的接线、最终门禁 |
| 子代理 `csv-core` | `apps/client/src/canvas/storyboard-table/exportCsv.ts`、`exportCsv.test.ts` |

## 2. 纯函数契约（`storyboard-table/exportCsv.ts`）

```ts
import type { StoryboardTableModel } from './rows'

/** 列顺序固定：下游（Excel 模板、剪辑表格）按列号取，不能随便调 */
export const CSV_COLUMNS = [
  '镜头', '标题', '图片提示词', '视频提示词', '台词', '图片状态', '视频状态', '配音状态',
] as const

/** Excel 在中文 Windows 上默认按 GBK 解码不带 BOM 的 UTF-8，于是整列乱码 */
export const CSV_BOM = '\ufeff'
/** 行分隔用 CRLF：Excel 与 WPS 都认，记事本也不会把整张表挤成一行 */
export const CSV_EOL = '\r\n'

export interface CsvResult {
  text: string
  /** 导出多少行镜头（不含表头） */
  rows: number
  /** 有多少行因为某列超长被截断（见规则 5） */
  truncated: number
}

/**
 * 把分镜表模型转成 CSV 文本。
 * `includeHeader` 默认 true。
 */
export function storyboardToCsv(
  model: StoryboardTableModel,
  options?: { includeHeader?: boolean },
): CsvResult

/** 单字段转义（导出给测试用） */
export function csvField(value: string): string
```

### 规则（逐条要测）

1. **列顺序固定**为 `CSV_COLUMNS`，表头中文；`includeHeader: false` 时不输出表头行。
2. 取值来源（**必须复用 `rows.ts` 的模型，不要自己再派生一遍**）：
   - 镜头 = `row.order`（数字，1 起）
   - 标题 = `row.name`
   - 图片提示词 = `row.imagePrompt`
   - 视频提示词 = `row.videoPrompt`（没有视频节点时空串）
   - 台词 = `row.audioPrompt`（没有音频节点时空串）
   - 图片/视频/配音状态 = 用 `rows.ts` 已导出的 `nodeStatusLabel` / `audioStatusLabel`，
     **不要自己写一套中文字典**
3. **转义**（`csvField`）：字段含 `,` `"` `\r` `\n` 任一 → 用双引号包起来，内部 `"` 写成 `""`；
   否则原样返回。空串返回空串（不加引号）。
4. **换行统一**：字段内部的 `\r\n` / `\r` 一律先转成 `\n` 再转义（不转换会让 Excel 把一行拆成两行）。
5. **单字段上限 32000 字符**（Excel 单元格上限 32767，留余量）：超长截断并在末尾加 `…（已截断）`，
   `truncated` 计数 +1。**按码点截**，不要按 UTF-16 码元截（emoji 会被劈成半个字符）。
6. 末尾**必须有且只有一个** `CSV_EOL`；空模型（0 行）只输出表头 + 一个 EOL；
   `includeHeader: false` 且 0 行 → 输出空串。
7. 整个文本以 `CSV_BOM` 开头（`includeHeader: false` 时也要）。
8. 纯函数：不改入参、不读 store、不发请求。

## 3. 界面接线（主会话）

`StoryboardTableDialog` 顶部动作区加一个「导出清单」按钮：
- 调用 `storyboardToCsv(model)` → `Blob([text], { type: 'text/csv;charset=utf-8' })` →
  `URL.createObjectURL` → `<a download="分镜清单-<YYYYMMDD-HHmm>.csv">` → click → remove → 延迟 revoke
  （与 R22 的 `downloadBlob` 同一口径）。
- 表里一行镜头都没有时按钮禁用并给原因。

## 4. 验收

| 项 | 命令 | 预期 |
|---|---|---|
| 纯函数 | `cd apps/client && pnpm vitest run src/canvas/storyboard-table/exportCsv.test.ts` | exit 0；§2 八条逐条 |
| 静态 | 根 `npm run typecheck`、`npm run lint`、`npm run build` | exit 0 |

## 5. 边界

- 不新增依赖（手写 CSV，不引 papaparse）。
- 不改 `rows.ts` 的派生规则与状态文案。
- 不导出"跳过分组"的明细（那是体检台的事，R21 已做）。
- 不做 xlsx、不做图片内嵌、不做列自定义排序。
