import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Select, type SelectOption } from './Select'

const OPTIONS: SelectOption[] = [
  { value: '1:1', label: '1:1' },
  { value: '4:3', label: '4:3' },
  { value: '3:4', label: '3:4' },
  { value: '2:3', label: '2:3' },
]

function renderSelect(options = OPTIONS, value = '4:3') {
  const onChange = vi.fn()
  render(<Select ariaLabel="画面比例" value={value} options={options} onChange={onChange} />)
  return { onChange, trigger: screen.getByRole('combobox', { name: '画面比例' }) }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Select 键盘与焦点', () => {
  it('方向键打开并移动，Enter 选择后关闭且焦点归还触发按钮', () => {
    const { onChange, trigger } = renderSelect()

    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(screen.getByRole('option', { name: '4:3' })).toHaveFocus()

    fireEvent.keyDown(screen.getByRole('option', { name: '4:3' }), { key: 'ArrowDown' })
    expect(screen.getByRole('option', { name: '3:4' })).toHaveFocus()

    fireEvent.keyDown(screen.getByRole('option', { name: '3:4' }), { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith('3:4')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it('Home/End 跳首尾，方向移动跳过禁用项', () => {
    const options = OPTIONS.map((option) => ({ ...option, disabled: option.value === '4:3' }))
    const { trigger } = renderSelect(options, '1:1')

    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    fireEvent.keyDown(screen.getByRole('option', { name: '1:1' }), { key: 'ArrowDown' })
    expect(screen.getByRole('option', { name: '3:4' })).toHaveFocus()

    fireEvent.keyDown(screen.getByRole('option', { name: '3:4' }), { key: 'End' })
    expect(screen.getByRole('option', { name: '2:3' })).toHaveFocus()

    fireEvent.keyDown(screen.getByRole('option', { name: '2:3' }), { key: 'Home' })
    expect(screen.getByRole('option', { name: '1:1' })).toHaveFocus()
  })

  it('焦点已进入其它弹层时，Esc 只收起下拉，不抢回焦点', () => {
    const { trigger } = renderSelect()
    const outside = document.createElement('button')
    document.body.appendChild(outside)

    fireEvent.click(trigger)
    outside.focus()
    fireEvent.keyDown(outside, { key: 'Escape' })

    expect(screen.queryByRole('listbox')).toBeNull()
    expect(outside).toHaveFocus()

    fireEvent.click(trigger)
    outside.focus()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(outside).toHaveFocus()
    outside.remove()
  })

  it('Esc 关闭并归还焦点，鼠标选择也一样', () => {
    const { onChange, trigger } = renderSelect()

    fireEvent.click(trigger)
    fireEvent.keyDown(screen.getByRole('option', { name: '4:3' }), { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(trigger).toHaveFocus()

    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('option', { name: '2:3' }))
    expect(onChange).toHaveBeenCalledWith('2:3')
    expect(trigger).toHaveFocus()
  })
})
