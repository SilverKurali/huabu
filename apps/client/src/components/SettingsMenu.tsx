import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { resetOnboarding } from '@/onboarding/steps'
import { BUILD_INFO, formatBuildDetail, formatBuildShort, type BuildInfo } from '@/build'

/** 顶栏齿轮：重看引导、查看版本等本地设置 */
export function SettingsMenu({
  onReplayTour,
  build = BUILD_INFO,
}: {
  onReplayTour: () => void
  /** 受控覆盖：默认用编译期注入的自身构建身份（测试据此覆盖未知/脏构建） */
  build?: BuildInfo
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ left: 0, top: 0 })

  useEffect(() => {
    if (!open) return
    function place() {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
      const width = 200
      const maxLeft = Math.max(8, window.innerWidth - width - 8)
      setPosition({
        left: Math.max(8, Math.min(rect.right - width, maxLeft)),
        top: rect.bottom + 6,
      })
    }
    function onDown(e: MouseEvent) {
      const target = e.target as Node
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    place()
    window.addEventListener('mousedown', onDown)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open])

  return (
    <div style={{ position: 'relative' }}>
      <button
        ref={triggerRef}
        onClick={() => setOpen((v) => !v)}
        title="设置"
        style={{
          width: 28,
          height: 28,
          display: 'grid',
          placeItems: 'center',
          border: '1px solid var(--border-l2, #ffffff1c)',
          borderRadius: 'var(--radius-control, 10px)',
          background: open ? 'var(--controls-bg, #20262b)' : 'transparent',
          color: 'var(--text-secondary, #b2bbc5)',
          cursor: 'pointer',
        }}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        >
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 11-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 110-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06A1.65 1.65 0 009 4.6a1.65 1.65 0 001-1.51V3a2 2 0 114 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 110 4h-.09a1.65 1.65 0 00-1.51 1z" />
        </svg>
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          style={{
            position: 'fixed',
            left: position.left,
            top: position.top,
            width: 200,
            padding: 'var(--space-2, 8px)',
            background: 'var(--float-bg, #191e22)',
            border: '1px solid var(--border-l2, #ffffff1c)',
            borderRadius: 'var(--radius-control, 10px)',
            boxShadow: '0 12px var(--space-8, 32px) rgba(0,0,0,0.5)',
            zIndex: 'var(--z-overlay, 90)',
          }}
        >
          <button
            onClick={() => {
              setOpen(false)
              resetOnboarding()
              onReplayTour()
            }}
            style={itemStyle}
            onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--controls-bg, #20262b)')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
          >
            重新观看新手引导
          </button>
          <div
            title={formatBuildDetail(build)}
            style={{
              padding: 'var(--space-2, 8px) var(--space-3, 12px)',
              fontSize: 11,
              color: 'var(--text-tertiary, #89949f)',
              borderTop: '1px solid var(--border-l1, #ffffff12)',
              marginTop: 'var(--space-1, 4px)',
            }}
          >
            {formatBuildShort(build)}
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}

const itemStyle: React.CSSProperties = {
  display: 'block',
  width: '100%',
  textAlign: 'left',
  padding: 'var(--space-2, 8px) var(--space-3, 12px)',
  border: 'none',
  borderRadius: 'var(--radius-control, 10px)',
  background: 'transparent',
  color: 'var(--text-primary, #f5f7fa)',
  fontSize: 12,
  cursor: 'pointer',
  fontFamily: 'inherit',
}
