import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { CanvasNode } from '@/store/canvas'
import { useCanvasStore } from '@/store/canvas'

import {
  DEFAULT_NODE_HEIGHT,
  DEFAULT_NODE_WIDTH,
  LOCATE_FILL_RATIO,
  LOCATE_MIN_ZOOM,
  locateInCanvas,
  planLocateViewport,
  worldRectOf,
  type WorldRect,
} from './locate'

/**
 * 「定位」的视口计算测试（走查 §1.4）。
 *
 * 两层分开测：
 * - `planLocateViewport` 是纯函数，断言全是字面量（视口、缩放、世界坐标都写死）；
 * - `locateInCanvas` 只测"读什么、调什么"：读 store 的节点与视口、量画布区域、
 *   写 `setViewport`、选中全部目标节点。
 */

const node = (
  id: string,
  position: { x: number; y: number },
  size?: { width: number; height: number },
): CanvasNode => ({
  id,
  type: 'image',
  position,
  data: { kind: 'image', title: id, status: 'succeeded', assetId: `asset-${id}` },
  ...(size ? { measured: size } : {}),
})

const rect = (left: number, top: number, width: number, height: number): WorldRect => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
})

/** 按"屏幕坐标 = 世界坐标 × zoom + 视口偏移"把世界外框投到屏幕上，供不变量断言用 */
function project(
  target: WorldRect,
  plan: { x: number; y: number; zoom: number },
): WorldRect {
  return {
    left: target.left * plan.zoom + plan.x,
    top: target.top * plan.zoom + plan.y,
    right: target.right * plan.zoom + plan.x,
    bottom: target.bottom * plan.zoom + plan.y,
  }
}

const AREA = { width: 1200, height: 800 }
const IDENTITY = { x: 0, y: 0, zoom: 1 }

