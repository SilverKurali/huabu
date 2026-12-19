import { useStore } from '@xyflow/react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { useCanvasStore } from '@/store/canvas'

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** 节点在画布上的近似尺寸（与 NodeCard 一致），用于判断是否落在框内 */
const NODE_W = 350
const NODE_H = 420

/**
 * 框选层：框选模式下覆盖在画布上，拖拽画矩形。
 * 松手后矩形保留，并选中框内节点，浮动操作条由 BoxActions 渲染。
 */
export function BoxSelect() {
  const boxMode = useCanvasStore((s) => s.boxMode)
  const setBox = useCanvasStore((s) => s.setBox)
  const addGroup = useCanvasStore((s) => s.addGroup)
  const nodes = useCanvasStore((s) => s.nodes)
  const updateNodeData = useCanvasStore((s) => s.updateNodeData)
  const [drag, setDrag] = useState<{ sx: number; sy: number; cur: Rect | null } | null>(null)
  const layerRef = useRef<HTMLDivElement>(null)
  const transform = useStore((s) => s.transform)

  const toFlow = useCallback(
    (screenX: number, screenY: number) => {
      const [tx, ty, zoom] = transform
      return { x: (screenX - tx) / zoom, y: (screenY - ty) / zoom }
    },
    [transform],
  )

  useEffect(() => {
    if (!boxMode) {
      setDrag(null)
    }
  }, [boxMode])

  if (!boxMode) return null

  function onPointerDown(e: React.PointerEvent) {
    // 只响应左键，且不在节点上按下（节点上的拖拽归 React Flow）
    if (e.button !== 0) return
    const target = e.target as HTMLElement
    if (target.closest('.react-flow__node')) return
    const rect = layerRef.current?.getBoundingClientRect()
    if (!rect) return
    const sx = e.clientX - rect.left
    const sy = e.clientY - rect.top
    setDrag({ sx, sy, cur: null })
    ;(e.target as HTMLElement).setPointerCapture?.(e.pointerId)
  }

  function onPointerMove(e: React.PointerEvent) {
    if (!drag) return
    const rect = layerRef.current?.getBoundingClientRect()
    if (!rect) return
    const cx = e.clientX - rect.left
    const cy = e.clientY - rect.top
    setDrag({
      ...drag,
      cur: {
        x: Math.min(drag.sx, cx),
        y: Math.min(drag.sy, cy),
        w: Math.abs(cx - drag.sx),
        h: Math.abs(cy - drag.sy),
      },
    })
  }

  function onPointerUp() {
    if (!drag?.cur) {
      setDrag(null)
      return
    }
    const r = drag.cur
    setDrag(null)
    if (r.w < 8 || r.h < 8) {
      // 太小的拖动视为点击空白，清空选择
      setBox(null)
      return
    }

    // 判断哪些节点与框相交（都用画布坐标比较）
    const layer = layerRef.current?.getBoundingClientRect()
    const originX = layer?.left ?? 0
    const originY = layer?.top ?? 0
    const tl = toFlow(r.x + originX, r.y + originY)
    const br = toFlow(r.x + r.w + originX, r.y + r.h + originY)

    // 用节点中心点判定，和侧边栏分组成员的口径保持一致——
    // 否则会出现「已选 4 个，分组里只有 2 个」的困惑
    const hit: string[] = []
    for (const n of nodes) {
      const cx = n.position.x + NODE_W / 2
      const cy = n.position.y + NODE_H / 2
      if (cx >= tl.x && cx <= br.x && cy >= tl.y && cy <= br.y) hit.push(n.id)
    }

    // 同步 React Flow 的选中态，方便用户看到选中的是谁
    for (const n of nodes) {
      const shouldSelect = hit.includes(n.id)
      if (Boolean(n.selected) !== shouldSelect) {
        // 走 store 的 updateNodeData 不改 selected，这里直接改 nodes
        useCanvasStore.setState((s) => ({
          nodes: s.nodes.map((x) => (x.id === n.id ? { ...x, selected: shouldSelect } : x)),
        }))
      }
    }
    // 避免未使用告警：updateNodeData 在本组件不直接调用
    void updateNodeData

    setBox(r, hit)

    // 框选完自动建一个命名分组，用户可在侧边栏改名或删除
    // 空白框不建分组——否则每点一次空白就多一个空分组，越堆越多
    if (hit.length > 0) {
      // 框的位置按选中节点的包围盒算，不用拖出来的原始矩形
      // （否则拖得比节点大很多时，框会空一大片）
      const picked = nodes.filter((n) => hit.includes(n.id))
      const pad = 32
      const x1 = Math.min(...picked.map((n) => n.position.x)) - pad
      const y1 = Math.min(...picked.map((n) => n.position.y)) - pad
      const x2 = Math.max(...picked.map((n) => n.position.x + NODE_W)) + pad
      const y2 = Math.max(...picked.map((n) => n.position.y + NODE_H)) + pad
      addGroup(
        { x: Math.round(x1), y: Math.round(y1), w: Math.round(x2 - x1), h: Math.round(y2 - y1) },
        hit,
      )
    }
  }

  return (
    <div
      ref={layerRef}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 'var(--z-node-actions, 20)',
        cursor: 'crosshair',
        // 让节点仍可点击：只在空白处拦截
        pointerEvents: 'auto',
      }}
    >
      {(drag?.cur ?? null) && (
        <div
          style={{
            position: 'absolute',
            left: drag!.cur!.x,
            top: drag!.cur!.y,
            width: drag!.cur!.w,
            height: drag!.cur!.h,
            border: '1px solid var(--brand, #04caf6)',
            background: 'color-mix(in srgb, var(--brand, #04caf6) 12%, transparent)',
            borderRadius: 'var(--radius-control, 10px)',
            pointerEvents: 'none',
          }}
        />
      )}
    </div>
  )
}
