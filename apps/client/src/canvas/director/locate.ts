import type { Viewport } from '@xyflow/react'

import { useCanvasStore, type CanvasNode } from '@/store/canvas'

/**
 * 导演台「定位」：把视口挪到被点的那条发现上。
 *
 * 事故背景（走查 §1.4）：原来的定位只调了一句 `selectNodes`，节点确实被选中了，
 * 但用户视线里什么都没变 —— 发现来自几十个镜头之外时，"选中"等于什么都没做。
 * 另一个更隐蔽的问题：跨镜头的连续性发现带**两个**节点（前一镜 + 后一镜），
 * 原实现只取 `nodeIds[0]`，于是永远只把用户送到前一镜，后一镜还得自己找。
 *
 * 所以这里分两层：
 * - 纯函数 `planLocateViewport`：给世界坐标外框与当前视口，算出新视口。可单测，不经 DOM。
 * - 适配层 `locateInCanvas`：读 store 的节点与视口、量画布区域、调既有的 `setViewport`。
 *
 * 为什么不复用 `CanvasPage` 的 `revealNode`：它走 `openTaskTarget`（项目导航 + 预取），
 * 需要完整的 project 上下文，挂在节点卡里的面板拿不到那些 prop；而 `setViewport`
 * 是 store 上现成的同步动作，正好是"只挪视口"这件事的最小依赖。
 */

/** 世界坐标（flow 坐标系）里的一个轴对齐外框，单位与节点 `position` 一致 */
export interface WorldRect {
  left: number
  top: number
  right: number
  bottom: number
}

/** 目标在可视区里最多占多大比例：太小要缩得没必要，太满则找不到边界上下文 */
export const LOCATE_FILL_RATIO = 0.62

/**
 * 缩放下限。成对发现可能横跨很远（前后两镜、或两个未成组图片分处画布两端），
 * 一味地 `fit` 会缩到读不出文字 —— 宁可让其中一个稍出界，也不把画布缩成一张邮票。
 */
export const LOCATE_MIN_ZOOM = 0.35

/** 节点量的兜底尺寸：首帧还没 `measured` 时用它估外框，好过完全不动 */
export const DEFAULT_NODE_WIDTH = 320
export const DEFAULT_NODE_HEIGHT = 180

/** 视口/坐标保留 4 位、2 位小数：避免浮点尾巴进断言与 store（可视化上无差别） */
function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function finiteRect(rect: WorldRect): boolean {
  return Number.isFinite(rect.left) && Number.isFinite(rect.top)
    && Number.isFinite(rect.right) && Number.isFinite(rect.bottom)
}

/**
 * 算出"把这些外框放进可视区"的视口。返回 `null` 表示**不该挪**：
 * 没有可用外框（节点已不在画布上）或量不到可视区尺寸时，宁可只选中，也不要把画布甩到奇怪位置。
 *
 * 缩放规则只朝一个方向走：`当前 zoom` 与 `fit zoom` 取小。
 * 也就是说 **定位只会缩小、绝不放大** —— 用户自己调到 200% 在看细节，
 * 点一下"定位"却被拉回 100%，是比"没反应"更糟的打断。单个节点本来就装得下，
 * 于是 zoom 保持当前值，只做平移：这正是"把我带过去"，而不是"帮我重新排版"。
 */
export function planLocateViewport(input: {
  rects: readonly WorldRect[]
  viewport: { x: number; y: number; zoom: number }
  area: { width: number; height: number }
  fillRatio?: number
  minZoom?: number
}): Viewport | null {
  const rects = input.rects.filter(finiteRect)
  if (rects.length === 0) return null

  const { width: areaWidth, height: areaHeight } = input.area
  if (!(areaWidth > 0) || !(areaHeight > 0)) return null

  const currentZoom = Number.isFinite(input.viewport.zoom) && input.viewport.zoom > 0
    ? input.viewport.zoom
    : 1
  const rawFill = input.fillRatio ?? LOCATE_FILL_RATIO
  const fill = rawFill > 0 && rawFill <= 1 ? rawFill : LOCATE_FILL_RATIO
  const minZoom = input.minZoom ?? LOCATE_MIN_ZOOM

  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const rect of rects) {
    left = Math.min(left, rect.left)
    top = Math.min(top, rect.top)
    right = Math.max(right, rect.right)
    bottom = Math.max(bottom, rect.bottom)
  }

  // 零尺寸外框（还没测出来的节点）不能让下面的除法变成 Infinity
  const worldWidth = Math.max(1, right - left)
  const worldHeight = Math.max(1, bottom - top)

  const fitZoom = Math.min((areaWidth * fill) / worldWidth, (areaHeight * fill) / worldHeight)
  /*
   * 缩放向下取到 4 位小数，不四舍五入：0.85517 进位成 0.8552 会让内容刚好超出安全框
   * 几千分之一像素——单独看不出来，但"框住"这件事的判据就是"不出框"，宁可少装一点点。
   */
  const zoom = fitZoom >= currentZoom
    ? currentZoom
    : roundTo(Math.max(minZoom, Math.floor(fitZoom * 1e4) / 1e4), 4)

  // 屏幕坐标 = 世界坐标 × zoom + 视口偏移（React Flow 的约定），
  // 所以把外框中心送到可视区中心，就是解一次一元方程。
  const centerX = (left + right) / 2
  const centerY = (top + bottom) / 2

  return {
    x: roundTo(areaWidth / 2 - centerX * zoom, 2),
    y: roundTo(areaHeight / 2 - centerY * zoom, 2),
    zoom,
  }
}

