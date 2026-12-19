import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import { createPortal } from 'react-dom'

import './Select.css'

export interface SelectOption {
  value: string
  label: string
  /** 可选分组标题（相邻同组选项归到一组） */
  group?: string
  disabled?: boolean
}

export interface SelectProps {
  value: string
  options: SelectOption[]
  onChange: (value: string) => void
  ariaLabel?: string
  title?: string
  disabled?: boolean
  id?: string
  testId?: string
  className?: string
  /** 触发按钮的调用方附加样式 */
  style?: CSSProperties
  /** 下拉面板额外样式 */
  menuStyle?: CSSProperties
}

interface MenuPosition {
  left: number
  top: number
  width: number
  maxHeight: number
  placement: 'bottom' | 'top'
}

/**
 * 自绘下拉：替代原生 `<select>`。
 *
 * 为什么不用原生 select：它的弹层由浏览器 / 桌面环境自己绘制，不继承页面 CSS，
 * 深色界面里经常是「白底白字」，个别环境（Linux / Electron / 内嵌 WebView）
 * 甚至会让弹层交互异常。这里用普通按钮 + portal 到 body 的列表，
 * 颜色、层级、裁剪（弹窗/滚动容器里也不会被裁掉）都完全受控。
 *
 * 兼容性约定：
 * - 触发按钮带 `data-value`，测试可直接断言当前值；
 * - 选项是 `role="option"` 按钮，测试用 `getByRole('option', { name })` 点击；
 * - `fireEvent.change` 是原生 select 的测试写法，本组件不支持，迁移时改成点击。
 */
