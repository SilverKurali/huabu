import type { ConfigProviderProps } from 'antd'
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import App from '../App'
import { DEFAULT_THEME } from '../../../../packages/shared/src/theme'

const api = vi.hoisted(() => ({ getOverviewData: vi.fn() }))
const observed = vi.hoisted(() => ({ themes: [] as unknown[] }))

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api')
  return { ...actual, ...api }
})

vi.mock('antd', async () => {
  const actual = await vi.importActual<typeof import('antd')>('antd')
  return {
    ...actual,
    ConfigProvider: ({ children, theme }: ConfigProviderProps) => {
      observed.themes.push(theme)
      return children
    },
  }
})

describe('后台启动主题', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    observed.themes.length = 0
    localStorage.clear()
    sessionStorage.clear()
    localStorage.setItem('huabu_admin_token', 't')
    localStorage.setItem('huabu_admin_role', 'admin')
    localStorage.setItem('huabu_admin_account', 'root')
    window.location.hash = '#/'
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
    api.getOverviewData.mockResolvedValue(null)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    document.documentElement.removeAttribute('style')
  })

  it('读取 public theme 后动态更新 root、AntD、品牌名和 Logo', async () => {
    const modulePath = '../AdminThemeProvider'
    const providerModule = await import(/* @vite-ignore */ modulePath).catch(() => null)
    expect(providerModule).not.toBeNull()
    if (!providerModule) return

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          brand: { name: '客户品牌', logoUrl: '/customer-logo.svg' },
          colors: {
            primary: '#123456',
            bodyBg: '#0b0c0d',
            text: { tertiary: '#abcde0' },
            border: { l1: '#11223344' },
          },
        }),
      }),
    )

    render(
      <providerModule.AdminThemeProvider>
        <App />
      </providerModule.AdminThemeProvider>,
    )

    expect(await screen.findByText('客户品牌')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: '客户品牌 Logo' })).toHaveAttribute(
      'src',
      '/customer-logo.svg',
    )
    expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/api\/public\/theme$/))

    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue('--brand')).toBe('#123456')
      expect(document.documentElement.style.getPropertyValue('--canvas-node-border-selected')).toBe(
        '#123456',
      )
      expect(document.documentElement.style.getPropertyValue('--body-bg')).toBe('#0b0c0d')
      expect(document.documentElement.style.getPropertyValue('--border-l1')).toBe('#11223344')
      expect(document.documentElement.style.getPropertyValue('--text-tertiary')).toBe('#abcde0')
    })

    const sider = document.querySelector('.ant-layout-sider') as HTMLElement
    const header = document.querySelector('.ant-layout-header') as HTMLElement
    const navGroup = document.querySelector('.ant-menu-item-group-title span') as HTMLElement
    await waitFor(() => {
      expect(sider).toHaveStyle({ background: '#0b0c0d', borderRight: '1px solid #11223344' })
      expect(header).toHaveStyle({ background: '#0b0c0d', borderBottom: '1px solid #11223344' })
      expect(navGroup).toHaveStyle({ color: '#abcde0' })
    })

    const current = observed.themes.at(-1) as NonNullable<ConfigProviderProps['theme']>
    expect(current.token).toMatchObject({
      colorPrimary: '#123456',
      colorBgContainer: DEFAULT_THEME.colors.floatBg,
    })
    expect(current.components?.Menu?.darkItemSelectedBg).toBe(
      'color-mix(in srgb, #123456 16%, transparent)',
    )
    expect(current.components?.Button).toMatchObject({
      primaryColor: DEFAULT_THEME.colors.onPrimary,
    })
  })
})
