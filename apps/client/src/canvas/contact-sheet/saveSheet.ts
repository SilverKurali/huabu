import { uploadImage } from '@/api/client'
import { canvasBinding, isSameBinding, useCanvasStore, type CanvasBinding } from '@/store/canvas'

/**
 * R20 拼合保存层：把拼好的 PNG 上传、再作为一个新图片节点插进画布。
 *
 * 三次复核的画布绑定（与 R13 宫格切分同一套姿势）：
 * 上传前、上传后、插入前。少任何一次都会出问题，具体是：
 * - 只在上传前查：上传跑着的两秒里用户切了画布 → 图传到了 A 的账号，
 *   节点却插进 B 的画布，A 的素材库里多一张没人认领的图；
 * - 不在插入前查：上传回来时用户按了退出登录，插入会写进一张即将被卸载的画布，
 *   下一次装载时后端那份图与本地不一致。
 */

/** 与服务端 `MAX_IMAGE_MB = 10` 一致：超了上传会被 422，不如在本地先说清楚 */
export const MAX_SHEET_PNG_BYTES = 10 * 1024 * 1024
/** 节点标题上限：与宫格切分 `GRID_TITLE_LIMIT` 同值，也是素材中心的标签上限 */
export const SHEET_TITLE_LIMIT = 128

export interface SheetSaveContext {
  binding: CanvasBinding
  /** 源节点 id，按拼合顺序（用于算落点，也用于失效判定） */
  sources: string[]
  canvasId: string
}

export type SheetSaveResult =
  | { ok: true; nodeId: string }
  | { ok: false; reason: string }

/** 打开弹窗那一刻读一次；之后每次 await 之后都要用 `isSheetSaveContextLive` 复核 */
export function readSheetSaveContext(sourceIds: readonly string[]): SheetSaveContext | null {
  const binding = canvasBinding()
  if (!binding) return null
  const canvasId = useCanvasStore.getState().canvasId
  if (!canvasId) return null
  return { binding, sources: [...sourceIds], canvasId }
}

/**
 * 上下文是否仍然有效：会话、画布、画布世代任一变化都算失效。
 *
 * 同账号重新登录（A→B→A）也会让绑定变掉，所以不能只比 canvasId。
 */
export function isSheetSaveContextLive(context: SheetSaveContext): boolean {
  if (useCanvasStore.getState().canvasId !== context.canvasId) return false
  return isSameBinding(context.binding)
}

/** 标题：空则按张数给一个，超长按**码点**截断（UTF-16 会把 emoji 算 2） */
function sheetTitle(raw: string, count: number): string {
  const trimmed = raw.trim()
  const base = trimmed || `拼合 ${count} 张`
  const points = Array.from(base)
  if (points.length <= SHEET_TITLE_LIMIT) return base
  return `${points.slice(0, SHEET_TITLE_LIMIT - 1).join('')}…`
}

/**
 * 新节点落点：源节点包围盒的右下方。
 *
 * 不用画布原点：拼合图压在原图上，用户第一眼会以为"图没拼好、只是叠了一层"。
 * 也不用"最右侧内容 + 80"那种全局算法：那会把新节点甩到很远的地方，
 * 用户得滚动才能看见自己刚生成的图。
 */
function sheetPosition(sourceIds: readonly string[]): { x: number; y: number } {
  const nodes = useCanvasStore.getState().nodes
  const picked = nodes.filter((node) => sourceIds.includes(node.id))
  if (picked.length === 0) return { x: 0, y: 0 }
  let maxRight = -Infinity
  let maxBottom = -Infinity
  let minLeft = Infinity
  for (const node of picked) {
    // 没量到尺寸时用 NodeCard 的固定宽度兜底，与 GroupFrames 同一口径
    const width = node.measured?.width ?? 350
    const height = node.measured?.height ?? 220
    maxRight = Math.max(maxRight, node.position.x + width)
    maxBottom = Math.max(maxBottom, node.position.y + height)
    minLeft = Math.min(minLeft, node.position.x)
  }
  return { x: Math.max(minLeft, maxRight) + 80, y: maxBottom + 80 }
}

export async function saveSheetAsNode(input: {
  png: Blob
  width: number
  height: number
  title: string
  context: SheetSaveContext
}): Promise<SheetSaveResult> {
  const { png, context } = input

  if (png.size > MAX_SHEET_PNG_BYTES) {
    return { ok: false, reason: '拼合结果超过 10MB，请减少张数或降低格数' }
  }
  if (!isSheetSaveContextLive(context)) {
    return { ok: false, reason: '画布或账号已变化，未保存任何节点' }
  }

  let assetId: string
  try {
    const file = new File([png], 'contact-sheet.png', { type: 'image/png' })
    const uploaded = await uploadImage(file)
    assetId = uploaded.asset_id
  } catch {
    return { ok: false, reason: '上传失败，请检查网络后重试' }
  }

  // 上传回来之后再看一眼：这两秒里可能已经切了画布或换了账号
  if (!isSheetSaveContextLive(context)) {
    return { ok: false, reason: '上传期间画布或账号已变化，未插入节点（图片已存在你的素材库里）' }
  }

  const store = useCanvasStore.getState()
  const position = sheetPosition(context.sources)
  const title = sheetTitle(input.title, context.sources.length)

  // 建节点 + 填产物必须在同一次 edit 里：分成两次会留下两条历史，
  // 用户按一次撤销只会把标题退回去，节点还留在画布上。
  const nodeId = store.addFilledNode('image', position, { title })
  store.updateNodeData(nodeId, { status: 'succeeded', assetId })

  if (!isSheetSaveContextLive(context)) {
    // 插入已发生且无法回滚（可能已经被保存到别的画布），如实告知而不是假装成功
    return { ok: false, reason: '插入时画布已经变化，请刷新确认这张拼合图是否还在' }
  }

  return { ok: true, nodeId }
}
