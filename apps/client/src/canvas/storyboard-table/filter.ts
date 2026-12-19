import type { StoryboardTableRow } from './rows'

/**
 * 分镜表的行筛选。
 *
 * 12 个镜头用眼睛扫还行，50 个就找不动了；而生产时最常问的是"还有哪几镜没出图"。
 * 这里只做**视图过滤**：不改行、不改画布、不影响批量面板的默认勾选
 * （那些各有自己的规则，混在一起会让人猜不透"点了会跑哪些"）。
 */

export type RowFilter = 'all' | 'missing_image' | 'missing_video' | 'missing_audio'

export const ROW_FILTERS: readonly RowFilter[] = [
  'all', 'missing_image', 'missing_video', 'missing_audio',
]

export const FILTER_LABEL: Record<RowFilter, string> = {
  all: '全部',
  missing_image: '缺图',
  missing_video: '缺视频',
  missing_audio: '缺配音',
}

/** 这一行在该口径下是否算"还缺" */
export function isMissing(row: StoryboardTableRow, filter: Exclude<RowFilter, 'all'>): boolean {
  switch (filter) {
    case 'missing_image':
      return !row.imageAssetId
    case 'missing_video':
      // 没有视频节点不算"缺视频"：纯图片分镜本来就没有这一段
      return row.videoNodeId !== null && !row.videoAssetId
    case 'missing_audio':
      // 同理：没建配音节点的镜头不算缺配音
      return row.audioNodeId !== null && !row.audioAssetId
  }
}

/** 每种口径下有多少行（用于 chip 上的计数；`all` 就是总行数） */
export function filterCounts(rows: readonly StoryboardTableRow[]): Record<RowFilter, number> {
  return {
    all: rows.length,
    missing_image: rows.filter((row) => isMissing(row, 'missing_image')).length,
    missing_video: rows.filter((row) => isMissing(row, 'missing_video')).length,
    missing_audio: rows.filter((row) => isMissing(row, 'missing_audio')).length,
  }
}

/**
 * 按口径过滤。
 *
 * 顺序保持原样（不重排）：表里的序号是用户认镜头的锚点，筛完还跳号才是对的——
 * 把序号重排会让用户以为"第 3 镜"变成了"第 1 镜"。
 */
export function filterRows(
  rows: readonly StoryboardTableRow[],
  filter: RowFilter,
): StoryboardTableRow[] {
  if (filter === 'all') return [...rows]
  return rows.filter((row) => isMissing(row, filter))
}

/** 搜索词上限：与素材中心 `LIBRARY_LABEL_LIMIT` 同量级，再长必然贴错了东西 */
export const SEARCH_MAX_LENGTH = 60

/**
 * 一行是否命中搜索词。
 *
 * 匹配三个地方：**镜头名 / 图片提示词 / 台词**。
 * - 视频提示词（运动描述）刻意不匹配：它几乎都是"缓慢推进"这类共用短语，
 *   搜"推进"会把每一镜都命中，等于没筛。
 * - 大小写不敏感（中文不受影响，英文模型名/标签有用）；
 * - 空串视为不过滤（不是"匹配全部"以外的特殊语义）。
 */
export function rowMatches(row: StoryboardTableRow, keyword: string): boolean {
  const needle = keyword.trim().toLocaleLowerCase()
  if (!needle) return true
  const haystack = [row.name, row.imagePrompt, row.audioPrompt]
  return haystack.some((field) => (field ?? '').toLocaleLowerCase().includes(needle))
}

/**
 * 先按口径筛、再按关键词筛。
 *
 * 两个条件是**与**关系：用户点「缺图」再搜"雨夜"，要看的是"缺图的镜头里有没有雨夜"。
 * 顺序固定"先口径后搜索"，这样计数 chip 上的数字与列表长度始终一致
 * （chip 数的是口径，列表再叠搜索）。
 */
export function filterAndSearch(
  rows: readonly StoryboardTableRow[],
  filter: RowFilter,
  keyword: string,
): StoryboardTableRow[] {
  return filterRows(rows, filter).filter((row) => rowMatches(row, keyword))
}
