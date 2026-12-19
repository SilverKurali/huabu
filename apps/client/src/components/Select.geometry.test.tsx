import { readFileSync } from 'node:fs'

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { Select, type SelectOption } from './Select'

const selectCss = readFileSync('src/components/Select.css', 'utf8')

const OPTIONS: SelectOption[] = Array.from({ length: 20 }, (_, index) => ({
  value: `v${index}`,
  label: `选项 ${index}`,
}))

function viewport(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
}

function rect(left: number, top: number, width = 120, height = 30): DOMRect {
  return {
    left, top, width, height, right: left + width, bottom: top + height,
    x: left, y: top, toJSON: () => ({}),
  } as DOMRect
}

function mountWithRect(initial: DOMRect) {
  let current = initial
  render(<Select ariaLabel="几何选择" value="v0" options={OPTIONS} onChange={() => {}} />)
  const trigger = screen.getByRole('combobox', { name: '几何选择' })
  Object.defineProperty(trigger, 'getBoundingClientRect', { configurable: true, value: () => current })
  return { trigger, update(next: DOMRect) { current = next } }
}

afterEach(cleanup)

describe('Select 视口几何', () => {
  it('向上展开时 maxHeight 使用上方实际空间', () => {
    viewport(800, 500)
    mountWithRect(rect(10, 280))
    fireEvent.click(screen.getByRole('combobox', { name: '几何选择' }))

    const menu = screen.getByRole('listbox')
    expect(menu.style.transform).toBe('translateY(-100%)')
    expect(menu.style.top).toBe('276px')
    expect(getComputedStyle(menu).maxHeight).toBe('268px')
  })

  it('左右两侧都钳回视口，包含负 left 反例', () => {
    viewport(600, 600)
    const { trigger, update } = mountWithRect(rect(-30, 20))
    fireEvent.click(trigger)
    expect(screen.getByRole('listbox').style.left).toBe('8px')

    update(rect(500, 20, 180))
    fireEvent.resize(window)
    expect(screen.getByRole('listbox').style.left).toBe('412px')
  })

  it('resize 与滚动后重新计算位置、方向和最大高度', () => {
    viewport(800, 600)
    const { trigger, update } = mountWithRect(rect(10, 30))
    fireEvent.click(trigger)
    expect(screen.getByRole('listbox').style.top).toBe('64px')

    viewport(900, 500)
    update(rect(790, 280))
    fireEvent.resize(window)
    let menu = screen.getByRole('listbox')
    expect(menu.style.left).toBe('772px')
    expect(menu.style.top).toBe('276px')
    expect(getComputedStyle(menu).maxHeight).toBe('268px')

    update(rect(20, 30))
    fireEvent.scroll(window)
    menu = screen.getByRole('listbox')
    expect(menu.style.left).toBe('20px')
    expect(menu.style.top).toBe('64px')
    expect(menu.style.transform).toBe('')
    expect(getComputedStyle(menu).maxHeight).toBe('320px')
  })

  it('超宽触发器的 menuWidth 与 minWidth 都不超过视口可用宽度', () => {
    const style = document.createElement('style')
    style.textContent = selectCss
    document.head.appendChild(style)
    try {
      viewport(300, 500)
      const { trigger } = mountWithRect(rect(-500, 20, 1000))
      fireEvent.click(trigger)

      const menu = screen.getByRole('listbox')
      expect(menu.style.left).toBe('8px')
      expect(menu.style.minWidth).toBe('284px')
      expect(getComputedStyle(menu).minWidth).toBe('284px')
      expect(getComputedStyle(menu).maxWidth).toBe('calc(100vw - 16px)')
    } finally {
      style.remove()
    }
  })

  it('hover 选择器不被 :where 归零优先级', () => {
    expect(selectCss).toContain('.hb-select:hover:not(:disabled)')
    expect(selectCss).not.toContain(':where(.hb-select:hover')
  })
})
