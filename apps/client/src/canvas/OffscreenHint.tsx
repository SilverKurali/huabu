import { Panel, useReactFlow, useStore } from '@xyflow/react'
import { useEffect, useMemo, useState } from 'react'

import { useCanvasStore } from '@/store/canvas'

/**
 * 画布被移到离所有节点很远的地方时，给一个「回到内容」的入口。
 * 判定：节点包围盒与当前可见区域完全不相交，且间隔超过半个屏幕。
 */
export function OffscreenHint() {
  const nodes = useCanvasStore((s) => s.nodes)
  const transform = useStore((s) => s.transform)
  const domNode = useStore((s) => s.domNode)
  const { fitView } = useReactFlow()
  const [size, setSize] = useState({ w: 0, h: 0 })

  useEffect(() => {
    const el = domNode
    if (!el) return
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [domNode])

  const box = useMemo(() => {
    if (nodes.length === 0) return null
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const n of nodes) {
      const w = n.measured?.width ?? 350
      const h = n.measured?.height ?? 420
      minX = Math.min(minX, n.position.x)
      minY = Math.min(minY, n.position.y)
      maxX = Math.max(maxX, n.position.x + w)
      maxY = Math.max(maxY, n.position.y + h)
    }
    return { minX, minY, maxX, maxY }
  }, [nodes])

  const visible = useMemo(() => {
    if (!size.w || !size.h) return null
    const [tx, ty, zoom] = transform
    return {
      x1: -tx / zoom,
      y1: -ty / zoom,
      x2: (-tx + size.w) / zoom,
      y2: (-ty + size.h) / zoom,
    }
  }, [size, transform])

  const away = useMemo(() => {
    if (!box || !visible) return null
    const marginX = Math.max(200, (visible.x2 - visible.x1) * 0.35)
    const marginY = Math.max(200, (visible.y2 - visible.y1) * 0.35)
    const gapX = Math.max(box.minX - visible.x2, visible.x1 - box.maxX)
    const gapY = Math.max(box.minY - visible.y2, visible.y1 - box.maxY)
    if (gapX <= marginX && gapY <= marginY) return null
    // 用节点中心相对屏幕中心的方向提示
    const cx = (box.minX + box.maxX) / 2
    const cy = (box.minY + box.maxY) / 2
    const sx = (cx + visible.x1 + visible.x2) / 2
    return { dx: cx < visible.x1 ? -1 : cx > visible.x2 ? 1 : 0, dy: cy < visible.y1 ? -1 : cy > visible.y2 ? 1 : 0 }
  }, [box, visible])

  if (!away) return null

  const arrow =
    away.dx < 0 && away.dy < 0 ? '↖' :
    away.dx > 0 && away.dy < 0 ? '↗' :
    away.dx < 0 && away.dy > 0 ? '↙' :
    away.dx > 0 && away.dy > 0 ? '↘' :
    away.dx < 0 ? '←' : away.dx > 0 ? '→' : away.dy < 0 ? '↑' : '↓'

  return (
    <Panel position="top-center" style={{ marginTop: 64 }}>
      <button
        onClick={() => void fitView({ nodes, padding: 0.2, duration: 420 })}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          height: 34,
          padding: '0 14px',
          borderRadius: 'var(--radius-control, 10px)',
          border: '1px solid var(--border-l2, #ffffff1c)',
          background: 'var(--controls-bg, #20262b)',
          color: 'var(--text-primary, #f5f7fa)',
          fontSize: 12,
          cursor: 'pointer',
          boxShadow: '0 8px var(--space-6, 24px) rgba(0,0,0,0.45)',
        }}
      >
        <span style={{ fontSize: 14 }}>{arrow}</span>
        回到内容
        <span style={{ color: 'var(--text-tertiary, #89949f)' }}>{nodes.length} 个节点在这个方向</span>
      </button>
    </Panel>
  )
}
