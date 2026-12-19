import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function loadTooltip() {
  const module = await vi.importActual<typeof import('./Tooltip')>('./Tooltip').catch(() => null)
  expect(module).not.toBeNull()
  return module!.Tooltip
}

describe('Tooltip', () => {
  it('focus 显示、Escape 关闭且不移动焦点，触发器保留并合并 ARIA 描述', async () => {
    const Tooltip = await loadTooltip()
    render(
      <>
        <span id="outside-hint">已有描述</span>
        <Tooltip content="保存到当前画布">
          <button type="button" aria-describedby="outside-hint">保存</button>
        </Tooltip>
      </>,
    )
    const trigger = screen.getByRole('button', { name: '保存' })
    const tooltip = screen.getByRole('tooltip', { hidden: true })
    expect(tooltip).toHaveAttribute('aria-label', '保存到当前画布')
    expect(trigger).toHaveAttribute('aria-describedby', `outside-hint ${tooltip.id}`)

    act(() => trigger.focus())
    fireEvent.focus(trigger)
    expect(tooltip).toBeVisible()
    expect(trigger).toHaveAccessibleDescription('已有描述 保存到当前画布')
    expect(tooltip).not.toHaveAttribute('aria-label')
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(tooltip).not.toBeVisible()
    expect(tooltip).toHaveAttribute('aria-label', '保存到当前画布')
    expect(trigger).toHaveFocus()

    fireEvent.blur(trigger)
    fireEvent.focus(trigger)
    expect(tooltip).toBeVisible()
  })

  it('hover 可读，指针移到提示本体不消失，移出后才关闭', async () => {
    const Tooltip = await loadTooltip()
    render(
      <Tooltip content="查看完整原因">
        <button type="button">详情</button>
      </Tooltip>,
    )
    const trigger = screen.getByRole('button', { name: '详情' })
    const tooltip = screen.getByRole('tooltip', { hidden: true })

    fireEvent.mouseEnter(trigger)
    expect(tooltip).toBeVisible()
    fireEvent.mouseLeave(trigger, { relatedTarget: tooltip })
    fireEvent.mouseEnter(tooltip)
    expect(tooltip).toBeVisible()
    fireEvent.mouseLeave(tooltip, { relatedTarget: trigger })
    expect(tooltip).toBeVisible()
    fireEvent.mouseLeave(trigger, { relatedTarget: document.body })
    expect(tooltip).not.toBeVisible()
  })

  it('指针点出来的焦点不弹出提示（focus 不冒充悬停），键盘焦点照旧弹出', async () => {
    const Tooltip = await loadTooltip()
    render(
      <Tooltip content="保存到当前画布">
        <button type="button">保存</button>
      </Tooltip>,
    )
    const trigger = screen.getByRole('button', { name: '保存' })
    const tooltip = screen.getByRole('tooltip', { hidden: true })

    // 浏览器点按钮：mousedown 先到，焦点随后跟上来
    fireEvent.mouseDown(trigger)
    act(() => trigger.focus())
    fireEvent.focus(trigger)
    expect(tooltip).not.toBeVisible()

    // 真悬停照常显示，移开就收回
    fireEvent.mouseEnter(trigger)
    expect(tooltip).toBeVisible()
    fireEvent.mouseLeave(trigger, { relatedTarget: document.body })
    expect(tooltip).not.toBeVisible()

    // 键盘（Tab）带出来的焦点仍然给提示
    act(() => trigger.blur())
    fireEvent.keyDown(document, { key: 'Tab' })
    act(() => trigger.focus())
    fireEvent.focus(trigger)
    expect(tooltip).toBeVisible()
  })

  it('portal 到 body 按触发器矩形定位，并在底部空间不足时翻转', async () => {
    const Tooltip = await loadTooltip()
    const box = (left: number, top: number, width: number, height: number): DOMRect => ({
      left, top, width, height, right: left + width, bottom: top + height, x: left, y: top,
      toJSON() {},
    })
    render(
      <Tooltip content="查看完整原因">
        <button type="button">详情</button>
      </Tooltip>,
    )
    const trigger = screen.getByRole('button', { name: '详情' })
    const proxy = trigger.parentElement as HTMLElement
    let triggerRect = box(100, 100, 80, 20)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === proxy) return triggerRect
      if (this.getAttribute('role') === 'tooltip') return box(0, 0, 100, 40)
      return box(0, 0, 0, 0)
    })

    fireEvent.focus(trigger)
    const tooltip = screen.getByRole('tooltip')
    expect(tooltip.parentElement).toBe(document.body)
    expect(tooltip.style.top).toBe('126px')
    expect(tooltip.style.left).toBe('140px')

    triggerRect = box(100, 700, 80, 20)
    fireEvent.scroll(window)
    expect(tooltip.style.top).toBe('654px')
  })

  it('disabled 子按钮已有描述时仅代理补充 Tooltip，不重复 outside-hint', async () => {
    const Tooltip = await loadTooltip()
    render(
      <>
        <span id="outside-hint">服务器地址未填写</span>
        <Tooltip content="积分不足，请先充值">
          <button type="button" disabled aria-describedby="outside-hint">生成</button>
        </Tooltip>
      </>,
    )
    const trigger = screen.getByRole('button', { name: '生成' })
    const proxy = trigger.parentElement as HTMLElement
    const tooltip = screen.getByRole('tooltip', { hidden: true })

    expect(trigger).toHaveAttribute('aria-describedby', 'outside-hint')
    expect(trigger).toHaveAccessibleDescription('服务器地址未填写')
    expect(proxy).toHaveAttribute('aria-describedby', tooltip.id)
    fireEvent.focus(proxy)
    expect(proxy).toHaveAccessibleDescription('积分不足，请先充值')
  })

  it('禁用按钮的原因可通过外层焦点读取，原生禁用状态不变', async () => {
    const Tooltip = await loadTooltip()
    render(
      <Tooltip content="积分不足，请先充值">
        <button type="button" disabled>生成</button>
      </Tooltip>,
    )
    const trigger = screen.getByRole('button', { name: '生成' })
    const proxy = trigger.parentElement as HTMLElement
    const tooltip = screen.getByRole('tooltip', { hidden: true })

    expect(trigger).toBeDisabled()
    expect(trigger).not.toHaveAttribute('aria-describedby')
    expect(proxy).toHaveAttribute('tabindex', '0')
    expect(proxy).toHaveAttribute('aria-describedby', tooltip.id)
    fireEvent.focus(proxy)
    expect(proxy).toHaveAccessibleDescription('积分不足，请先充值')
    expect(tooltip).toBeVisible()
    fireEvent.keyDown(proxy, { key: 'Escape' })
    expect(tooltip).not.toBeVisible()
  })
})
