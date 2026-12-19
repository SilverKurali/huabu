import { useEffect, useRef } from 'react'

import { updateSelectionByDrag } from './waveform'

import './WaveformTimeline.css'

export interface WaveformMark {
  ratio: number
  kind: 'start' | 'end' | 'cut'
}

export interface WaveformSelection {
  start: number
  end: number
}

export interface DraggableMark {
  id: string
  ratio: number
}

type DragMode = 'start' | 'end' | 'move' | 'mark'

/** 命中阈值（像素）：边缘手柄与标记共用 */
const HIT_PX = 8

type Rgba = { r: number; g: number; b: number; a: number }

function parseCanvasColor(value: string): Rgba | null {
  const color = value.trim()
  const hex = color.match(/^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i)?.[1]
  if (hex) {
    const expanded = hex.length <= 4 ? hex.split('').map((part) => part + part).join('') : hex
    return {
      r: Number.parseInt(expanded.slice(0, 2), 16),
      g: Number.parseInt(expanded.slice(2, 4), 16),
      b: Number.parseInt(expanded.slice(4, 6), 16),
      a: expanded.length === 8 ? Number.parseInt(expanded.slice(6, 8), 16) / 255 : 1,
    }
  }
  const rgb = color.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i)
  if (!rgb) return null
  return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]), a: rgb[4] === undefined ? 1 : Number(rgb[4]) }
}

function resolvedColor(probe: HTMLSpanElement | null, token: string, fallback: string): string {
  if (!probe) return fallback
  try {
    probe.style.color = `var(${token}, ${fallback})`
    const computed = window.getComputedStyle(probe).color.trim()
    return parseCanvasColor(computed) ? computed : fallback
  } catch {
    return fallback
  }
}

function withAlpha(color: string, alpha: number): string {
  const parsed = parseCanvasColor(color)
  if (!parsed) return color
  const nextAlpha = Number((parsed.a * alpha).toFixed(3))
  return `rgba(${parsed.r}, ${parsed.g}, ${parsed.b}, ${nextAlpha})`
}

/**
 * 波形时间轴：Canvas 渲染峰值包络 + 选区高亮 + 边缘手柄 + 播放头 + 标记。
 *
 * 三种模式（互斥）：
 * - `selection`：拖左边缘改入点、右边缘改出点、中间平移；点击选区外 `onSeek`。
 * - `draggableMarks`：点击空白 `onClickAdd`、拖标记 `onMarkMove`。
 * - 否则只读：渲染 `marks` + 点击 `onSeek`。
 */
