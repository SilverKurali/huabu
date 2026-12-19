import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Onboarding, findTourTarget } from './Onboarding'

vi.mock('./steps', async (original) => ({
  ...await original<typeof import('./steps')>(),
  TOUR_STEPS: [
    { title: '第一步', body: '第一张卡片' },
    {
      target: '[data-tour="missing-node"]',
      title: '第二步',
      body: '第二张卡片',
      emptyHint: '当前画布还没有节点：添加后再操作。',
    },
    {
      target: '[data-tour="circle-handle"]',
      title: '第三步',
      body: '圆形连接点引导',
      placement: 'right',
      spotlightShape: 'circle',
      spotlightPadding: 12,
    },
    { title: '第四步', body: '最后一张卡片' },
  ],
}))

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('新手引导键盘与空画布降级', () => {
  it('焦点在按钮上时 Enter 放行给按钮原生激活，不重复推进', () => {
    const onFinish = vi.fn()
    render(<Onboarding onFinish={onFinish} />)
    const next = screen.getByRole('button', { name: '下一步' })
    next.focus()

    fireEvent.keyDown(next, { key: 'Enter' })
    fireEvent.click(next)

    expect(screen.getByText('第二步')).toBeInTheDocument()
    expect(onFinish).not.toHaveBeenCalled()
  })

  it('目标元素不在空画布上时不静默跳步，而是居中展示并给出上下文提示', () => {
    vi.useFakeTimers()
    const onFinish = vi.fn()
    render(<Onboarding onFinish={onFinish} />)

    fireEvent.click(screen.getByRole('button', { name: '下一步' }))
    act(() => { vi.advanceTimersByTime(500) })

    expect(screen.getByText('第二步')).toBeInTheDocument()
    expect(screen.getByTestId('onboarding-step-counter')).toHaveTextContent('2 / 4')
    expect(screen.getByTestId('onboarding-fallback-note')).toHaveTextContent('当前画布还没有节点：添加后再操作。')
    expect(screen.getByTestId('onboarding-step-counter').style.color).toContain('--brand-ink')
    expect(onFinish).not.toHaveBeenCalled()
  })

  it('圆形光圈步骤用 SVG circle 精确框住连接点圆心，设置并清理 data-tour-active，且靠近右边缘时卡片自动翻边不遮挡目标', () => {
    const handle = document.createElement('div')
    handle.setAttribute('data-tour', 'circle-handle')
    Object.defineProperty(handle, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 1320, top: 460, right: 1332, bottom: 472, width: 12, height: 12 }),
    })
    document.body.appendChild(handle)

    const origWidth = window.innerWidth
    const origHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 })

    try {
      const onFinish = vi.fn()
      render(<Onboarding onFinish={onFinish} />)

      fireEvent.click(screen.getByRole('button', { name: '下一步' }))
      fireEvent.click(screen.getByRole('button', { name: '下一步' }))

      expect(screen.getByText('第三步')).toBeInTheDocument()
      expect(handle.getAttribute('data-tour-active')).toBe('true')

      const circle = document.querySelector('#huabu-tour-mask circle')
      expect(circle).not.toBeNull()
      expect(circle?.getAttribute('cx')).toBe('1326')
      expect(circle?.getAttribute('cy')).toBe('466')
      expect(circle?.getAttribute('r')).toBe('18')

      const spotlight = screen.getByTestId('onboarding-spotlight')
      expect(spotlight.getAttribute('data-shape')).toBe('circle')
      expect(spotlight.style.borderRadius).toBe('50%')
      expect(spotlight.style.left).toBe('1308px')
      expect(spotlight.style.top).toBe('448px')
      expect(spotlight.style.width).toBe('36px')
      expect(spotlight.style.height).toBe('36px')

      // 目标靠近视口右缘时，卡片翻到左侧，左缘 + 宽 340 <= 光圈左缘 1308，不遮挡圆点
      const card = screen.getByText('第三步').closest('div[style*="absolute"]') as HTMLElement
      const cardLeft = Number.parseFloat(card.style.left)
      expect(cardLeft + 340).toBeLessThanOrEqual(1308)

      // 离开该步骤后自动清理 data-tour-active
      fireEvent.click(screen.getByRole('button', { name: '下一步' }))
      expect(handle.hasAttribute('data-tour-active')).toBe(false)
    } finally {
      handle.remove()
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origWidth })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: origHeight })
    }
  })

  it('findTourTarget 在多节点场景下优先命中视口内元素', () => {
    const offscreen = document.createElement('div')
    offscreen.setAttribute('data-tour', 'multi-node')
    Object.defineProperty(offscreen, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: -400, top: 100, right: -100, bottom: 260, width: 300, height: 160 }),
    })
    const visible = document.createElement('div')
    visible.setAttribute('data-tour', 'multi-node')
    Object.defineProperty(visible, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 200, top: 300, right: 450, bottom: 460, width: 250, height: 160 }),
    })
    document.body.append(offscreen, visible)
    try {
      expect(findTourTarget('[data-tour="multi-node"]')).toBe(visible)
    } finally {
      offscreen.remove()
      visible.remove()
    }
  })

  it('误点遮罩背景不会关闭引导，跳过 / × / Esc 仍可正常关闭', () => {
    const onFinish = vi.fn()
    render(<Onboarding onFinish={onFinish} />)

    fireEvent.click(screen.getByTestId('onboarding-backdrop'))
    expect(onFinish).not.toHaveBeenCalled()
    expect(screen.getByText('第一步')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '关闭引导' }))
    expect(onFinish).toHaveBeenCalledTimes(1)
  })

  it('Esc 键可以关闭引导', () => {
    const onFinish = vi.fn()
    render(<Onboarding onFinish={onFinish} />)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onFinish).toHaveBeenCalledTimes(1)
  })

  it('真实引导文案已更新：指向顶栏「账户」菜单与顶栏「？」图解，不再提已下线的「设置」', async () => {
    const actual = await vi.importActual<typeof import('./steps')>('./steps')
    expect(actual.TOUR_STEPS).toHaveLength(6)
    const connectStep = actual.TOUR_STEPS[3]
    expect(connectStep.target).toBe('[data-tour="node-connect"]')
    expect(connectStep.spotlightShape).toBe('circle')
    const last = actual.TOUR_STEPS[actual.TOUR_STEPS.length - 1]
    expect(last.body).not.toContain('顶栏「设置」')
    expect(last.body).toContain('顶栏「账户」菜单')
    expect(last.body).toContain('顶栏「？」')
    expect(last.body).toContain('30 秒图解')
  })
})
