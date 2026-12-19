import { DEFAULT_THEME } from '@huabu/shared'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchTheme, getBillingInfo, getMyRecharges } from '@/api/client'
import { ThemeProvider } from '@/theme/ThemeProvider'
import { installComputedStyleVariables } from '@/test/computedStyle'

import Login from './Login'
import { RechargeModal } from './RechargeModal'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchTheme: vi.fn(),
  getBillingInfo: vi.fn(),
  getMyRecharges: vi.fn(),
}))

function deferredTheme() {
  let apply!: (value: Awaited<ReturnType<typeof fetchTheme>>) => void
  vi.mocked(fetchTheme).mockReturnValue(
    new Promise<Awaited<ReturnType<typeof fetchTheme>>>((resolve) => { apply = resolve }),
  )
  return apply
}

beforeEach(() => {
  installComputedStyleVariables()
  vi.mocked(getBillingInfo).mockReset().mockResolvedValue({ plans: [], payment: { methods: [], note: '' } })
  vi.mocked(getMyRecharges).mockReset().mockResolvedValue([])
})

afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute('style')
  vi.restoreAllMocks()
})

describe('页面背景跟随 ThemeProvider 运行时主题', () => {
  // 登录页原来那块「服务器设置」已按需求去掉（改由个人中心的偏好设置维护），
  // 这里改用品牌名验证同一个意图：登录页渲染的东西必须来自运行时主题，不是写死的。
  it('登录页品牌名跟随运行时主题', async () => {
    const applyTheme = deferredTheme()
    render(<ThemeProvider><Login onSuccess={() => {}} /></ThemeProvider>)

    expect(screen.getByText(DEFAULT_THEME.brand.name)).toBeInTheDocument()
    applyTheme({ brand: { ...DEFAULT_THEME.brand, name: '演示白标' } })
    await waitFor(() => {
      expect(screen.getByText('演示白标')).toBeInTheDocument()
    })
  })

  it('充值面板与备注输入框分别跟随 dialog 与 field 背景', async () => {
    const applyTheme = deferredTheme()
    render(<ThemeProvider><RechargeModal onClose={() => {}} onDone={() => {}} /></ThemeProvider>)
    const panel = screen.getByText('转账方式').parentElement as HTMLElement
    const note = screen.getByPlaceholderText(/备注（选填）/)

    expect(getComputedStyle(panel).backgroundColor).toBe(DEFAULT_THEME.colors.floatBg)
    expect(getComputedStyle(note).backgroundColor).toBe(DEFAULT_THEME.colors.bodyBg)
    applyTheme({ colors: { ...DEFAULT_THEME.colors, bodyBg: 'rgb(17, 34, 51)', floatBg: 'rgb(51, 34, 17)' } })
    await waitFor(() => {
      expect(getComputedStyle(panel).backgroundColor).toBe('rgb(51, 34, 17)')
      expect(getComputedStyle(note).backgroundColor).toBe('rgb(17, 34, 51)')
    })
  })
})