describe('导演台定位 · 视口计算', () => {
  it('单个节点：只平移、不放大，把节点中心送到可视区中心', () => {
    // 节点 (1000,200) 320×180 → 中心 (1160,290)，可视区中心 (600,400)
    expect(planLocateViewport({
      rects: [rect(1000, 200, 320, 180)],
      viewport: IDENTITY,
      area: AREA,
    })).toEqual({ x: -560, y: 110, zoom: 1 })
  })

  it('用户已经缩小时保持他的缩放比例：0.5 仍是 0.5，不替他放大回 100%', () => {
    expect(planLocateViewport({
      rects: [rect(1000, 200, 320, 180)],
      viewport: { x: 0, y: 0, zoom: 0.5 },
      area: AREA,
    })).toEqual({ x: 20, y: 255, zoom: 0.5 })
  })

  it('成对发现：缩到刚好把两个节点一起框住（高度是约束边）', () => {
    // 前后两镜：同一列、(0,0) 与 (0,400)，并集 320×580
    const plan = planLocateViewport({
      rects: [rect(0, 0, 320, 180), rect(0, 400, 320, 180)],
      viewport: IDENTITY,
      area: AREA,
    })

    expect(plan).toEqual({ x: 463.18, y: 152.02, zoom: 0.8551 })
  })

  it('成对发现：两个节点都必须落在可视区的 62% 安全框里、中心仍在正中', () => {
    const first = rect(0, 0, 320, 180)
    const second = rect(0, 400, 320, 180)
    const plan = planLocateViewport({
      rects: [first, second],
      viewport: IDENTITY,
      area: AREA,
    })
    expect(plan).not.toBeNull()
    const view = plan ?? IDENTITY

    // 并集在屏幕上的高宽都不超过「可视区 × 62%」
    const union = {
      left: Math.min(project(first, view).left, project(second, view).left),
      top: Math.min(project(first, view).top, project(second, view).top),
      right: Math.max(project(first, view).right, project(second, view).right),
      bottom: Math.max(project(first, view).bottom, project(second, view).bottom),
    }
    expect(union.right - union.left).toBeLessThanOrEqual(AREA.width * LOCATE_FILL_RATIO)
    expect(union.bottom - union.top).toBeLessThanOrEqual(AREA.height * LOCATE_FILL_RATIO)
    // 并集中心 = 可视区中心（600,400）
    expect((union.left + union.right) / 2).toBeCloseTo(600, 1)
    expect((union.top + union.bottom) / 2).toBeCloseTo(400, 1)
  })

  it('跨度极远时缩放下限兜住（0.35），宁可略出界也不把画布缩成邮票', () => {
    const plan = planLocateViewport({
      rects: [rect(0, 0, 100000, 100000)],
      viewport: IDENTITY,
      area: AREA,
    })

    expect(plan).toEqual({ x: -16900, y: -17100, zoom: 0.35 })
    expect(plan?.zoom).toBe(LOCATE_MIN_ZOOM)
  })

  it('三个以上节点按并集一起框住', () => {
    // 并集 320×980 → 高度是约束边：496/980 = 0.50612…，中心 (160,490)
    expect(planLocateViewport({
      rects: [rect(0, 0, 320, 180), rect(0, 400, 320, 180), rect(0, 800, 320, 180)],
      viewport: IDENTITY,
      area: AREA,
    })).toEqual({ x: 519.02, y: 152.01, zoom: 0.5061 })
  })

  it('占满比例可调：fillRatio 给 1 时成对发现不再缩小', () => {
    expect(planLocateViewport({
      rects: [rect(0, 0, 320, 180), rect(0, 400, 320, 180)],
      viewport: IDENTITY,
      area: AREA,
      fillRatio: 1,
    })).toEqual({ x: 440, y: 110, zoom: 1 })
  })

  it('fillRatio 越界（0 或 >1）时回落到默认 62%，不产生 NaN 视口', () => {
    const rects = [rect(0, 0, 320, 180), rect(0, 400, 320, 180)]
    const fallback = planLocateViewport({ rects, viewport: IDENTITY, area: AREA })

    expect(planLocateViewport({ rects, viewport: IDENTITY, area: AREA, fillRatio: 0 }))
      .toEqual(fallback)
    expect(planLocateViewport({ rects, viewport: IDENTITY, area: AREA, fillRatio: 2 }))
      .toEqual(fallback)
  })

  it('viewport.zoom 非法（0 / NaN）时按 1 算，不把视口写成 Infinity', () => {
    const expected = { x: -560, y: 110, zoom: 1 }
    expect(planLocateViewport({
      rects: [rect(1000, 200, 320, 180)],
      viewport: { x: 0, y: 0, zoom: 0 },
      area: AREA,
    })).toEqual(expected)
    expect(planLocateViewport({
      rects: [rect(1000, 200, 320, 180)],
      viewport: { x: 0, y: 0, zoom: Number.NaN },
      area: AREA,
    })).toEqual(expected)
  })

  it('没有外框 / 外框全是 NaN / 量不到可视区时返回 null（只选中，不乱挪视口）', () => {
    expect(planLocateViewport({ rects: [], viewport: IDENTITY, area: AREA })).toBeNull()
    expect(planLocateViewport({
      rects: [{ left: Number.NaN, top: 0, right: 10, bottom: 10 }],
      viewport: IDENTITY,
      area: AREA,
    })).toBeNull()
    expect(planLocateViewport({
      rects: [rect(0, 0, 320, 180)],
      viewport: IDENTITY,
      area: { width: 0, height: 800 },
    })).toBeNull()
    expect(planLocateViewport({
      rects: [rect(0, 0, 320, 180)],
      viewport: IDENTITY,
      area: { width: 1200, height: 0 },
    })).toBeNull()
  })

  it('零尺寸外框（还没测出来的节点）不会除出 Infinity', () => {
    expect(planLocateViewport({
      rects: [{ left: 10, top: 10, right: 10, bottom: 10 }],
      viewport: IDENTITY,
      area: AREA,
    })).toEqual({ x: 590, y: 390, zoom: 1 })
  })

  it('负坐标（画布左上角之外）照样居中', () => {
    expect(planLocateViewport({
      rects: [rect(-1000, -200, 320, 180)],
      viewport: IDENTITY,
      area: AREA,
    })).toEqual({ x: 1440, y: 510, zoom: 1 })
  })
})

describe('导演台定位 · 节点外框', () => {
  it('优先用 React Flow 量出来的 measured（含展开的参数面板）', () => {
    expect(worldRectOf(node('a', { x: 100, y: 200 }, { width: 500, height: 700 })))
      .toEqual({ left: 100, top: 200, right: 600, bottom: 900 })
  })

  it('没有 measured 时退回持久化的 width/height', () => {
    const withSize: CanvasNode = {
      ...node('a', { x: 0, y: 0 }),
      width: 260,
      height: 90,
    }
    expect(worldRectOf(withSize)).toEqual({ left: 0, top: 0, right: 260, bottom: 90 })
  })

  it('两者都没有时用常量估一个：能定位，好过什么都不做', () => {
    expect(worldRectOf(node('a', { x: 0, y: 0 }))).toEqual({
      left: 0,
      top: 0,
      right: DEFAULT_NODE_WIDTH,
      bottom: DEFAULT_NODE_HEIGHT,
    })
  })

  it('measured 为 0 或负数时按常量兜底，不产出零宽外框', () => {
    expect(worldRectOf(node('a', { x: 0, y: 0 }, { width: 0, height: -5 }))).toEqual({
      left: 0,
      top: 0,
      right: DEFAULT_NODE_WIDTH,
      bottom: DEFAULT_NODE_HEIGHT,
    })
  })
})

