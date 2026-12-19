import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { BotAvatar } from './BotAvatar'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
function media(reduced: boolean) {
  vi.stubGlobal('matchMedia', () => ({ matches: reduced, addEventListener() {}, removeEventListener() {} }))
}
it('减少动态效果时仍显示角色，不启动动画循环', () => {
  media(true)
  const request = vi.fn()
  vi.stubGlobal('requestAnimationFrame', request)
  render(<BotAvatar />)
  expect(screen.getByRole('img', { name: '创作助手' }).querySelector('svg')).toBeTruthy()
  expect(request).not.toHaveBeenCalled()
})
it('退出面板后取消动画，避免持续占用画布性能', () => {
  media(false)
  vi.stubGlobal('requestAnimationFrame', () => 42)
  const cancel = vi.fn()
  vi.stubGlobal('cancelAnimationFrame', cancel)
  const view = render(<BotAvatar />)
  view.unmount()
  expect(cancel).toHaveBeenCalledWith(42)
})
it('角色被收起的侧栏裁剪后暂停动画循环', () => {
  media(false)
  let notify!: (entries: { isIntersecting: boolean }[]) => void
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: typeof notify) { notify = callback }
    observe() {}
    disconnect() {}
  })
  const request = vi.fn().mockReturnValue(42)
  const cancel = vi.fn()
  vi.stubGlobal('requestAnimationFrame', request)
  vi.stubGlobal('cancelAnimationFrame', cancel)
  render(<BotAvatar />)
  act(() => notify([{ isIntersecting: false }]))
  expect(cancel).toHaveBeenCalledWith(42)
  expect(request).toHaveBeenCalledTimes(1)
})
