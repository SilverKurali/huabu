/**
 * 节点面板展开时的视口避让。
 *
 * 实测事故（R95 由头）：模板链的节点落在画布右/底部时，展开的参数面板
 * 被右侧 AI 侧栏或底部 dock 物理盖住——「编辑」「生成」按钮点不到，
 * 用户必须先学会平移画布才能操作自己的节点。展开时自动把视口平移出
 * 浮层占用的区域，面板永远落在可点的地方。
 *
 * 数学独立成纯函数：jsdom 测不了真实 rect，但移位算式可以单测。
 */

export interface Rect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface SafeConstraints {
  /** 视口宽高（window.innerWidth/innerHeight） */
  viewport: { w: number; h: number }
  /** 右侧 AI 侧栏的矩形；收起时为 null */
  sidePanel?: Rect | null
  /** 底部 dock 的矩形；取不到时为 null */
  dock?: Rect | null
  /** 右下角小地图的矩形；取不到时为 null（实测它压过展开面板的生成按钮） */
  minimap?: Rect | null
  /** 常规安全边距 */
  margin?: number
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.right > b.left && a.left < b.right
}

/**
 * 计算需要把内容向左/向上平移多少屏幕像素（正值才移）。
 * 只在真正越界的一侧移动，绝不过度平移。
 */
export function computeSafeShift(node: Rect, c: SafeConstraints): { dx: number; dy: number } {
  const margin = c.margin ?? 12
  let dx = 0
  let dy = 0

  // 右边界：侧栏展开时以侧栏左缘为界，否则贴视口右缘
  const rightLimit = c.sidePanel ? c.sidePanel.left - margin : c.viewport.w - margin
  if (node.right > rightLimit) dx = node.right - rightLimit

  // 下边界：取所有"与本节点水平重叠的浮层"的最高顶缘；都不重叠时贴视口底缘
  let bottomLimit = c.viewport.h - margin
  for (const floater of [c.dock, c.minimap]) {
    if (floater && overlaps(node, floater)) {
      bottomLimit = Math.min(bottomLimit, floater.top - margin)
    }
  }
  if (node.bottom > bottomLimit) dy = node.bottom - bottomLimit

  return { dx, dy }
}

function rectOf(el: Element | null): Rect | null {
  if (!el) return null
  const r = el.getBoundingClientRect()
  if (r.width === 0 && r.height === 0) return null
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
}

/**
 * 展开面板后调用：量节点外框（含面板）与两个浮层，越界就平移视口。
 *
 * 测两拍：展开瞬间面板往往还没完全长高（参考图块/下拉随渲染继续撑高），
 * 单拍测量会漏掉底部的越界（实测抓到：dock 只遮住"生成"按钮那一段）。
 * 第二拍在 450ms 后按**当下**的 rect 重算增量——每拍只补差额，幂等。
 * 连续定位只保留最后一次请求；调用方也可通过返回的取消函数主动终止。
 */
let latestPanRequest = 0

export function panNodeIntoSafeArea(
  nodeId: string,
  getViewport: () => { x: number; y: number; zoom: number },
  setViewport: (v: { x: number; y: number; zoom: number }) => void,
): () => void {
  const request = ++latestPanRequest
  let cancelled = false
  const measureAndPan = () => {
    if (cancelled || request !== latestPanRequest) return
    // 测试环境拆除后 document 可能不存在；此时没有差额可补，直接返回。
    if (typeof document === 'undefined') return
    // React Flow 的节点外框：面板展开也在这棵子树里，rect 即完整占位
    const nodeEl = document.querySelector(`.react-flow__node[data-id="${CSS.escape(nodeId)}"]`)
    const node = rectOf(nodeEl)
    if (!node) return
    const dock = rectOf(document.querySelector('.dock-bar'))
    const side = rectOf(document.querySelector('aside[aria-hidden="false"]'))
    const minimap = rectOf(document.querySelector('.react-flow__minimap'))
    const shift = computeSafeShift(node, {
      viewport: { w: window.innerWidth, h: window.innerHeight },
      sidePanel: side,
      dock,
      minimap,
    })
    if (shift.dx === 0 && shift.dy === 0) return
    // 屏幕坐标 = flow 坐标 × zoom + viewport：内容要左/上移 N 屏幕像素，
    // 直接从 viewport 里减（zoom 不变，flow 坐标不动）。
    const vp = getViewport()
    setViewport({ x: vp.x - shift.dx, y: vp.y - shift.dy, zoom: vp.zoom })
  }
  const raf: (cb: () => void) => number =
    typeof requestAnimationFrame === 'function'
      ? (cb) => requestAnimationFrame(cb)
      : (cb) => window.setTimeout(cb, 16)
  const cancelRaf: (id: number) => void =
    typeof cancelAnimationFrame === 'function'
      ? (id) => cancelAnimationFrame(id)
      : (id) => window.clearTimeout(id)
  const rafId = raf(measureAndPan)
  const timer = window.setTimeout(measureAndPan, 450)
  return () => {
    cancelled = true
    cancelRaf(rafId)
    window.clearTimeout(timer)
  }
}
