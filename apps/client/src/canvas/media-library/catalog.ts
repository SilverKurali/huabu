import type { LibraryItem } from '@/api/client'

/**
 * 素材中心的纯函数：类型分类、文件信息展示、勾选状态与分页文案。
 *
 * 单独抽出来是为了让"最多 12 项、按勾选顺序、重复不重复选"这类规则
 * 不依赖 React 就能测，也不会和网络/画布状态纠缠在一起。
 */
export type MediaKind = 'image' | 'audio' | 'video'

/** 顶部分类：全部 + 三类素材 */
export type KindFilter = 'all' | MediaKind

export const KIND_FILTERS: readonly { value: KindFilter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'image', label: '图片' },
  { value: 'video', label: '视频' },
  { value: 'audio', label: '音频' },
]

/** 一次最多带几个素材回画布（与服务端 validate-assets 的宽松上限无关，是产品约束） */
export const MAX_SELECTION = 12

/** 搜索框上限，与 catalog 端点的 q max_length 一致 */
export const SEARCH_MAX_LENGTH = 100

const KIND_LABEL: Record<MediaKind, string> = {
  image: '图片',
  video: '视频',
  audio: '音频',
}

export function isMediaKind(value: unknown): value is MediaKind {
  return value === 'image' || value === 'audio' || value === 'video'
}

export function kindLabel(kind: MediaKind): string {
  return KIND_LABEL[kind]
}

