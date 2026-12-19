import type { CaseSummary } from '@/api/client'

/**
 * 案例库的纯函数：标签折叠、点赞数、分页文案、401 判定、提示词拼装、插入落点。
 *
 * 单独抽出来的理由和素材中心的 `catalog.ts` 一样：这些规则不能依赖 React 就能测，
 * 尤其是「插入到画布时到底写了什么」——那是用户唯一能从案例库里带走的东西，
 * 它必须是一个可以被断言、被 review 的确定字符串，而不是散在 JSX 里的模板拼接。
 */

/** 卡片上最多显示几个标签，剩下的折成「+N」（详情面板仍然给全部） */
export const MAX_VISIBLE_TAGS = 3

/** 搜索防抖：300ms 之后才把输入框内容变成真正发出的查询 */
export const SEARCH_DEBOUNCE_MS = 300

/** 搜索词上限，与服务端 `/api/cases` 的 q max_length 一致（超长直接本地提示，不白发一次 422） */
export const SEARCH_MAX_LENGTH = 60

/** 401 的统一文案：窗口里没有登录能力，只能请用户回登录页 */
export const AUTH_EXPIRED_HINT = '登录状态已失效，请重新登录'

/** 列表请求失败的兜底文案（后端的 message 更具体时优先用它） */
export const LIST_FAILED_HINT = '案例列表加载失败'

/** 没有任何案例时的说明（不是错误，也不假装"搜索无结果"） */
export const EMPTY_HINT = '案例库暂时没有内容，稍后再来看。'

/** 有筛选条件但一条都没命中：要说明是"筛选"造成的，别让用户以为库空了 */
export const NO_MATCH_HINT = '没有符合条件的案例。换个关键词，或点「全部」看完整列表。'

/** 「看成片」只做文案链接：不内嵌播放器，成片在竞品 CDN 上，我们只存 URL */
export const FINAL_OUTPUT_LABEL = '看成片'

export interface TagSplit {
  /** 卡片上要显示的标签（最多 MAX_VISIBLE_TAGS 个） */
  shown: string[]
  /** 被折起来的条数，0 表示不需要「+N」 */
  hidden: number
}

/**
 * 标签折叠。
 *
 * 服务端给的标签是自由文本（可能只有 1 个，也可能 6 个），这里不做去重也不排序：
 * 顺序是作者写的顺序，改了就变味了。空串标签直接丢掉，否则卡片上会出现空胶囊。
 */
export function splitTags(
  tags: readonly string[] | undefined,
  max = MAX_VISIBLE_TAGS,
): TagSplit {
  const clean = (tags ?? []).map((tag) => tag.trim()).filter((tag) => tag.length > 0)
  const limit = max > 0 ? max : 0
  if (clean.length <= limit) return { shown: clean, hidden: 0 }
  return { shown: clean.slice(0, limit), hidden: clean.length - limit }
}

/** 点赞数文案；非法值给破折号，绝不编造 0 赞 */
export function likeText(count: number): string {
  if (!Number.isFinite(count) || count < 0) return '—'
  if (count >= 10000) {
    const wan = count / 10000
    return `${wan.toFixed(wan >= 10 ? 0 : 1)} 万赞`
  }
  return `${Math.round(count)} 赞`
}

/** 总页数：没有案例也算 1 页（"第 0 页"比空白更难懂） */
export function pageCount(total: number, pageSize: number): number {
  if (!Number.isFinite(total) || total <= 0) return 1
  const size = pageSize > 0 ? pageSize : 1
  return Math.max(1, Math.ceil(total / size))
}

/** 「第 1-24 条 / 共 120 条」；空列表给「暂无案例」 */
export function rangeText(page: number, pageSize: number, total: number): string {
  if (!Number.isFinite(total) || total <= 0) return '暂无案例'
  const size = pageSize > 0 ? pageSize : 1
  // 页码越界时把起点夹到总量上：宁可显示"第 120-120 条"也不给"第 193-120 条"
  const from = Math.min(total, (Math.max(1, page) - 1) * size + 1)
  const to = Math.min(total, from + size - 1)
  return `第 ${from}-${to} 条 / 共 ${total} 条`
}

/** 搜索词是否超长（按字符数算，emoji 只算一个） */
export function searchTooLong(keyword: string): boolean {
  return Array.from(keyword).length > SEARCH_MAX_LENGTH
}

/**
 * 是否登录态失效。
 *
 * 用结构判定而不是 `instanceof ApiError`：窗口不关心错误来自哪个类，
 * 只关心"这是 401 吗"。这样测试里手搓一个 `{ status: 401 }` 也能命中，
 * 也不会因为 `@/api/client` 被 mock 掉就丢掉这个判断。
 */
export function isAuthExpired(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  return (error as { status?: unknown }).status === 401
}

/** 展示用日期：服务端已经给的是「2026年10月26日 12:13」这种人类可读串，原样展示 */
export function publishedText(publishedAt: string): string {
  const text = (publishedAt ?? '').trim()
  return text || '未标注发布时间'
}

/**
 * 拼「插入到画布」的提示词。
 *
 * 契约只要求含名称/描述/标签，这里额外带上作者：案例的价值一半在"这是谁做的"，
 * 用户回看文本节点时能顺着作者再找同类作品。
 * 刻意**不**把 `final_output` 链接写进去：那是竞品 CDN 上的用户作品地址，
 * 提示词是要被用户改成自己创作指令的，塞一个外链只会变成噪音。
 */
export function composeCasePrompt(
  item: Pick<CaseSummary, 'name' | 'description' | 'author' | 'tags'>,
): string {
  const name = (item.name ?? '').trim() || '未命名案例'
  const author = (item.author ?? '').trim()
  const description = (item.description ?? '').trim()
  const tags = splitTags(item.tags, Number.POSITIVE_INFINITY).shown

  const lines = [`参考案例：《${name}》`]
  if (author) lines.push(`作者：${author}`)
  lines.push(`描述：${description || '（这条案例没有附带描述）'}`)
  lines.push(`标签：${tags.length > 0 ? tags.join('、') : '（无标签）'}`)
  lines.push('请按上面的风格与题材，写一份属于我自己的创作方案。')
  return lines.join('\n')
}

export interface CanvasViewport {
  x: number
  y: number
  zoom: number
}

export interface ScreenSize {
  width: number
  height: number
}

/**
 * 新节点的落点：当前视口的中心。
 *
 * 不写死 (0,0)：那里大概率已经躺着用户最早的节点，插进去等于"插入但看不见"。
 * 视口中心是用户此刻正看着的地方，插完就能立刻确认自己插了什么。
 */
export function insertPosition(viewport: CanvasViewport, screen: ScreenSize): { x: number; y: number } {
  const zoom = Number.isFinite(viewport.zoom) && viewport.zoom > 0 ? viewport.zoom : 1
  const width = Number.isFinite(screen.width) ? screen.width : 0
  const height = Number.isFinite(screen.height) ? screen.height : 0
  const x = (width / 2 - viewport.x) / zoom
  const y = (height / 2 - viewport.y) / zoom
  return { x: Math.round(x), y: Math.round(y) }
}