export function Select({
  value,
  options,
  onChange,
  ariaLabel,
  title,
  disabled,
  id,
  testId,
  className,
  style,
  menuStyle,
}: SelectProps) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<MenuPosition | null>(null)
  const [activeIndex, setActiveIndex] = useState(-1)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([])
  const menuId = useId()

  const selected = options.find((option) => option.value === value)
  /**
   * 和原生 `<select>` 对齐：当前值不在选项里（模型下架、目录换了一份）时显示为空，
   * 不把已经选不到的 id 当标签挂在按钮上。
   */
  const shownValue = selected ? value : ''

  function place() {
    const el = triggerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const estimated = Math.min(options.length * 34 + 12, 320)
    const availableWidth = Math.max(0, window.innerWidth - 16)
    const menuWidth = Math.min(Math.max(rect.width, 120), availableWidth)

    // 水平：左右都保留 8px 视口边距，包含触发器本身已经越界的情况。
    const maxLeft = Math.max(8, window.innerWidth - menuWidth - 8)
    const left = Math.max(8, Math.min(rect.left, maxLeft))

    // 4px 菜单间距 + 8px 视口边距；上下都按真实剩余高度限制滚动区域。
    const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - 12)
    const spaceAbove = Math.max(0, rect.top - 12)
    const placement: MenuPosition['placement'] =
      spaceBelow < estimated && spaceAbove > spaceBelow ? 'top' : 'bottom'

    setPos({
      left,
      top: placement === 'top' ? rect.top - 4 : rect.bottom + 4,
      width: menuWidth,
      maxHeight: Math.min(320, placement === 'top' ? spaceAbove : spaceBelow),
      placement,
    })
  }

  function nearestEnabled(start: number, direction: 1 | -1): number {
    if (options.length === 0) return -1
    for (let step = 0; step < options.length; step += 1) {
      const index = ((start + direction * step) % options.length + options.length) % options.length
      if (!options[index]?.disabled) return index
    }
    return -1
  }

  function openMenu(direction: 1 | -1 = 1) {
    if (disabled) return
    place()
    const selectedIndex = options.findIndex((option) => option.value === value && !option.disabled)
    const start = direction === 1 ? 0 : options.length - 1
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : nearestEnabled(start, direction))
    setOpen(true)
  }

  function closeAndFocus() {
    setOpen(false)
    triggerRef.current?.focus()
  }

  function moveActive(direction: 1 | -1) {
    setActiveIndex((current) => {
      const start = current >= 0 ? current + direction : (direction === 1 ? 0 : options.length - 1)
      return nearestEnabled(start, direction)
    })
  }

  function moveToEdge(direction: 1 | -1) {
    setActiveIndex(nearestEnabled(direction === 1 ? 0 : options.length - 1, direction))
  }

  function toggle() {
    if (open) setOpen(false)
    else openMenu()
  }

  function onTriggerKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (disabled) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const direction = event.key === 'ArrowDown' ? 1 : -1
      if (open) moveActive(direction)
      else openMenu(direction)
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      const direction = event.key === 'Home' ? 1 : -1
      if (open) moveToEdge(direction)
      else openMenu(direction)
      return
    }
    if (open && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault()
      const option = options[activeIndex]
      if (option && !option.disabled) choose(option.value)
    }
  }

  function onMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveActive(event.key === 'ArrowDown' ? 1 : -1)
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      moveToEdge(event.key === 'Home' ? 1 : -1)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeAndFocus()
      return
    }
    if (event.key === 'Tab') {
      setOpen(false)
      triggerRef.current?.focus()
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const option = options[activeIndex]
      if (option && !option.disabled) choose(option.value)
    }
  }

  useEffect(() => {
    if (!open) return
    const onDown = (event: Event) => {
      const target = event.target as Node
      if (target instanceof Element && target.closest('[data-share-interaction-boundary]')) return
      if (triggerRef.current?.contains(target)) return
      if (menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      const target = event.target
      const within = target instanceof Node &&
        (triggerRef.current?.contains(target) || menuRef.current?.contains(target))
      if (within) closeAndFocus()
      else setOpen(false)
    }
    const reposition = () => {
      if (document.querySelector('[data-share-interaction-boundary]')) return
      place()
    }
    // capture 阶段：React Flow 节点拖拽 / 画布平移会在目标元素上 stopPropagation，
    // 冒泡到 window 的 mousedown 被吃掉 → 点画布收不起来。capture 在事件到达目标前
    // 就先跑，任何 stopPropagation 都拦不住。
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', reposition, true)
    window.addEventListener('resize', reposition)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', reposition, true)
      window.removeEventListener('resize', reposition)
    }
    // place 只读 ref/options，不放进依赖里避免每次渲染重绑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, options.length])

  useEffect(() => {
    if (!open || activeIndex < 0) return
    const option = optionRefs.current[activeIndex]
    option?.focus()
    option?.scrollIntoView?.({ block: 'nearest' })
  }, [open, activeIndex])

  function choose(next: string) {
    onChange(next)
    closeAndFocus()
  }

  const groups: { name?: string; items: { option: SelectOption; index: number }[] }[] = []
  options.forEach((option, index) => {
    const last = groups[groups.length - 1]
    const item = { option, index }
    if (last && last.name === option.group) last.items.push(item)
    else groups.push({ name: option.group, items: [item] })
  })

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${menuId}-listbox` : undefined}
        aria-label={ariaLabel}
        title={title}
        disabled={disabled}
        id={id}
        data-testid={testId}
        data-value={shownValue}
        className={['hb-select', className].filter(Boolean).join(' ')}
        onClick={toggle}
        onKeyDown={onTriggerKeyDown}
        style={style}
      >
        <span className="hb-select-label">{selected?.label ?? ''}</span>
        <span aria-hidden="true" className="hb-select-caret">
          <svg
            width="9"
            height="9"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M6 9l6 6 6-6" />
          </svg>
        </span>
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={menuRef}
            id={`${menuId}-listbox`}
            role="listbox"
            aria-label={ariaLabel}
            className="hb-select-menu"
            onKeyDown={onMenuKeyDown}
            style={{
              left: pos.left,
              top: pos.top,
              minWidth: pos.width,
              maxHeight: pos.maxHeight,
              transform: pos.placement === 'top' ? 'translateY(-100%)' : undefined,
              ...menuStyle,
            }}
          >
            {groups.map((group) => (
              <div key={group.name ?? '__default'}>
                {group.name ? (
                  <div className="hb-select-group-label">{group.name}</div>
                ) : null}
                {group.items.map(({ option, index }) => (
                  <button
                    key={option.value}
                    ref={(element) => { optionRefs.current[index] = element }}
                    type="button"
                    role="option"
                    aria-selected={option.value === value}
                    data-value={option.value}
                    data-active={activeIndex === index || undefined}
                    disabled={option.disabled}
                    className="hb-select-option"
                    onClick={() => choose(option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </>
  )
}