/** 文件体积的人类可读形式；缺失/非法值给破折号，不编造 0 B */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb.toFixed(1)} KB`
  return `${(kb / 1024).toFixed(1)} MB`
}

/** 素材时间：本地时区的「月-日 时:分」，与服务端回退标签的格式一致 */
export function formatWhen(createdAt: string): string {
  const at = new Date(createdAt)
  if (Number.isNaN(at.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
}

/**
 * 形似机器名的片段：UUID（带/不带连字符）与长十六进制串。
 *
 * 服务端 `_to_item` 的 label 直接取 `asset.filename`，而生成链路写库时
 * 用的是 `<uuid>-镜头封面.jpg`、`<32 位 hex>.png` 这类名字，用户认不出来。
 * 这里只**去掉**机器片段，绝不重排/拼接出新名字。
 */
const MACHINE_NAME = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{16,}/g

/** 拆扩展名：`镜头封面.JPG` → ['镜头封面', '.JPG'] */
function splitExtension(value: string): [string, string] {
  const match = /^(.*?)(\.[A-Za-z0-9]{1,8})$/.exec(value)
  return match ? [match[1], match[2]] : [value, '']
}

/** 余量的分隔符清理：合并空白，去掉前后残留的分隔符 */
function tidyStem(value: string): string {
  return value
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-_.·]+/, '')
    .replace(/[\s\-_.·]+$/, '')
    .trim()
}

/**
 * 列表项 → 界面上给人看的名字。
 *
 * 优先级：接口给的 label 去掉机器片段 → 落库时的「类型 · 时间」（与服务端
 * `_to_item` 的回退同一套字段与写法）→ 只有类型名。全程只用既有字段，
 * 不凭空造名字；原始 label 由调用方放进 `title` 兜底，需要时仍可看全。
 */
export function displayName(item: Pick<LibraryItem, 'label' | 'kind' | 'created_at'>): string {
  const raw = (item.label ?? '').trim()
  const base = raw.split(/[\\/]/).pop() ?? ''
  const [stem, extension] = splitExtension(base.replace(MACHINE_NAME, ' ').trim())
  const readable = tidyStem(stem)
  if (readable) return `${readable}${extension}`
  const kind = isMediaKind(item.kind) ? kindLabel(item.kind) : '素材'
  const when = formatWhen(item.created_at ?? '')
  return when === '—' ? kind : `${kind} · ${when}`
}

/** 已勾选项：只保留加入画布真正需要的三样东西（切换页面后快照不丢） */
export interface PickedItem {
  assetId: string
  kind: MediaKind
  label: string
}

/**
 * 列表项 → 勾选快照。
 *
 * `kind` 不是三类素材时返回 null：服务端理论上不会给，但这里是运行时边界，
 * 宁可当它不存在，也不能把一个"类型不明"的 id 带去画布。
 */
export function toPicked(item: LibraryItem): PickedItem | null {
  if (!isMediaKind(item.kind)) return null
  return {
    assetId: item.id,
    kind: item.kind,
    // 快照带的是"给人看的名字"：已选栏/灯箱沿用同一套显示名，不暴露 UUID 原名
    label: displayName(item),
  }
}

export type ToggleRejection = 'limit' | null

/**
 * 勾选/取消一项。
 *
 * - 已在选中里 → 取消（返回新数组，不就地改）；
 * - 已达 12 项 → 拒绝并回传 `limit`，由 UI 明确提示，绝不静默截断；
 * - 否则按点击顺序追加（加入画布时也按这个顺序排）。
 */
export function togglePicked(
  picked: readonly PickedItem[],
  item: PickedItem,
): { picked: PickedItem[]; rejected: ToggleRejection } {
  const at = picked.findIndex((entry) => entry.assetId === item.assetId)
  if (at >= 0) {
    return { picked: picked.filter((_, index) => index !== at), rejected: null }
  }
  if (picked.some((entry) => entry.assetId === item.assetId)) return { picked: [...picked], rejected: null }
  if (picked.length >= MAX_SELECTION) return { picked: [...picked], rejected: 'limit' }
  return { picked: [...picked, item], rejected: null }
}

export function removePicked(picked: readonly PickedItem[], assetId: string): PickedItem[] {
  return picked.filter((entry) => entry.assetId !== assetId)
}

export function isPicked(picked: readonly PickedItem[], assetId: string): boolean {
  return picked.some((entry) => entry.assetId === assetId)
}

/** 总页数：没有素材也算 1 页（空白页比"第 0 页"好懂） */
export function pageCount(total: number, pageSize: number): number {
  if (!Number.isFinite(total) || total <= 0) return 1
  const size = pageSize > 0 ? pageSize : 1
  return Math.max(1, Math.ceil(total / size))
}

/** 「第 1-24 项 / 共 120 项」；空列表给「暂无素材」 */
export function rangeText(page: number, pageSize: number, total: number): string {
  if (total <= 0) return '暂无素材'
  const size = pageSize > 0 ? pageSize : 1
  // 页码越界时把起点夹到总量上：宁可显示"第 120-120 项"也不给"第 193-120 项"
  const from = Math.min(total, (Math.max(1, page) - 1) * size + 1)
  const to = Math.min(total, from + size - 1)
  return `第 ${from}-${to} 项 / 共 ${total} 项`
}

/** 搜索词是否超长（超长就当场提示，不必先发一次注定 422 的请求） */
export function searchTooLong(keyword: string): boolean {
  return Array.from(keyword).length > SEARCH_MAX_LENGTH
}

/** 一次批量管理（删除/打标签）最多勾选条数，与服务端 batch 上限一致 */
export const MANAGE_MAX = 100

export type ManageRejection = 'limit' | null

/**
 * 批量管理勾选/取消一项：与加入画布的 ``togglePicked`` 同构，但上限放宽到
 * MANAGE_MAX（批量操作不需要「一次最多 12 个回画布」的产品约束）。
 */
export function toggleManaged(
  managed: readonly PickedItem[],
  item: PickedItem,
): { managed: PickedItem[]; rejected: ManageRejection } {
  const at = managed.findIndex((entry) => entry.assetId === item.assetId)
  if (at >= 0) {
    return { managed: managed.filter((_, index) => index !== at), rejected: null }
  }
  if (managed.length >= MANAGE_MAX) return { managed: [...managed], rejected: 'limit' }
  return { managed: [...managed, item], rejected: null }
}

export function removeManaged(managed: readonly PickedItem[], assetId: string): PickedItem[] {
  return managed.filter((entry) => entry.assetId !== assetId)
}
