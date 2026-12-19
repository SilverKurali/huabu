import {
  audioStatusLabel,
  nodeStatusLabel,
  type StoryboardTableModel,
  type StoryboardTableRow,
} from './rows'

/**
 * 分镜清单导出（CSV）。
 *
 * 只做一件事：把**已经派生好的**分镜表模型拍平成文本。字段来源一律读 `rows.ts` 的
 * `StoryboardTableRow`、状态文案一律调 `nodeStatusLabel` / `audioStatusLabel` ——
 * 导出层手里不能有第二套派生规则，否则表里显示的和导出的会各说一套，而用户只会信文件。
 */

/** 列顺序固定：下游（Excel 模板、剪辑表格）按列号取，不能随便调 */
export const CSV_COLUMNS = [
  '镜头',
  '标题',
  '图片提示词',
  '视频提示词',
  '台词',
  '图片状态',
  '视频状态',
  '配音状态',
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
 * Excel 单元格上限是 32767 个字符，这里留 767 的余量：
 * 各家实现（WPS / Numbers / 预览）自己还会往单元格里塞格式或改行符，
 * 卡着 32767 写等于赌它们不额外花销，赌输就是整格内容被 Excel 丢掉。
 */
const MAX_FIELD_CODE_POINTS = 32000

/**
 * 截断标记。截断必须**说出来**：用户拿这份 CSV 去核台词，看到被砍掉的一千字
 * 却没有任何提示，只会以为是自己丢的稿。
 */
const TRUNCATED_SUFFIX = '…（已截断）'
const SUFFIX_CODE_POINTS = Array.from(TRUNCATED_SUFFIX).length

/**
 * 按码点截断（不按 UTF-16 码元）。
 *
 * `slice(0, 32000)` 数的是码元，而 emoji、部分生僻汉字占两个码元：正好切在中间就留下
 * 半个代理对，写进 CSV 后 Excel 显示成乱码方块，原文也再拼不回来。
 * 这里用 `Array.from` 按码点切，截到上限减去标记长度为止 —— 带上标记仍然 ≤ 上限，
 * 否则"上限 32000"就是一句空话，Excel 照样吃掉整格。
 */
function clampCodePoints(value: string): { text: string; truncated: boolean } {
  const chars = Array.from(value)
  if (chars.length <= MAX_FIELD_CODE_POINTS) return { text: value, truncated: false }
  const body = chars.slice(0, MAX_FIELD_CODE_POINTS - SUFFIX_CODE_POINTS).join('')
  return { text: `${body}${TRUNCATED_SUFFIX}`, truncated: true }
}

/**
 * 统一换行 + 截断，两步的顺序不能换。
 *
 * 先把 `\r\n` / 单独的 `\r` 压成 `\n`：字段内部保留一个混合换行时，Excel 会把
 * 一个单元格拆成两行，后面所有列整体错位——这是 CSV 最常见的"表格看着对、其实全错"。
 * 再截断：数字要量的必须是真正落进单元格的那串字，先截后换行会让长度对不上。
 */
function prepareField(value: string): { text: string; truncated: boolean } {
  return clampCodePoints(value.replace(/\r\n|\r/g, '\n'))
}

/**
 * 加引号转义（输入已经统一过换行）。
 *
 * 只有真的含 `,` `"` `\n` 才包引号：空串与普通文本原样返回，表格里不会平白多出
 * 成对的 `""`；字段里的 `"` 一律写成 `""`，否则解析器会在那里提前收尾，后面全串列。
 */
/**
 * 以这些字符开头的字段在 Excel / WPS 里会被当**公式**解析：
 * 台词 `=她说别走` 打开后显示 `#NAME?`，看起来就像"台词列串位了"。
 * 前缀一个单引号是表格软件通行的"按文本处理"标记 —— 打开后不会真的多出这个引号。
 *
 * 这是 OWASP 对 CSV 注入的标准处置。它**会**改动导出文本的逐字内容（只对这几个首字符），
 * 与"原样输出"相比是有意的取舍：整列错位比首字符多一个不可见标记更难排查。
 */
const FORMULA_PREFIX = /^[=+\-@\t\r]/

function escapeField(text: string): string {
  const guarded = FORMULA_PREFIX.test(text) ? `'${text}` : text
  return /[",\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded
}

/**
 * 单字段转义（导出给测试用）。
 *
 * 上限也收在这里：转义与限长是同一条流水线，分开写就一定有调用方只走一半，
 * 于是某个字段绕过了 Excel 的上限。
 */
export function csvField(value: string): string {
  return escapeField(prepareField(value).text)
}

/** 一行镜头的 8 个原始值；顺序必须与 `CSV_COLUMNS` 一一对应 */
function rowCells(row: StoryboardTableRow): string[] {
  return [
    String(row.order),
    row.name,
    row.imagePrompt,
    row.videoPrompt,
    row.audioPrompt,
    // 状态文案直接借 rows.ts 的字典：有旧素材不等于这次成功，口径只能有一处
    nodeStatusLabel(row.imageStatus, Boolean(row.imageAssetId)),
    // 没有视频节点时状态列留空，不写"没有视频节点"——那是界面上的提示，不是数据
    row.videoStatus === null
      ? ''
      : nodeStatusLabel(row.videoStatus, Boolean(row.videoAssetId)),
    row.audioStatus === null
      ? ''
      : audioStatusLabel(row.audioStatus, Boolean(row.audioAssetId)),
  ]
}

/** 拼一行的同时报告"这一行有没有被截断"：`truncated` 数的是行，不是字段 */
function csvLine(row: StoryboardTableRow): { line: string; truncated: boolean } {
  let truncated = false
  const cells = rowCells(row).map((cell) => {
    const prepared = prepareField(cell)
    if (prepared.truncated) truncated = true
    return escapeField(prepared.text)
  })
  return { line: cells.join(','), truncated }
}

/**
 * 把分镜表模型转成 CSV 文本。
 *
 * 纯函数：不读 store、不发请求、不改 `model`；同样的入参永远得到同样的文本。
 * `includeHeader` 默认 true。
 */
export function storyboardToCsv(
  model: StoryboardTableModel,
  options: { includeHeader?: boolean } = {},
): CsvResult {
  const includeHeader = options.includeHeader ?? true
  const lines: string[] = []
  if (includeHeader) lines.push(CSV_COLUMNS.map(csvField).join(','))

  let truncated = 0
  for (const row of model.rows) {
    const { line, truncated: rowTruncated } = csvLine(row)
    if (rowTruncated) truncated += 1
    lines.push(line)
  }

  // 无表头又无镜头：连 EOL 都不该有，否则文件里躺着一个空行，下游会读成 1 条空记录
  if (lines.length === 0) return { text: '', rows: 0, truncated: 0 }

  // 结尾有且只有一个 EOL：有没有尾换行会让不同 Excel 版本的"最后一行"判断不一致
  return {
    text: `${CSV_BOM}${lines.join(CSV_EOL)}${CSV_EOL}`,
    rows: model.rows.length,
    truncated,
  }
}
