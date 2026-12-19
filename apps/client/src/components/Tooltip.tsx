import {
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
} from 'react'
import { createPortal } from 'react-dom'

import './Tooltip.css'

interface TooltipChildProps {
  'aria-describedby'?: string
  disabled?: boolean
}

/**
 * 最后一次"有人动手"是鼠标/触摸还是键盘——全局的，不是某个气泡私有的。
 *
 * 为什么要这个：浏览器点一个按钮会先把焦点给它（mousedown → focus → click），
 * 于是"点一下"也会走 onFocus 把气泡点亮；焦点又一直停在那颗按钮上，没有任何事件
 * 清它，气泡就挂死在屏幕上（资源菜单打开时把焦点交给首项，最典型）。
 * 焦点还可能是别处点击挪过来的——下拉触发器被点时，菜单项才刚挂载，收不到那次
 * mousedown，所以只能在 document 上记账，按浏览器 :focus-visible 的口径分档：
 * 指针带出来的焦点不弹提示，键盘（Tab / 方向键）带出来的才弹。
 */
let pointerModality = false

if (typeof document !== 'undefined') {
  const markPointer = () => { pointerModality = true }
  const markKeyboard = () => { pointerModality = false }
  document.addEventListener('pointerdown', markPointer, true)
  document.addEventListener('mousedown', markPointer, true)
  document.addEventListener('keydown', markKeyboard, true)
}

export function Tooltip({ children, content, className = '' }: {
  children: ReactElement<TooltipChildProps>
  content: string
  className?: string
}) {
  const id = useId()
  const rootRef = useRef<HTMLSpanElement>(null)
  const tooltipRef = useRef<HTMLSpanElement>(null)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [position, setPosition] = useState({ top: 0, left: 0 })
  const disabled = Boolean(children.props.disabled)
  const describedBy = [children.props['aria-describedby'], id].filter(Boolean).join(' ')
  const visible = (hovered || focused) && !dismissed

  const updatePosition = useCallback(() => {
    const anchor = rootRef.current?.getBoundingClientRect()
    if (!anchor) return
    const tooltipRect = tooltipRef.current?.getBoundingClientRect()
    const width = tooltipRect?.width ?? 0
    const height = tooltipRect?.height ?? 0
    const gap = 6
    const margin = 8
    const center = anchor.left + anchor.width / 2
    const left = Math.min(
      Math.max(center, width / 2 + margin),
      window.innerWidth - width / 2 - margin,
    )
    const below = anchor.bottom + gap
    const top = below + height + margin <= window.innerHeight
      ? below
      : Math.max(margin, anchor.top - height - gap)
    setPosition((current) => (
      current.top === top && current.left === left ? current : { top, left }
    ))
  }, [])

  useLayoutEffect(() => {
    if (!visible) return
    tooltipRef.current?.removeAttribute('inert')
    updatePosition()
  }, [visible, content, updatePosition])

  useEffect(() => {
    if (!visible) return
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [visible, updatePosition])

  function containsInterestTarget(target: EventTarget | null): boolean {
    return target instanceof Node && Boolean(
      rootRef.current?.contains(target) || tooltipRef.current?.contains(target),
    )
  }

  function onMouseEnter() {
    setHovered(true)
    setDismissed(false)
  }

  function onMouseLeave(event: MouseEvent<HTMLSpanElement>) {
    if (containsInterestTarget(event.relatedTarget)) return
    setHovered(false)
    if (!focused) setDismissed(false)
  }

  function onFocus() {
    // 指针点出来的焦点只负责"能聚焦"，不负责弹提示：否则点一下按钮气泡就挂住
    if (pointerModality) return
    setFocused(true)
    setDismissed(false)
  }

  function onBlur(event: FocusEvent<HTMLSpanElement>) {
    if (containsInterestTarget(event.relatedTarget)) return
    setFocused(false)
    if (!hovered) setDismissed(false)
  }

  function onKeyDown(event: KeyboardEvent<HTMLSpanElement>) {
    if (event.key !== 'Escape' || !visible) return
    event.preventDefault()
    event.stopPropagation()
    setDismissed(true)
  }

  const interestHandlers = {
    onMouseEnter,
    onMouseLeave,
    onFocus,
    onBlur,
    onKeyDown,
  }

  return (
    <>
      <span
        ref={rootRef}
        className={`ui-tooltip${className ? ` ${className}` : ''}`}
        tabIndex={disabled ? 0 : undefined}
        aria-describedby={disabled ? id : undefined}
        data-disabled-trigger={disabled ? 'true' : undefined}
        {...interestHandlers}
      >
        {cloneElement(children, {
          'aria-describedby': disabled ? children.props['aria-describedby'] : describedBy,
        })}
      </span>
      {createPortal(
        <span
          ref={tooltipRef}
          id={id}
          role="tooltip"
          aria-label={visible ? undefined : content}
          className="ui-tooltip__content"
          hidden={!visible}
          style={{ top: position.top, left: position.left }}
          {...interestHandlers}
        >
          {visible ? content : null}
        </span>,
        document.body,
      )}
    </>
  )
}
