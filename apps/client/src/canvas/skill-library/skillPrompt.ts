import { ApiError, type SkillCategory } from '@/api/client'

/**
 * 技能库的纯函数：提示词拼装、分类标签、分页文案、错误文案、插入落点。
 *
 * 单独抽出来是为了让「插入画布时到底写了什么」不依赖 React、也不依赖网络就能断言：
 * prompt 的内容是用户随后真正拿去生成的东西，拼错了比界面丑更严重。
 */

/** 搜索防抖窗口：与契约 §5.1 的 300ms 一致 */
export const SEARCH_DEBOUNCE_MS = 300

/** 搜索词上限：服务端 `q` 超过 60 字符直接 422，这里先拦，省一次注定失败的请求 */
export const SEARCH_MAX_LENGTH = 60

/** 分类栏里「全部」的 key；它不是服务端的真实分类 */
export const ALL_CATEGORY = 'all'

/** 401 的统一文案：用户需要的是"去重新登录"，不是一句"加载失败" */
export const SESSION_EXPIRED = '登录状态已失效，请重新登录'

const NODE_KIND_LABEL: Record<string, string> = {
  text: '文本',
  image: '图片',
  video: '视频',
  audio: '音频',
}

/** `node_kind` 的中文名；未知值退到「文本」而不是空白（服务端只会给这四种） */
export function nodeKindLabel(kind: string): string {
  return NODE_KIND_LABEL[kind] ?? NODE_KIND_LABEL.text
}

export interface CategoryTab {
  key: string
  label: string
}

/**
 * 标签栏 =「全部」+ 服务端给的 14 个分类（前 9 条是契约冻结的 LibTV 类目，后 5 条 Toonflow 追加）。
 *
 * 分类表来自响应而不是写死：服务端加一个分类，界面不用改代码；
 * 重复 key 只留第一条，避免出现两个能点却没有区别的标签。
 */
export function categoryTabs(categories: readonly SkillCategory[]): CategoryTab[] {
  const tabs: CategoryTab[] = [{ key: ALL_CATEGORY, label: '全部' }]
  const seen = new Set<string>([ALL_CATEGORY])
  for (const entry of categories) {
    const key = (entry?.key ?? '').trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    tabs.push({ key, label: (entry.label || key).trim() })
  }
  return tabs
}

/** 把字段压成一行：这些元数据进的是单行输入框/提示词段落，换行会把版式撕开 */
function oneLine(value: string | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim()
}

/** 拼装提示词时真正用得到的字段（列表项和详情都有这些的宽松子集） */
export interface SkillPromptSource {
  name: string
  description?: string
  scenario?: string
  input_spec?: string
  output_spec?: string
}

/**
 * 技能 → 节点提示词。
 *
 * 契约要求至少含名称、description、scenario、output_spec：前三个让模型知道"这是什么技能"，
 * `output_spec` 才是用户真正想要的产物形态，缺了它插入的节点等于空壳。
 * 空字段整段省略，不留「【说明】」后面空着。
 */
export function composeSkillPrompt(skill: SkillPromptSource): string {
  const lines = [`【技能】${oneLine(skill.name) || '未命名技能'}`]
  const push = (label: string, value: string | undefined) => {
    const text = oneLine(value)
    if (text) lines.push(`【${label}】${text}`)
  }
  push('说明', skill.description)
  push('适用场景', skill.scenario)
  push('输入规格', skill.input_spec)
  push('输出要求', skill.output_spec)
  return lines.join('\n')
}

/** 点赞/使用量的紧凑写法：上万就折成「1.2万」，卡片一行放得下 */
export function formatCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value < 10000) return String(Math.round(value))
  return `${(value / 10000).toFixed(1).replace(/\.0$/, '')}万`
}

/** 总页数：没有技能也算 1 页（"第 0 页"比空白页更难懂） */
export function pageCount(total: number, pageSize: number): number {
  if (!Number.isFinite(total) || total <= 0) return 1
  const size = pageSize > 0 ? pageSize : 1
  return Math.max(1, Math.ceil(total / size))
}

