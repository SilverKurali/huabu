import type { NodeKind } from '@huabu/shared'
import { useReactFlow, useStore } from '@xyflow/react'
import { useEffect, useRef, useState } from 'react'

import { useCanvasStore } from '@/store/canvas'
import { computePan } from './placement'

const NODE_W = 350
const NODE_H = 420

const LABEL: Record<NodeKind, string> = {
  image: '图片节点',
  video: '视频节点',
  audio: '音频节点',
  transcribe: '转文字节点',
  text: '文本节点',
  edit: '智能剪辑',
  // 「剧本」而不是「脚本」：它承载的是场次+拆镜，不是脚本文件
  script: '剧本',
  director: '导演台',
  character: '角色卡',
}

/**
 * 放置层：Dock 选定类型后，节点预览跟随鼠标并限制在画布区域内；
 * 靠近画布边缘时自动平移画布；左键在点击处落位；ESC / 右键取消。
 */
export function PlacementLayer({ interactionEnabled = true }: { interactionEnabled?: boolean } = {}) {
  const placement = useCanvasStore((s) => s.placement)
  const setPlacement = useCanvasStore((s) => s.setPlacement)
  const addNode = useCanvasStore((s) => s.addNode)
  const zoom = useStore((s) => s.transform[2])
  const domNode = useStore((s) => s.domNode)
  const { screenToFlowPosition, getViewport, setViewport } = useReactFlow()
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null)
  const cursorRef = useRef<{ x: number; y: number } | null>(null)

  useEffect(() => {
    if (!placement) {
      setCursor(null)
      cursorRef.current = null
      return
    }
    if (!interactionEnabled) return

    const onMove = (e: MouseEvent) => {
      cursorRef.current = { x: e.clientX, y: e.clientY }
      setCursor({ x: e.clientX, y: e.clientY })
    }

    const onDown = (e: MouseEvent) => {
      if (e.button === 2) {
        e.preventDefault()
        e.stopPropagation()
        setPlacement(null)
        return
      }
      if (e.button !== 0) return
      const target = e.target as HTMLElement
      if (!target.closest('.react-flow')) return
      e.preventDefault()
      e.stopPropagation()
      const flow = screenToFlowPosition({ x: e.clientX, y: e.clientY })
      addNode(placement, { x: flow.x - NODE_W / 2, y: flow.y - NODE_H / 2 })
      setPlacement(null)
    }

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPlacement(null)
    }

    window.addEventListener('mousemove', onMove, true)
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey, true)

    // 靠近边缘时持续平移画布（rAF 循环，与鼠标事件解耦）
    let raf = 0
    let last = performance.now()
    const step = (now: number) => {
      const dt = Math.min(now - last, 50)
      last = now
      const factor = dt / 16.667 // 以 60fps 为基准缩放，避免高刷屏下速度失控
      const el = domNode
      const cur = cursorRef.current
      if (el && cur) {
        const rect = el.getBoundingClientRect()
        const { dx, dy } = computePan(cur, rect)
        if (dx || dy) {
          const vp = getViewport()
          void setViewport({ ...vp, x: vp.x + dx * factor, y: vp.y + dy * factor })
        }
      }
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)

    return () => {
      window.removeEventListener('mousemove', onMove, true)
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
      cancelAnimationFrame(raf)
    }
  }, [placement, interactionEnabled, addNode, screenToFlowPosition, setPlacement, getViewport, setViewport, domNode])

  // 提示条不等鼠标：选定类型的瞬间就出现。此前它跟预览框一起绑在
  // cursor 上，从菜单到画布的移动空窗里画布毫无反应，用户以为点了个寂寞。
  if (!placement) return null

  const width = NODE_W * zoom
  const height = NODE_H * zoom

  return (
    <>
      {cursor && (
        <div
          style={{
            position: 'fixed',
            left: (() => {
              // 预览限制在画布可视区域内，拖到侧栏时贴边停靠而不是跑到面板上
              const rect = domNode?.getBoundingClientRect()
              if (!rect) return cursor.x - width / 2
              const center = Math.min(Math.max(cursor.x, rect.left + width / 2), rect.right - width / 2)
              return center - width / 2
            })(),
            top: (() => {
              const rect = domNode?.getBoundingClientRect()
              if (!rect) return cursor.y - height / 2
              const center = Math.min(Math.max(cursor.y, rect.top + height / 2), rect.bottom - height / 2)
              return center - height / 2
            })(),
            width,
            height,
            borderRadius: `calc(var(--radius-md, 12px) * ${zoom})`,
            border: '1px dashed var(--brand, #04caf6)',
            background: 'color-mix(in srgb, var(--canvas-node-bg, #171b1f) 70%, transparent)',
            opacity: 0.75,
            pointerEvents: 'none',
            zIndex: 'var(--z-overlay, 90)',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              padding: `${8 * zoom}px ${12 * zoom}px`,
              fontSize: 12 * zoom,
              color: 'var(--text-secondary, #b2bbc5)',
              borderBottom: '1px solid var(--border-l1, #ffffff12)',
              whiteSpace: 'nowrap',
            }}
          >
            {LABEL[placement]}
          </div>
          <div
            style={{
              flex: 1,
              display: 'grid',
              placeItems: 'center',
              color: 'var(--text-tertiary, #89949f)',
              fontSize: 12 * zoom,
            }}
          >
            点击放置
          </div>
        </div>
      )}

      <div
        data-testid="placement-hint"
        style={{
          position: 'fixed',
          left: '50%',
          top: 64,
          transform: 'translateX(-50%)',
          zIndex: 'var(--z-overlay, 90)',
          padding: '6px 14px',
          borderRadius: 'var(--radius-chip, 6px)',
          background: 'var(--controls-bg, #20262b)',
          border: '1px solid var(--border-l2, #ffffff1c)',
          color: 'var(--text-secondary, #b2bbc5)',
          fontSize: 12,
          pointerEvents: 'none',
          whiteSpace: 'nowrap',
        }}
      >
        点击画布放置「{LABEL[placement].replace('节点', '')}」节点 · 靠近边缘自动平移 · ESC 或右键取消
      </div>
    </>
  )
}
