/**
 * 顶栏的「工作台」入口：两个工作台都能从空状态打开（用户自己导入本地文件）。
 *
 * 这里只负责「打开」，不预置素材；带素材的入口在节点卡片和素材库上。
 */
import { useEffect, useRef, useState } from 'react'

import { openStudio } from '@/studios/session'
import type { StudioKind } from '@/studios/types'

const ITEMS: { kind: StudioKind; label: string; hint: string }[] = [
  { kind: 'photo', label: '图像编辑台', hint: 'PhotoCraft · 图层/蒙版/导出 PNG' },
  { kind: 'film', label: '视频剪辑台', hint: 'FilmCraft · 时间线/剪切/导出 MP4' },
  { kind: 'director3d', label: '3D 导演台', hint: 'three.js · 站位/机位/光位参考图' },
]

export function StudioMenu() {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const initialFocusRef = useRef<'first' | 'last'>('first')

  useEffect(() => {
    if (!open) return
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
    const initialItem = initialFocusRef.current === 'last' ? items?.[items.length - 1] : items?.[0]
    initialItem?.focus()
    const onDown = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [open])

  function closeAndFocus() {
    setOpen(false)
    triggerRef.current?.focus()
  }

  function select(kind: StudioKind) {
    closeAndFocus()
    openStudio(kind)
  }

  function onTriggerKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    initialFocusRef.current = event.key === 'ArrowUp' ? 'last' : 'first'
    setOpen(true)
  }

  function onMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeAndFocus()
      return
    }
    if (event.key === 'Tab') {
      closeAndFocus()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
    )
    if (items.length === 0) return
    event.preventDefault()
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : event.key === 'ArrowDown'
          ? (current + 1 + items.length) % items.length
          : (current - 1 + items.length) % items.length
    items[next]?.focus()
  }

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button
        ref={triggerRef}
        id="studio-menu-trigger"
        type="button"
        data-testid="studio-menu-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="studio-menu"
        onClick={() => {
          initialFocusRef.current = 'first'
          setOpen((value) => !value)
        }}
        onKeyDown={onTriggerKeyDown}
        style={{
          padding: '4px 10px',
          borderRadius: 'var(--radius-chip, 6px)',
          background: open ? 'var(--float-bg, #191e22)' : 'var(--controls-bg, #20262b)',
          color: 'var(--text-primary, #f5f7fa)',
          fontSize: 12,
          border: '1px solid var(--border-l1, #ffffff12)',
          cursor: 'pointer',
          fontFamily: 'inherit',
        }}
        title="打开内置工作台（本地编辑，不扣模型积分）"
      >
        工作台
      </button>
      {open && (
        <div
          ref={menuRef}
          id="studio-menu"
          role="menu"
          aria-labelledby="studio-menu-trigger"
          onKeyDown={onMenuKeyDown}
          style={{
            position: 'absolute',
            top: 34,
            right: 0,
            width: 260,
            padding: 6,
            borderRadius: 'var(--radius-button, 10px)',
            background: 'var(--float-bg, #191e22)',
            border: '1px solid var(--border-l2, #ffffff1c)',
            boxShadow: '0 12px 28px rgba(0,0,0,0.45)',
            zIndex: 'var(--z-overlay, 90)',
          }}
        >
          {ITEMS.map((item) => (
            <button
              key={item.kind}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => select(item.kind)}
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'flex-start',
                gap: 2,
                width: '100%',
                padding: '8px 10px',
                borderRadius: 'var(--radius-control, 10px)',
                border: 'none',
                background: 'transparent',
                color: 'var(--text-primary, #f5f7fa)',
                cursor: 'pointer',
                fontFamily: 'inherit',
                textAlign: 'left',
              }}
            >
              <span style={{ fontSize: 13 }}>{item.label}</span>
              <span style={{ fontSize: 11, color: 'var(--text-tertiary, #89949f)' }}>{item.hint}</span>
            </button>
          ))}
          <div style={{ fontSize: 11, color: 'var(--text-tertiary, #89949f)', padding: '6px 10px 2px' }}>
            也可以在图片/视频节点上直接带素材打开
          </div>
        </div>
      )}
    </div>
  )
}
