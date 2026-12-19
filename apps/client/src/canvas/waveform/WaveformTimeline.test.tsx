import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { WaveformTimeline } from './WaveformTimeline'

function rgb(hex: string): string {
  const value = hex.replace('#', '')
  const parts = [value.slice(0, 2), value.slice(2, 4), value.slice(4, 6)]
  return `rgb(${parts.map((part) => Number.parseInt(part, 16)).join(', ')})`
}

function mockComputedColors() {
  return vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
    const declaration = (element as HTMLElement).style.color
    const match = declaration.match(/var\((--[\w-]+),\s*(#[0-9a-f]{6})\)/)
    const value = match
      ? document.documentElement.style.getPropertyValue(match[1]) || match[2]
      : '#04caf6'
    return { color: rgb(value) } as CSSStyleDeclaration
  })
}

function mockCanvas() {
  const fillStyles: string[] = []
  let fillStyle = ''
  const context = {
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    get fillStyle() { return fillStyle },
    set fillStyle(value: string) {
      fillStyle = value
      fillStyles.push(value)
    },
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D)
  return { context, fillStyles }
}

function renderTimeline() {
  return render(
    <WaveformTimeline
      peaks={[0.25, 0.75]}
      progress={0.5}
      marks={[]}
      selection={{ start: 0.2, end: 0.8 }}
      onSeek={vi.fn()}
      onSelectionChange={vi.fn()}
    />,
  )
}

beforeEach(() => {
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    callback(0)
    return 1
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute('style')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('WaveformTimeline 主题颜色', () => {
  it('通过计算样式解析品牌色，并在 JS 中生成 18% 选区色', () => {
    mockComputedColors()
    const { fillStyles } = mockCanvas()
    renderTimeline()

    expect(fillStyles).toContain('rgb(4, 202, 246)')
    expect(fillStyles).toContain('rgba(4, 202, 246, 0.18)')
    expect(fillStyles.every((value) => !value.includes('va' + 'r('))).toBe(true)
  })

  it('root 主题变量变化后的下一动画帧使用新颜色重绘', async () => {
    mockComputedColors()
    const { context, fillStyles } = mockCanvas()
    renderTimeline()
    const initialDraws = context.fillRect.mock.calls.length
    const initialStyleCount = fillStyles.length

    await act(async () => {
      document.documentElement.style.setProperty('--brand', '#123456')
      await Promise.resolve()
    })

    expect(context.fillRect.mock.calls.length).toBeGreaterThan(initialDraws)
    expect(fillStyles.slice(initialStyleCount)).toContain('rgb(18, 52, 86)')
    expect(fillStyles.slice(initialStyleCount)).toContain('rgba(18, 52, 86, 0.18)')
  })

  it('计算样式未解析时退回同主题 JS 色值', () => {
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => ({
      color: (element as HTMLElement).style.color,
    }) as CSSStyleDeclaration)
    const { fillStyles } = mockCanvas()
    renderTimeline()

    expect(fillStyles).toContain('#04caf6')
    expect(fillStyles).toContain('rgba(4, 202, 246, 0.18)')
  })

  it('输入高频变化只保留一个 observer，主题回调读取最新输入并在卸载时清理', async () => {
    mockComputedColors()
    const { context } = mockCanvas()
    const observers: Array<{
      callback: MutationCallback
      observe: ReturnType<typeof vi.fn>
      disconnect: ReturnType<typeof vi.fn>
    }> = []
    const Observer = vi.fn((callback: MutationCallback) => {
      const observer = { callback, observe: vi.fn(), disconnect: vi.fn() }
      observers.push(observer)
      return observer
    })
    vi.stubGlobal('MutationObserver', Observer)
    const frames = new Map<number, FrameRequestCallback>()
    let nextFrame = 0
    vi.mocked(window.requestAnimationFrame).mockImplementation((callback) => {
      const id = ++nextFrame
      frames.set(id, callback)
      return id
    })

    const props = {
      progress: 0.1,
      marks: [],
      selection: { start: 0.2, end: 0.8 },
      onSeek: vi.fn(),
      onSelectionChange: vi.fn(),
    }
    const { rerender, unmount } = render(<WaveformTimeline {...props} peaks={[0.2]} />)
    rerender(<WaveformTimeline {...props} peaks={[0.4, 0.8]} progress={0.6} onSelectionChange={vi.fn()} />)
    rerender(<WaveformTimeline {...props} peaks={[0.3, 0.5, 0.7]} progress={0.9} onSelectionChange={vi.fn()} />)

    expect(Observer).toHaveBeenCalledTimes(1)
    const drawsBeforeTheme = context.fillRect.mock.calls.length
    await act(async () => {
      observers[0].callback([], observers[0] as unknown as MutationObserver)
      await Promise.resolve()
    })
    expect(context.fillRect.mock.calls.length).toBe(drawsBeforeTheme)
    frames.get(1)?.(0)
    expect(context.fillRect.mock.calls.length).toBeGreaterThan(drawsBeforeTheme)

    observers[0].callback([], observers[0] as unknown as MutationObserver)
    unmount()
    expect(observers[0].disconnect).toHaveBeenCalledTimes(1)
    expect(window.cancelAnimationFrame).toHaveBeenCalledWith(2)
  })
})