/**
 * 节点在 flow 坐标系里的外框。
 *
 * 节点尺寸优先取 React Flow 量出来的 `measured`（包含展开的参数面板），
 * 其次是持久化的 `width/height`，最后退到常量：三者都没有时（刚加入、还没渲染）
 * 用常量估一个，好过把"定位"变成"什么都不做"。
 */
export function worldRectOf(node: CanvasNode): WorldRect {
  const width = node.measured?.width ?? node.width ?? DEFAULT_NODE_WIDTH
  const height = node.measured?.height ?? node.height ?? DEFAULT_NODE_HEIGHT
  return {
    left: node.position.x,
    top: node.position.y,
    right: node.position.x + (Number.isFinite(width) && width > 0 ? width : DEFAULT_NODE_WIDTH),
    bottom: node.position.y + (Number.isFinite(height) && height > 0 ? height : DEFAULT_NODE_HEIGHT),
  }
}

/**
 * 量画布可视区（不是整个窗口）：右侧 AI 侧栏、底部 dock 都浮在画布上，
 * 拿 `window.inner*` 当中心点会把节点送到侧栏底下 —— 那等于没定位。
 */
function canvasArea(): { width: number; height: number } {
  if (typeof document !== 'undefined') {
    const pane = document.querySelector('.react-flow__pane')
    const rect = pane?.getBoundingClientRect()
    if (rect && rect.width > 0 && rect.height > 0) {
      return { width: rect.width, height: rect.height }
    }
  }
  const width = typeof window === 'undefined' ? 0 : window.innerWidth
  const height = typeof window === 'undefined' ? 0 : window.innerHeight
  if (width > 0 && height > 0) return { width, height }
  return { width: 0, height: 0 }
}

/**
 * 定位到一组节点：单节点 = 居中；两个及以上 = 一起框进视野。
 *
 * 为什么成对发现选"一起框住"而不是"先跳到第一个、再高亮第二个"：
 * 这类发现的语义是"前一镜和后一镜对不上"，用户必须**同时**看到两边的文字才能判断
 * 到底是哪一镜该改。分两步跳的话，第二步跳完第一步的画面已经不在了，
 * 用户得靠记忆比较 —— 而这恰恰是这条提醒本来要替他省掉的事。
 *
 * 已经不在画布上的 id 一律跳过（画布可能刚被改过），全都不在时只做选中、不挪视口。
 */
export function locateInCanvas(nodeIds: readonly string[]): { moved: boolean; ids: string[] } {
  const state = useCanvasStore.getState()
  const byId = new Map(state.nodes.map((node) => [node.id, node]))

  const ids: string[] = []
  const rects: WorldRect[] = []
  for (const id of nodeIds) {
    const node = byId.get(id)
    if (!node || ids.includes(id)) continue
    ids.push(id)
    rects.push(worldRectOf(node))
  }
  if (ids.length === 0) {
    // 一个都找不到（画布刚被改过/节点已删）：视口绝不动 —— 不能把画布挪到一个空位置。
    // 但"选中"这一下仍然照发：store 对不存在的 id 是空操作，而这个按钮哪怕只剩
    // "高亮一下"的反馈，也比点了完全没反应强。
    if (nodeIds.length > 0) state.selectNodes([...new Set(nodeIds)])
    return { moved: false, ids: [] }
  }

  const plan = planLocateViewport({ rects, viewport: state.viewport, area: canvasArea() })
  if (plan) state.setViewport(plan)
  state.selectNodes(ids)
  return { moved: plan !== null, ids }
}
