import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { TOUR_STEPS, markOnboardingSeen, type TourStep } from './steps'

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

interface SpotlightBox extends Rect {
  cx: number
  cy: number
  radius: number
  isCircle: boolean
}

type Side = 'top' | 'bottom' | 'left' | 'right'

const DEFAULT_PAD = 8 // 光圈默认留白
const MIN_CIRCLE_RADIUS = 16 // 连接点在缩放后仍保持清晰可辨的最小圆环半径
const CARD_GAP = 14 // 卡片与高亮光圈外缘的间距
const VIEWPORT_MARGIN = 12

export function findTourTarget(selector: string): Element | null {
  const matches = Array.from(document.querySelectorAll(selector))
  if (matches.length === 0) return null
  if (matches.length === 1) return matches[0]

  const vw = window.innerWidth
  const vh = window.innerHeight
  let firstIntersecting: Element | null = null
  let firstSized: Element | null = null

  for (const el of matches) {
    const r = el.getBoundingClientRect()
    if (r.width <= 0 && r.height <= 0) continue
    if (!firstSized) firstSized = el
    const cx = r.left + r.width / 2
    const cy = r.top + r.height / 2
    if (cx >= 0 && cx <= vw && cy >= 0 && cy <= vh) return el
    if (!firstIntersecting && r.right > 0 && r.left < vw && r.bottom > 0 && r.top < vh) {
      firstIntersecting = el
    }
  }
  return firstIntersecting ?? firstSized ?? matches[0]
}

function computeSpotlight(rect: Rect, step: TourStep): SpotlightBox {
  const pad = step.spotlightPadding ?? DEFAULT_PAD
  const cx = rect.x + rect.w / 2
  const cy = rect.y + rect.h / 2
  if (step.spotlightShape === 'circle') {
    const radius = Math.max(MIN_CIRCLE_RADIUS, Math.max(rect.w, rect.h) / 2 + pad)
    return {
      x: cx - radius,
      y: cy - radius,
      w: radius * 2,
      h: radius * 2,
      cx,
      cy,
      radius,
      isCircle: true,
    }
  }
  return {
    x: rect.x - pad,
    y: rect.y - pad,
    w: rect.w + pad * 2,
    h: rect.h + pad * 2,
    cx,
    cy,
    radius: 10,
    isCircle: false,
  }
}

function overlapArea(a: Rect, b: Rect): number {
  const ox = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
  const oy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
  return ox * oy
}

function clamp(v: number, min: number, max: number): number {
  if (max < min) return min
  return Math.max(min, Math.min(v, max))
}

function computeCardPosition(
  spot: SpotlightBox,
  cardSize: { w: number; h: number },
  placement: TourStep['placement'],
  vw: number,
  vh: number,
): { x: number; y: number } {
  const preferred: Side =
    placement === 'top' || placement === 'bottom' || placement === 'left' || placement === 'right'
      ? placement
      : 'bottom'
  const opposite: Record<Side, Side> = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' }
  const order: Side[] = [preferred, opposite[preferred], 'right', 'left', 'bottom', 'top'].filter(
    (side, idx, arr) => arr.indexOf(side) === idx,
  ) as Side[]

  let best = { x: VIEWPORT_MARGIN, y: VIEWPORT_MARGIN, overlap: Number.POSITIVE_INFINITY }

  for (const side of order) {
    let rawX = 0
    let rawY = 0
    if (side === 'top') {
      rawX = spot.cx - cardSize.w / 2
      rawY = spot.y - cardSize.h - CARD_GAP
    } else if (side === 'bottom') {
      rawX = spot.cx - cardSize.w / 2
      rawY = spot.y + spot.h + CARD_GAP
    } else if (side === 'left') {
      rawX = spot.x - cardSize.w - CARD_GAP
      rawY = spot.cy - cardSize.h / 2
    } else {
      rawX = spot.x + spot.w + CARD_GAP
      rawY = spot.cy - cardSize.h / 2
    }

    const x = clamp(rawX, VIEWPORT_MARGIN, vw - cardSize.w - VIEWPORT_MARGIN)
    const y = clamp(rawY, VIEWPORT_MARGIN, vh - cardSize.h - VIEWPORT_MARGIN)
    const cardRect: Rect = { x, y, w: cardSize.w, h: cardSize.h }
    const fitsMainAxis =
      (side === 'top' && rawY >= VIEWPORT_MARGIN)
      || (side === 'bottom' && rawY + cardSize.h <= vh - VIEWPORT_MARGIN)
      || (side === 'left' && rawX >= VIEWPORT_MARGIN)
      || (side === 'right' && rawX + cardSize.w <= vw - VIEWPORT_MARGIN)
    const area = overlapArea(cardRect, spot)

    if (fitsMainAxis && area === 0) {
      return { x, y }
    }
    if (area < best.overlap) {
      best = { x, y, overlap: area }
    }
  }

  return { x: best.x, y: best.y }
}