export function WaveformTimeline({
  peaks,
  progress,
  marks,
  selection,
  draggableMarks,
  onSeek,
  onSelectionChange,
  onMarkMove,
  onClickAdd,
}: {
  peaks: number[]
  progress: number
  marks: WaveformMark[]
  selection?: WaveformSelection
  draggableMarks?: DraggableMark[]
  onSeek: (ratio: number) => void
  onSelectionChange?: (start: number, end: number) => void
  onMarkMove?: (id: string, ratio: number) => void
  onClickAdd?: (ratio: number) => void
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const probeRef = useRef<HTMLSpanElement | null>(null)
  const drawRef = useRef<() => void>(() => {})
  const stateRef = useRef({
    progress,
    marks,
    selection,
    draggableMarks,
    dragMode: null as DragMode | null,
    dragMarkId: null as string | null,
    dragStartRatio: 0,
    dragStartSel: { start: 0, end: 0 },
  })
  stateRef.current.progress = progress
  stateRef.current.marks = marks
  stateRef.current.selection = selection
  stateRef.current.draggableMarks = draggableMarks

  // 重绘：波形 + 选区/标记 + 手柄 + 播放头；主题写入后在下一帧取新计算色。
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const draw = () => {
      const brand = resolvedColor(probeRef.current, '--brand', '#04caf6')
      const success = resolvedColor(probeRef.current, '--success', '#22c55e')
      const warning = resolvedColor(probeRef.current, '--warning', '#f59e0b')
      const danger = resolvedColor(probeRef.current, '--danger', '#ef4444')
      const textPrimary = resolvedColor(probeRef.current, '--text-primary', '#f5f7fa')
      const dpr = window.devicePixelRatio || 1
      const rect = canvas.getBoundingClientRect()
      const w = Math.max(1, Math.floor(rect.width * dpr))
      const h = Math.max(1, Math.floor(rect.height * dpr))
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
      }

      ctx.clearRect(0, 0, w, h)
      const bars = peaks.length
      const barWidth = w / bars

      ctx.fillStyle = brand
      for (let i = 0; i < bars; i += 1) {
        const peak = Math.max(0.02, peaks[i] ?? 0)
        const barH = peak * (h - 4)
        ctx.fillRect(i * barWidth, (h - barH) / 2, Math.max(1, barWidth - 1), barH)
      }

      const sel = stateRef.current.selection
      const dragMarks = stateRef.current.draggableMarks
      if (dragMarks && dragMarks.length > 0) {
        for (const mark of dragMarks) {
          const x = Math.max(0, Math.min(1, mark.ratio)) * w
          ctx.fillStyle = warning
          ctx.fillRect(x - 1, 0, 3, h)
        }
      } else if (sel && onSelectionChange) {
        const sx = sel.start * w
        const ex = sel.end * w
        ctx.fillStyle = 'rgba(0, 0, 0, 0.35)'
        ctx.fillRect(0, 0, sx, h)
        ctx.fillRect(ex, 0, w - ex, h)
        ctx.fillStyle = withAlpha(brand, 0.18)
        ctx.fillRect(sx, 0, ex - sx, h)
        ctx.fillStyle = success
        ctx.fillRect(sx - 1, 0, 3, h)
        ctx.fillStyle = danger
        ctx.fillRect(ex - 1, 0, 3, h)
      } else {
        const kindColor: Record<WaveformMark['kind'], string> = { start: success, end: danger, cut: warning }
        for (const mark of stateRef.current.marks) {
          const x = Math.max(0, Math.min(1, mark.ratio)) * w
          ctx.fillStyle = kindColor[mark.kind]
          ctx.fillRect(x - 1, 0, 2, h)
        }
      }

      const px = Math.max(0, Math.min(1, stateRef.current.progress)) * w
      ctx.fillStyle = textPrimary
      ctx.fillRect(px - 1, 0, 2, h)
    }

    drawRef.current = draw
    draw()
  }, [peaks, progress, selection, marks, draggableMarks, onSelectionChange])

  useEffect(() => {
    let frame: number | undefined
    const observer = new MutationObserver(() => {
      if (frame !== undefined) window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(() => {
        frame = undefined
        drawRef.current()
      })
    })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] })
    return () => {
      observer.disconnect()
      if (frame !== undefined) window.cancelAnimationFrame(frame)
    }
  }, [])

  const ratioAt = (event: React.PointerEvent<HTMLCanvasElement>): number => {
    const rect = canvasRef.current!.getBoundingClientRect()
    return Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
  }

  const pxAt = (ratio: number): number => {
    const rect = canvasRef.current!.getBoundingClientRect()
    return ratio * rect.width
  }

  /** 命中检测：标记优先，其次选区边缘/中间 */
  const hitTest = (ratio: number): { mode: DragMode; markId?: string } | null => {
    const dragMarks = stateRef.current.draggableMarks
    if (dragMarks && dragMarks.length > 0) {
      for (const mark of dragMarks) {
        if (Math.abs(pxAt(ratio) - pxAt(mark.ratio)) <= HIT_PX) {
          return { mode: 'mark', markId: mark.id }
        }
      }
      return null
    }
    const sel = stateRef.current.selection
    if (sel && onSelectionChange) {
      const sx = pxAt(sel.start)
      const ex = pxAt(sel.end)
      const px = pxAt(ratio)
      if (Math.abs(px - sx) <= HIT_PX) return { mode: 'start' }
      if (Math.abs(px - ex) <= HIT_PX) return { mode: 'end' }
      if (px > sx && px < ex) return { mode: 'move' }
    }
    return null
  }

  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const ratio = ratioAt(event)
    const hit = hitTest(ratio)
    if (hit) {
      stateRef.current.dragMode = hit.mode
      stateRef.current.dragMarkId = hit.markId ?? null
      stateRef.current.dragStartRatio = ratio
      const sel = stateRef.current.selection
      stateRef.current.dragStartSel = sel ? { start: sel.start, end: sel.end } : { start: 0, end: 0 }
      event.currentTarget.setPointerCapture(event.pointerId)
      return
    }
    // 空白处：标记模式 → 添加分割点；否则跳播
    if (onClickAdd) onClickAdd(ratio)
    else onSeek(ratio)
  }

  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const mode = stateRef.current.dragMode
    if (!mode) return
    const ratio = ratioAt(event)
    const { dragStartRatio, dragStartSel } = stateRef.current
    if (mode === 'mark') {
      const id = stateRef.current.dragMarkId
      if (id && onMarkMove) onMarkMove(id, ratio)
      return
    }
    if (onSelectionChange) {
      const next = updateSelectionByDrag(mode, ratio, dragStartRatio, dragStartSel)
      onSelectionChange(next.start, next.end)
    }
  }

  const onPointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    stateRef.current.dragMode = null
    stateRef.current.dragMarkId = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  return (
    <>
      <span ref={probeRef} className="wf-color-probe" aria-hidden="true" />
      <canvas
        ref={canvasRef}
        className="wf-canvas"
        data-testid="waveform-timeline"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
      />
    </>
  )
}
