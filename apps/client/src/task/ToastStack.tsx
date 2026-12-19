import { useEffect, useRef, useState } from 'react'

import { Tooltip } from '@/components/Tooltip'

import { useTaskStore, type TaskNotice } from './store'
import { describeError } from './upstreamErrors'

import './ToastStack.css'

type Corner = 'top-right' | 'top-left'

interface Placement {
  corner: Corner
  /** 距视口顶部的落点：窄屏顶栏会换成两行，固定 60px 会压住第二行的「运行全部」 */
  top: number
}

/**
 * 落点：横向看右侧有没有被侧栏/抽屉吃掉，纵向看顶栏实际有多高。
 *
 * C3 的根因是 `top: 60` 写死：≤1280px 时 `.tb-bar` 换成两行（运行组独占第二行），
 * 顶栏实际高度 90px 上下，toast 就压在「运行全部」上。这里量顶栏的真实下沿，
 * 换行、项目名过长、缩放都不会再撞车；量不到（没有顶栏的界面）才退回 60。
 */
function usePlacement(drawerOpen: boolean): Placement {
  const [placement, setPlacement] = useState<Placement>({ corner: 'top-right', top: 60 })

  useEffect(() => {
    const measure = () => {
      const bar = document.querySelector('.tb-bar')
      const barBottom = bar ? bar.getBoundingClientRect().bottom : 0
      const top = Math.max(60, Math.round(barBottom) + 8)

      const flow = document.querySelector('.react-flow')
      const right = flow ? flow.getBoundingClientRect().right : window.innerWidth
      const occupied = window.innerWidth - right
      // 右侧被侧栏（320）或抽屉占据时挪到左上，阈值取 260 留余量
      const corner: Corner = occupied > 260 || drawerOpen ? 'top-left' : 'top-right'
      setPlacement((prev) => (prev.corner === corner && prev.top === top ? prev : { corner, top }))
    }
    measure()
    const ro = new ResizeObserver(measure)
    const flow = document.querySelector('.react-flow')
    if (flow) ro.observe(flow)
    const bar = document.querySelector('.tb-bar')
    if (bar) ro.observe(bar)
    window.addEventListener('resize', measure)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [drawerOpen])

  return placement
}

/** 颜色只取自令牌：状态色在自定义主题下也要跟着变 */
const STATUS_META: Record<
  TaskNotice['status'],
  { dot: string; label: string; ring: string }
> = {
  running: { dot: 'var(--brand, #04caf6)', label: '正在生成', ring: 'var(--border-l2, #ffffff1c)' },
  succeeded: { dot: 'var(--success, #22c55e)', label: '生成完成', ring: 'var(--border-l2, #ffffff1c)' },
  failed: {
    dot: 'var(--danger, #ef4444)',
    label: '任务错误',
    ring: 'color-mix(in srgb, var(--danger, #ef4444) 40%, transparent)',
  },
}

export function ToastStack() {
  const notices = useTaskStore((s) => s.notices)
  const dismiss = useTaskStore((s) => s.dismiss)
  const openDrawer = useTaskStore((s) => s.openDrawer)
  const drawerOpen = useTaskStore((s) => s.drawerOpen)
  const { corner, top } = usePlacement(drawerOpen)
  const shown = notices.slice(-4)
  const listRef = useRef<HTMLDivElement>(null)

  if (shown.length === 0) return null

  const horizontal = corner === 'top-right' ? { right: 16 } : { left: 16 }

  return (
    <div
      ref={listRef}
      style={{
        position: 'fixed',
        top,
        ...horizontal,
        zIndex: 'var(--z-toast, 100)',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        width: 300,
        pointerEvents: 'none',
      }}
    >
      {shown.map((n) => {
        const meta = STATUS_META[n.status]
        return (
          <div
            key={n.id}
            style={{
              pointerEvents: 'auto',
              display: 'flex',
              alignItems: 'flex-start',
              gap: 10,
              padding: '10px 12px',
              borderRadius: 'var(--radius-md, 12px)',
              background: 'var(--float-bg, #191e22)',
              border: `1px solid ${meta.ring}`,
              boxShadow: '0 10px 28px rgba(0,0,0,0.5)',
            }}
          >
            <span
              className="toast-status-dot"
              data-status={n.status}
              style={{
                marginTop: 4,
                width: 8,
                height: 8,
                borderRadius: '50%',
                background: meta.dot,
                flex: '0 0 auto',
              }}
            />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div
                style={{
                  fontSize: 13,
                  color: n.status === 'failed' ? 'var(--danger, #ef4444)' : 'var(--text-primary, #f5f7fa)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {meta.label}
                <span style={{ color: 'var(--text-tertiary, #89949f)', marginLeft: 6, fontSize: 12 }}>
                  {n.nodeTitle}
                </span>
              </div>
              {n.status === 'failed' ? (
                <div
                  style={{
                    marginTop: 3,
                    fontSize: 11,
                    color: 'var(--text-tertiary, #89949f)',
                    lineHeight: 1.5,
                    display: '-webkit-box',
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: 'vertical',
                    overflow: 'hidden',
                  }}
                >
                  {describeError(n)}
                </div>
              ) : (
                <div
                  style={{
                    marginTop: 3,
                    fontSize: 11,
                    color: n.billingWarning ? 'var(--warning, #f59e0b)' : 'var(--text-tertiary, #89949f)',
                    lineHeight: 1.5,
                  }}
                >
                  {n.status === 'running'
                    ? `${n.modelId} · 请稍候`
                    : n.billingWarning || '结果已写入画布'}
                </div>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 2, flex: '0 0 auto' }}>
              {/*
               * 失败通知多一个「详情」入口：× 只负责关闭，含义不再随状态变化
               * （C10：同一个位置同一个符号，昨天是关闭、今天是查看，用户没法形成习惯）。
               */}
              {n.status === 'failed' && (
                <Tooltip content="查看失败原因与原始信息">
                  <button
                    type="button"
                    onClick={() => openDrawer(n.id)}
                    aria-label="查看详情"
                    style={linkBtn}
                  >
                    详情
                  </button>
                </Tooltip>
              )}
              <Tooltip content="关闭这条通知">
                <button
                  type="button"
                  onClick={() => dismiss(n.id)}
                  aria-label="关闭"
                  style={{
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--text-tertiary, #89949f)',
                    cursor: 'pointer',
                    fontSize: 14,
                    lineHeight: 1,
                    padding: 2,
                  }}
                >
                  ×
                </button>
              </Tooltip>
            </div>
          </div>
        )
      })}
    </div>
  )
}

const linkBtn: React.CSSProperties = {
  border: 'none',
  background: 'transparent',
  color: 'var(--text-secondary, #b2bbc5)',
  cursor: 'pointer',
  fontSize: 11,
  lineHeight: 1,
  padding: '2px 4px',
  borderRadius: 'var(--radius-control, 10px)',
}