/** 「第 1-24 条 / 共 1581 条」；越界页码把起点夹到总量上，不出现「第 1609-1581 条」 */
export function rangeText(page: number, pageSize: number, total: number): string {
  if (total <= 0) return '暂无技能'
  const size = pageSize > 0 ? pageSize : 1
  const from = Math.min(total, (Math.max(1, page) - 1) * size + 1)
  const to = Math.min(total, from + size - 1)
  return `第 ${from}-${to} 条 / 共 ${total} 条`
}

/** 搜索词是否超过服务端上限（超长当场提示，不发注定 422 的请求） */
export function searchTooLong(keyword: string): boolean {
  return Array.from(keyword).length > SEARCH_MAX_LENGTH
}

/**
 * 请求失败 → 给人看的中文。
 *
 * 401 单独识别：此时"重试"没有意义，用户要做的是重新登录。
 * 其它错误保留服务端/网络给的原话，套在场景前缀后面，不吞掉细节。
 */
export function describeError(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.status === 401) return SESSION_EXPIRED
  const message = error instanceof Error ? error.message.trim() : ''
  return message ? `${fallback}：${message}` : fallback
}

// ---------------------------------------------------------------- 插入落点

export interface FlowPoint {
  x: number
  y: number
}

export interface FlowViewport {
  x: number
  y: number
  zoom: number
}

/** 落点相对视图中心的偏移：往左上让一点，新节点不会正好压在视图正中。 */
export const INSERT_OFFSET: FlowPoint = { x: -160, y: -120 }

/** 连插多个技能时每一步右下的错开量（像素=画布单位，zoom=1 时） */
export const CASCADE_STEP = 40

/**
 * 屏幕坐标 → 画布坐标（与 React Flow 的 viewport 变换同一定义）。
 *
 * 三个分量各自兜底：画布还没量出尺寸时 viewport 可能是 NaN，
 * 一路算下去会得到 NaN 落点，节点就再也点不中了。
 */
export function screenToFlow(screen: FlowPoint, viewport: FlowViewport): FlowPoint {
  const zoom = Number.isFinite(viewport.zoom) && viewport.zoom > 0 ? viewport.zoom : 1
  const offsetX = Number.isFinite(viewport.x) ? viewport.x : 0
  const offsetY = Number.isFinite(viewport.y) ? viewport.y : 0
  return { x: (screen.x - offsetX) / zoom, y: (screen.y - offsetY) / zoom }
}

/**
 * 计算「插入到画布」的落点：当前视图中心偏左上，再沿右下找第一个没被占的位置。
 *
 * 为什么不用 (0,0)：画布原点通常已经有节点，硬落在那儿等于把新节点埋起来；
 * 为什么要错开：窗口有意不关闭，用户会连着插好几条，同一坐标会叠成一摞只看得见最后一条。
 * 画布尺寸从窗口尺寸近似——窗口是模态的，遮住的正是整块画布。
 */
export function insertPosition(
  viewport: FlowViewport,
  viewSize: { width: number; height: number },
  occupied: readonly FlowPoint[] = [],
): FlowPoint {
  const width = Number.isFinite(viewSize.width) && viewSize.width > 0 ? viewSize.width : 1024
  const height = Number.isFinite(viewSize.height) && viewSize.height > 0 ? viewSize.height : 768
  const base = screenToFlow({
    x: width / 2 + INSERT_OFFSET.x,
    y: height / 2 + INSERT_OFFSET.y,
  }, viewport)

  for (let step = 0; step < 64; step += 1) {
    const candidate = { x: base.x + step * CASCADE_STEP, y: base.y + step * CASCADE_STEP }
    const taken = occupied.some((point) => (
      Math.abs(point.x - candidate.x) < CASCADE_STEP / 2
      && Math.abs(point.y - candidate.y) < CASCADE_STEP / 2
    ))
    if (!taken) return candidate
  }
  return base
}
