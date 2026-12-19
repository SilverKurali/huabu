import { readFileSync } from 'node:fs'

import type { ConfigProviderProps } from 'antd'
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_THEME,
  mergeTheme,
  themeToCssVars,
  type ThemeConfig,
} from '../../../../packages/shared/src/theme'
import * as adminTheme from '../theme'

function luminance(hex: string): number {
  const channels = hex.match(/^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i)?.slice(1)
  if (!channels) return Number.NaN
  const [r, g, b] = channels.map((channel) => {
    const value = Number.parseInt(channel, 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(foreground: string, background: string): number {
  const lighter = Math.max(luminance(foreground), luminance(background))
  const darker = Math.min(luminance(foreground), luminance(background))
  return (lighter + 0.05) / (darker + 0.05)
}

describe('后台共享主题', () => {
  it('品牌与中性色来自 shared 默认主题', () => {
    expect(adminTheme.COLORS.primary).toBe(DEFAULT_THEME.colors.primary)
    expect(adminTheme.COLORS.primaryHover).toBe(DEFAULT_THEME.colors.primaryHover)
    expect(adminTheme.COLORS.onPrimary).toBe(DEFAULT_THEME.colors.onPrimary)
    expect(adminTheme.COLORS.bgBase).toBe(DEFAULT_THEME.colors.bodyBg)
    expect(adminTheme.COLORS.bgContainer).toBe(DEFAULT_THEME.colors.floatBg)
    expect(adminTheme.COLORS.bgElevated).toBe(DEFAULT_THEME.colors.controlsBg)
    expect(adminTheme.COLORS.textPrimary).toBe(DEFAULT_THEME.colors.text.primary)
    expect(adminTheme.COLORS.textSecondary).toBe(DEFAULT_THEME.colors.text.secondary)
    expect(adminTheme.COLORS.textTertiary).toBe(DEFAULT_THEME.colors.text.tertiary)
  })

  it('CSS 运行时值完全复用 shared 映射', () => {
    expect(adminTheme.themeCssVars()).toEqual(themeToCssVars(DEFAULT_THEME))
  })

  it('onPrimary 只覆盖按钮组件，不再全局污染 Tooltip', () => {
    const config = adminTheme.createAdminAntdTheme(DEFAULT_THEME)
    expect(config.token).not.toHaveProperty('colorTextLightSolid')
    expect(config.token).toMatchObject({
      colorPrimary: DEFAULT_THEME.colors.primary,
      colorPrimaryHover: DEFAULT_THEME.colors.primaryHover,
      colorBgBase: DEFAULT_THEME.colors.bodyBg,
      colorBgContainer: DEFAULT_THEME.colors.floatBg,
      colorBgElevated: DEFAULT_THEME.colors.controlsBg,
      colorText: DEFAULT_THEME.colors.text.primary,
      colorTextSecondary: DEFAULT_THEME.colors.text.secondary,
      colorTextTertiary: DEFAULT_THEME.colors.text.tertiary,
      colorBorder: DEFAULT_THEME.colors.border.control,
      colorBorderSecondary: DEFAULT_THEME.colors.border.l1,
      colorSuccess: DEFAULT_THEME.colors.success,
      colorWarning: DEFAULT_THEME.colors.warning,
      colorError: DEFAULT_THEME.colors.danger,
      borderRadius: DEFAULT_THEME.radius.button,
      fontSize: 14,
      fontFamily: DEFAULT_THEME.typography.fontFamily,
    })
    expect(config.components?.Button).toMatchObject({
      primaryColor: DEFAULT_THEME.colors.onPrimary,
    })
    expect(config.components?.Tooltip).toMatchObject({
      colorTextLightSolid: 'var(--tooltip-fg, #f5f7fa)',
      colorBgSpotlight: 'var(--tooltip-bg, #20262b)',
    })
  })

  it('Tooltip inner 使用解析后的文字色并满足实际背景对比度', () => {
    const config = adminTheme.createAdminAntdTheme(DEFAULT_THEME)
    const token =
      config.components?.Tooltip?.colorTextLightSolid ?? config.token?.colorTextLightSolid
    const resolved =
      token === 'var(--tooltip-fg, #f5f7fa)' ? DEFAULT_THEME.colors.text.primary : token
    expect(resolved).toBeDefined()
    expect(contrast(String(resolved), DEFAULT_THEME.colors.controlsBg)).toBeGreaterThanOrEqual(4.5)
  })

  it('Switch checked/unchecked 文案与 Button 主色实底均满足对比度', () => {
    const config = adminTheme.createAdminAntdTheme(DEFAULT_THEME)
    const switchTokens = config.components?.Switch
    expect(switchTokens).toMatchObject({
      colorTextLightSolid: DEFAULT_THEME.colors.onPrimary,
      colorTextQuaternary: DEFAULT_THEME.colors.text.tertiary,
    })

    const foreground = String(switchTokens?.colorTextLightSolid)
    const checkedBackground = String(config.token?.colorPrimary)
    const uncheckedBackground = String(switchTokens?.colorTextQuaternary)
    expect(contrast(foreground, checkedBackground)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(foreground, uncheckedBackground)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(foreground, DEFAULT_THEME.colors.primaryHover)).toBeGreaterThanOrEqual(4.5)
    expect(
      contrast(
        String(config.components?.Button?.primaryColor),
        checkedBackground,
      ),
    ).toBeGreaterThanOrEqual(4.5)
  })

  it('createAdminAntdTheme 使用本次 merged 配置生成派生值', () => {
    const create = (
      adminTheme as unknown as {
        createAdminAntdTheme?: (
          theme: ThemeConfig,
        ) => NonNullable<ConfigProviderProps['theme']>
      }
    ).createAdminAntdTheme
    expect(create).toBeTypeOf('function')
    if (!create) return

    const resolved = mergeTheme({
      colors: { primary: '#123456', floatBg: '#112233', controlsBg: '#223344' },
    })
    const config = create(resolved)
    expect(config.token).toMatchObject({
      colorPrimary: '#123456',
      colorBgContainer: '#112233',
      colorBgElevated: '#223344',
    })
    expect(config.components?.Card).toMatchObject({ colorBgContainer: '#112233' })
    expect(config.components?.Menu?.darkItemSelectedBg).toBe(
      'color-mix(in srgb, #123456 16%, transparent)',
    )
    expect(config.components?.Button).toMatchObject({
      primaryColor: resolved.colors.onPrimary,
    })
  })

  it('root 写入 primary-only 合并后的 resolved 值', () => {
    const resolved = mergeTheme({ colors: { primary: '#123456' } })
    const root = document.createElement('div')
    adminTheme.applyThemeCssVars(root, resolved)
    expect(root.style.getPropertyValue('--brand')).toBe('#123456')
    expect(root.style.getPropertyValue('--canvas-node-border-selected')).toBe('#123456')
  })

  it('正文、品牌上文字与控件边界达到对比度下限', () => {
    for (const background of [
      adminTheme.COLORS.bgBase,
      adminTheme.COLORS.bgContainer,
      adminTheme.COLORS.bgElevated,
    ]) {
      expect(contrast(adminTheme.COLORS.textPrimary, background)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(adminTheme.COLORS.textSecondary, background)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(adminTheme.COLORS.textTertiary, background)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(DEFAULT_THEME.colors.border.control, background)).toBeGreaterThanOrEqual(3)
    }
    expect(contrast(adminTheme.COLORS.onPrimary, adminTheme.COLORS.primary)).toBeGreaterThanOrEqual(
      4.5,
    )
  })

  it('入口使用动态 AdminThemeProvider，不再渲染编译期 antd 常量', () => {
    const main = readFileSync('src/main.tsx', 'utf8')
    const tokensImport = main.indexOf("import '../../../design/contract/tokens.css'")
    const localCssImport = main.indexOf("import './index.css'")
    expect(tokensImport).toBeGreaterThanOrEqual(0)
    expect(tokensImport).toBeLessThan(localCssImport)
    expect(main).toContain('<AdminThemeProvider>')
    expect(main).not.toContain('ADMIN_ANTD_THEME')
    expect(main).not.toContain('applyThemeCssVars()')
  })

  it('导航和 console 容器只消费共享品牌与表面槽', () => {
    const indexCss = readFileSync('src/index.css', 'utf8')
    expect(indexCss).not.toContain('#6366f1')
    expect(indexCss).not.toContain('rgba(99, 102, 241')
    expect(indexCss).toContain(
      'background: color-mix(in srgb, var(--brand, #04caf6) 16%, transparent);',
    )
    expect(indexCss).not.toContain('--nav-selected-bg')

    const consoleCss = readFileSync('src/pages/console-pages.css', 'utf8')
    expect(consoleCss).not.toContain('--bg-container')
    expect(consoleCss).not.toContain('--container-bg')
    // 面板背景必须走共享表面槽；面板数量随页面增加而增长，所以断言「至少 2 处」
    // 而不是钉死个数（钉死个数会在新增页面时误报，且它并不表达「只能消费令牌」这个意图）。
    expect(
      consoleCss.match(/background: var\(--surface-panel, var\(--float-bg, #191e22\)\);/g)?.length ?? 0,
    ).toBeGreaterThanOrEqual(2)
    // 真正的意图在这里：整个 console 样式表里不许出现硬编码的背景色
    expect(consoleCss).not.toMatch(/background(?:-color)?:\s*#[0-9a-fA-F]{3,8}/)
  })

  it('浅色白标主题切换到亮色算法并压暗品牌/危险文字与占位符对比度', () => {
    const light = mergeTheme({
      colors: {
        bodyBg: '#f6f8fa',
        floatBg: '#ffffff',
        controlsBg: '#f0f3f6',
        nodeBorder: '#d0d7de',
        text: { primary: '#111827', secondary: '#4b5563', tertiary: '#57606a' },
        border: { l1: '#0f172a14', l2: '#0f172a24', l3: '#0f172a38', control: '#64748b' },
      },
    })
    const config = adminTheme.createAdminAntdTheme(light)
    expect(adminTheme.schemeForBackground(light.colors.bodyBg)).toBe('light')
    expect(config.token?.colorTextPlaceholder).toBe('#57606a')
    expect(config.token?.colorLink).not.toBe('#04caf6')

    const brandInk = String(config.token?.colorLink)
    const dangerInk = String(config.components?.Button?.colorError)
    for (const bg of ['#f6f8fa', '#ffffff', '#f0f3f6']) {
      expect(contrast(brandInk, bg)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(dangerInk, bg)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(String(config.token?.colorTextPlaceholder), bg)).toBeGreaterThanOrEqual(4.5)
    }

    const root = document.createElement('div')
    adminTheme.applyThemeCssVars(root, light)
    expect(root.style.getPropertyValue('--color-scheme')).toBe('light')
    expect(root.style.getPropertyValue('--brand-ink')).toBe(brandInk)
  })
})