describe('导演台定位 · 落到 store 上', () => {
  const selectedIds = () => useCanvasStore.getState().nodes
    .filter((entry) => entry.selected)
    .map((entry) => entry.id)

  /*
   * 定位要先量画布区域。这里挂一个真的 `.react-flow__pane` 元素（jsdom 的
   * `getBoundingClientRect` 被 setup.ts 固定成 1200×800），让"量哪块"这件事
   * 走真实查询路径，而不是碰巧落到 window 兜底上。
   */
  let pane: HTMLDivElement

  beforeEach(() => {
    pane = document.createElement('div')
    pane.className = 'react-flow__pane'
    document.body.append(pane)
    useCanvasStore.setState({
      nodes: [],
      edges: [],
      groups: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    })
  })

  afterEach(() => {
    pane.remove()
    useCanvasStore.setState({ nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } })
  })

  it('单节点：视口被真的挪到节点上，并选中它', () => {
    useCanvasStore.setState({ nodes: [node('a', { x: 1000, y: 200 }, { width: 320, height: 180 })] })

    expect(locateInCanvas(['a'])).toEqual({ moved: true, ids: ['a'] })

    expect(useCanvasStore.getState().viewport).toEqual({ x: -560, y: 110, zoom: 1 })
    expect(selectedIds()).toEqual(['a'])
  })

  it('成对：两个节点一起框进视野，且两个都被选中', () => {
    useCanvasStore.setState({
      nodes: [
        node('prev', { x: 0, y: 0 }, { width: 320, height: 180 }),
        node('next', { x: 0, y: 400 }, { width: 320, height: 180 }),
      ],
    })

    expect(locateInCanvas(['prev', 'next'])).toEqual({ moved: true, ids: ['prev', 'next'] })

    expect(useCanvasStore.getState().viewport).toEqual({ x: 463.18, y: 152.02, zoom: 0.8551 })
    expect(selectedIds()).toEqual(['prev', 'next'])
  })

  it('单节点定位不被画布上远处的另一个节点带偏：缩放保持 1，只框这一个', () => {
    useCanvasStore.setState({
      nodes: [
        node('a', { x: 1000, y: 200 }, { width: 320, height: 180 }),
        // 另一个节点远在画布另一头：若把画布当整体框，zoom 会被它拉下去
        node('b', { x: 9000, y: 9000 }, { width: 320, height: 180 }),
      ],
    })

    locateInCanvas(['a'])

    expect(useCanvasStore.getState().viewport).toEqual({ x: -560, y: 110, zoom: 1 })
    expect(selectedIds()).toEqual(['a'])
  })

  it('重复 id 只算一次：两次传同一个节点按单节点处理', () => {
    useCanvasStore.setState({
      nodes: [
        node('a', { x: 0, y: 0 }, { width: 320, height: 180 }),
        node('b', { x: 0, y: 400 }, { width: 320, height: 180 }),
      ],
    })

    expect(locateInCanvas(['a', 'a'])).toEqual({ moved: true, ids: ['a'] })
    // 若把重复项当成"两个目标"，这里会缩到 0.8552
    expect(useCanvasStore.getState().viewport.zoom).toBe(1)
    expect(selectedIds()).toEqual(['a'])
  })

  it('画布上已不存在的 id 被跳过；全都不存在时只选中已知节点、不动视口', () => {
    useCanvasStore.setState({ nodes: [node('a', { x: 1000, y: 200 }, { width: 320, height: 180 })] })

    expect(locateInCanvas(['ghost', 'a'])).toEqual({ moved: true, ids: ['a'] })
    expect(selectedIds()).toEqual(['a'])

    const before = useCanvasStore.getState().viewport
    expect(locateInCanvas(['ghost'])).toEqual({ moved: false, ids: [] })
    expect(useCanvasStore.getState().viewport).toEqual(before)
  })

  it('量的是画布区域（.react-flow__pane），不是整个窗口', () => {
    pane.remove()
    const smallPane = document.createElement('div')
    smallPane.className = 'react-flow__pane'
    Object.defineProperty(smallPane, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ width: 700, height: 500, top: 0, left: 0, right: 700, bottom: 500 }),
    })
    document.body.append(smallPane)
    useCanvasStore.setState({ nodes: [node('a', { x: 1000, y: 200 }, { width: 320, height: 180 })] })

    try {
      locateInCanvas(['a'])
      // 若误用 window.innerWidth/Height（1200×800）会得到 {x:-560,y:110}
      expect(useCanvasStore.getState().viewport).toEqual({ x: -810, y: -40, zoom: 1 })
    } finally {
      smallPane.remove()
    }
  })

  it('空入参不写视口', () => {
    const before = useCanvasStore.getState().viewport
    expect(locateInCanvas([])).toEqual({ moved: false, ids: [] })
    expect(useCanvasStore.getState().viewport).toEqual(before)
    expect(selectedIds()).toEqual([])
  })
})