export function Onboarding({ onFinish }: { onFinish: () => void }) {
  const steps: TourStep[] = TOUR_STEPS
  const [index, setIndex] = useState(0)
  const [rect, setRect] = useState<Rect | null>(null)
  const [missingTarget, setMissingTarget] = useState(false)
  const [visible] = useState(true)
  const cardRef = useRef<HTMLDivElement>(null)
  const [cardSize, setCardSize] = useState({ w: 340, h: 180 })

  const step = steps[index]

  // 定位目标元素、标记高亮状态，并在窗口尺寸或滚动变化时保持同步
  useLayoutEffect(() => {
    if (!step) return
    if (!step.target) {
      setRect(null)
      setMissingTarget(false)
      return
    }
    let activeEl: Element | null = null

    const syncTarget = (allowScroll: boolean) => {
      const nextEl = findTourTarget(step.target!)
      if (activeEl && activeEl !== nextEl) {
        activeEl.removeAttribute('data-tour-active')
      }
      activeEl = nextEl
      if (!activeEl) {
        setRect(null)
        setMissingTarget(true)
        return
      }
      setMissingTarget(false)
      activeEl.setAttribute('data-tour-active', 'true')
      const r = activeEl.getBoundingClientRect()
      setRect({ x: r.left, y: r.top, w: r.width, h: r.height })
      // React Flow 画布里的节点由 transform 定位，scrollIntoView 只对普通可滚动容器生效
      if (allowScroll && !activeEl.closest('.react-flow')) {
        activeEl.scrollIntoView?.({ block: 'center', inline: 'center', behavior: 'smooth' })
      }
    }

    syncTarget(true)
    const onViewportChange = () => syncTarget(false)
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('scroll', onViewportChange, true)
    return () => {
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('scroll', onViewportChange, true)
      activeEl?.removeAttribute('data-tour-active')
    }
  }, [step])

  // 卡片尺寸测量（用于计算位置）
  useLayoutEffect(() => {
    if (!cardRef.current) return
    const r = cardRef.current.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) {
      setCardSize({ w: r.width, h: r.height })
    }
  }, [step, index, missingTarget])

  const next = useCallback(() => {
    if (index + 1 >= steps.length) {
      markOnboardingSeen()
      onFinish()
      return
    }
    setIndex((i) => i + 1)
  }, [index, steps.length, onFinish])

  const prev = useCallback(() => setIndex((i) => Math.max(0, i - 1)), [])

  const skip = useCallback(() => {
    markOnboardingSeen()
    onFinish()
  }, [onFinish])

  // 键盘操作
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Enter' && e.target instanceof HTMLButtonElement) return
      if (e.key === 'Escape') skip()
      else if (e.key === 'ArrowRight' || e.key === 'Enter') next()
      else if (e.key === 'ArrowLeft') prev()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [next, prev, skip])

  if (!visible || !step) return null

  const spot = rect ? computeSpotlight(rect, step) : null

  // 计算卡片位置：基于光圈外缘留白，溢出视口时自动翻边，避免遮挡目标元素
  let cardX = 0
  let cardY = 0
  if (spot) {
    const pos = computeCardPosition(spot, cardSize, step.placement, window.innerWidth, window.innerHeight)
    cardX = pos.x
    cardY = pos.y
  } else {
    cardX = Math.max(VIEWPORT_MARGIN, window.innerWidth / 2 - cardSize.w / 2)
    cardY = Math.max(VIEWPORT_MARGIN, window.innerHeight / 2 - cardSize.h / 2)
  }

  const isFirst = index === 0
  const isLast = index === steps.length - 1

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`新手引导：${step.title}`}
      style={{ position: 'fixed', inset: 0, zIndex: 'var(--z-modal, 80)', pointerEvents: 'none' }}
    >
      {/* 遮罩：用 SVG 挖洞，避免四个 div 拼接的接缝；不响应误点关闭，保留 跳过 / × / Esc */}
      <svg
        data-testid="onboarding-backdrop"
        width="100%"
        height="100%"
        style={{ position: 'absolute', inset: 0, pointerEvents: 'auto' }}
      >
        <defs>
          <mask id="huabu-tour-mask">
            <rect width="100%" height="100%" fill="white" />
            {spot && (
              spot.isCircle ? (
                <circle
                  cx={spot.cx}
                  cy={spot.cy}
                  r={spot.radius}
                  fill="black"
                />
              ) : (
                <rect
                  x={spot.x}
                  y={spot.y}
                  width={spot.w}
                  height={spot.h}
                  rx={spot.radius}
                  fill="black"
                />
              )
            )}
          </mask>
        </defs>
        <rect width="100%" height="100%" fill="rgba(0,0,0,0.72)" mask="url(#huabu-tour-mask)" />
      </svg>

      {/* 高亮描边 */}
      {spot && (
        <div
          data-testid="onboarding-spotlight"
          data-shape={spot.isCircle ? 'circle' : 'rect'}
          style={{
            position: 'absolute',
            left: spot.x,
            top: spot.y,
            width: spot.w,
            height: spot.h,
            boxSizing: 'border-box',
            border: '2px solid var(--brand, #04caf6)',
            borderRadius: spot.isCircle ? '50%' : 'var(--radius-control, 10px)',
            boxShadow: '0 0 0 4px color-mix(in srgb, var(--brand, #04caf6) 22%, transparent)',
            pointerEvents: 'none',
          }}
        />
      )}

      {/* 卡片 */}
      <div
        ref={cardRef}
        style={{
          position: 'absolute',
          left: cardX,
          top: cardY,
          width: 340,
          background: 'var(--float-bg, #191e22)',
          border: '1px solid var(--border-l2, #ffffff1c)',
          borderRadius: 'var(--radius-lg, 14px)',
          padding: 'var(--space-5, 20px)',
          pointerEvents: 'auto',
          boxShadow: '0 12px 40px rgba(0,0,0,0.55)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', marginBottom: 'var(--space-3, 12px)' }}>
          <span
            data-testid="onboarding-step-counter"
            style={{ fontSize: 11, color: 'var(--brand-ink, var(--brand, #04caf6))', letterSpacing: 0.5 }}
          >
            {index + 1} / {steps.length}
          </span>
          <button
            type="button"
            onClick={skip}
            aria-label="关闭引导"
            style={{
              marginLeft: 'auto',
              width: 24,
              height: 24,
              display: 'grid',
              placeItems: 'center',
              background: 'none',
              border: 'none',
              borderRadius: 'var(--radius-chip, 6px)',
              color: 'var(--text-tertiary, #89949f)',
              fontSize: 16,
              cursor: 'pointer',
              lineHeight: 1,
              padding: 0,
            }}
            title="跳过（Esc）"
          >
            ×
          </button>
        </div>

        <h4 style={{ margin: '0 0 var(--space-2, 8px)', fontSize: 14, color: 'var(--text-primary, #f5f7fa)' }}>{step.title}</h4>
        <p
          style={{
            margin: 0,
            fontSize: 12,
            lineHeight: 1.65,
            color: 'var(--text-secondary, #b2bbc5)',
            whiteSpace: 'pre-wrap',
          }}
        >
          {step.body}
        </p>
        {missingTarget && (
          <p
            data-testid="onboarding-fallback-note"
            style={{
              margin: 'var(--space-3, 12px) 0 0',
              padding: 'var(--space-2, 8px) var(--space-3, 12px)',
              borderRadius: 'var(--radius-chip, 6px)',
              border: '1px solid var(--border-l2, #ffffff1c)',
              background: 'var(--surface-raised, #20262b)',
              fontSize: 11,
              lineHeight: 1.55,
              color: 'var(--text-tertiary, #89949f)',
            }}
          >
            {step.emptyHint ?? '当前画布还没有对应元素，添加节点后即可直接操作这一步。'}
          </p>
        )}

        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2, 8px)', marginTop: 'var(--space-4, 16px)' }}>
          {!isFirst && (
            <button type="button" onClick={prev} style={secondaryBtn}>
              上一步
            </button>
          )}
          <div style={{ flex: 1 }} />
          <button type="button" onClick={skip} style={{ ...secondaryBtn, border: 'none', background: 'none' }}>
            跳过
          </button>
          <button type="button" onClick={next} style={primaryBtn}>
            {isLast ? '开始创作' : '下一步'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

const primaryBtn: React.CSSProperties = {
  height: 30,
  padding: '0 var(--space-4, 16px)',
  borderRadius: 'var(--radius-control, 10px)',
  border: 'none',
  background: 'var(--brand, #04caf6)',
  color: 'var(--on-brand, #000000)',
  fontSize: 12,
  cursor: 'pointer',
}

const secondaryBtn: React.CSSProperties = {
  height: 30,
  padding: '0 var(--space-2, 8px)',
  borderRadius: 'var(--radius-control, 10px)',
  border: '1px solid var(--border-l2, #ffffff1c)',
  background: 'transparent',
  color: 'var(--text-secondary, #b2bbc5)',
  fontSize: 12,
  cursor: 'pointer',
}
