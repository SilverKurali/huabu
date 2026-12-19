import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { getBillingInfo, getMyRecharges } from '@/api/client'
import { Onboarding } from '@/onboarding/Onboarding'
import { RechargeModal } from '@/pages/RechargeModal'

import { SettingsMenu } from './SettingsMenu'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  getBillingInfo: vi.fn(),
  getMyRecharges: vi.fn(),
}))
vi.mock('@/onboarding/steps', async (original) => ({
  ...await original<typeof import('@/onboarding/steps')>(),
  TOUR_STEPS: [
    { title: '第一步', body: '第一张卡片' },
    { title: '第二步', body: '第二张卡片' },
  ],
  resetOnboarding: vi.fn(),
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('TopBar 外的浮层挂载与命中', () => {
  it('Recharge portal 到 body，保留 modal80、内部交互并使用 24px 内容区间距', async () => {
    vi.mocked(getBillingInfo).mockResolvedValue({ plans: [], payment: { methods: [], note: '' } })
    vi.mocked(getMyRecharges).mockResolvedValue([])
    const onClose = vi.fn()
    render(<div data-testid="topbar-context"><RechargeModal onClose={onClose} onDone={vi.fn()} /></div>)
    await act(async () => {})

    const panel = screen.getByText('充值付费积分').parentElement?.parentElement as HTMLElement
    const backdrop = panel.parentElement as HTMLElement
    expect(backdrop.parentElement).toBe(document.body)
    expect(backdrop).toHaveStyle({ zIndex: 'var(--z-modal, 80)' })
    expect(panel.style.padding).toBe('var(--space-6, 24px)')

    fireEvent.click(panel)
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(backdrop)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('Recharge 提供弹窗与关闭按钮名称，圈定 Tab 并支持 Esc', async () => {
    vi.mocked(getBillingInfo).mockResolvedValue({ plans: [], payment: { methods: [], note: '' } })
    vi.mocked(getMyRecharges).mockResolvedValue([])
    const onClose = vi.fn()
    render(<RechargeModal onClose={onClose} onDone={vi.fn()} />)
    await act(async () => {})

    screen.getByRole('dialog', { name: '充值付费积分' })
    const close = screen.getByRole('button', { name: '关闭充值' })
    const note = screen.getByPlaceholderText(/备注（选填）/)
    close.focus()
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
    expect(note).toHaveFocus()
    fireEvent.keyDown(note, { key: 'Tab' })
    expect(close).toHaveFocus()
    fireEvent.keyDown(note, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('阻塞 Onboarding portal 到 body 并使用 modal80，推进状态保持且卡片使用 20px 内距', () => {
    render(<div data-testid="topbar-context"><Onboarding onFinish={vi.fn()} /></div>)
    const card = screen.getByText('第一步').closest('div[style*="absolute"]') as HTMLElement
    const overlay = card.parentElement as HTMLElement
    expect(overlay.parentElement).toBe(document.body)
    expect(overlay).toHaveStyle({ zIndex: 'var(--z-modal, 80)' })
    expect(card.style.padding).toBe('var(--space-5, 20px)')

    fireEvent.click(screen.getByRole('button', { name: '下一步' }))
    expect(screen.getByText('第二步')).toBeInTheDocument()
  })

  it('SettingsMenu portal 后按 trigger fixed 定位，菜单内实际点击不外关', () => {
    const replay = vi.fn()
    render(<div data-testid="topbar-context"><SettingsMenu onReplayTour={replay} /></div>)
    const trigger = screen.getByTitle('设置')
    Object.defineProperty(trigger, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 400, right: 428, top: 10, bottom: 40, width: 28, height: 30 }),
    })
    fireEvent.click(trigger)
    const item = screen.getByRole('button', { name: '重新观看新手引导' })
    const menu = item.parentElement as HTMLElement
    expect(menu.parentElement).toBe(document.body)
    expect(menu).toHaveStyle({ position: 'fixed', zIndex: 'var(--z-overlay, 90)' })
    expect(menu.style.left).toBe('228px')
    expect(menu.style.top).toBe('46px')
    expect(menu.style.padding).toBe('var(--space-2, 8px)')

    // jsdom 不做原生命中；坐标由实际 fixed rect 推导，浏览器命中归主会话验收。
    const hitPoint = { clientX: 328, clientY: 56 }
    fireEvent.mouseDown(item, hitPoint)
    expect(item).toBeInTheDocument()

    fireEvent.click(item, hitPoint)
    expect(replay).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: '重新观看新手引导' })).toBeNull()
  })
})
