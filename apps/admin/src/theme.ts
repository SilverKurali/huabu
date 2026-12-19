import { theme as antdTheme, type ConfigProviderProps } from 'antd'
import { createContext, useContext } from 'react'

import {
  DEFAULT_THEME,
  themeToCssVars,
  type ThemeConfig,
} from '../../../packages/shared/src/theme'

export const AdminThemeContext = createContext<ThemeConfig>(DEFAULT_THEME)

export function useAdminTheme(): ThemeConfig {
  return useContext(AdminThemeContext)
}

function toRgb(color: string): { r: number; g: number; b: number } | null {
  const raw = String(color || '').trim().replace(/^#/, '')
  const hex = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw
  if (!/^[0-9a-f]{6}$/i.test(hex)) return null
  const n = Number.parseInt(hex, 16)
  return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff }
}

function relativeLuminance({ r, g, b }: { r: number; g: number; b: number }): number {
  const channel = (v: number) => {
    const x = v / 255
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

function contrastRatio(
  a: { r: number; g: number; b: number },
  b: { r: number; g: number; b: number },
): number {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  const [hi, lo] = la > lb ? [la, lb] : [lb, la]
  return (hi + 0.05) / (lo + 0.05)
}

function toHex({ r, g, b }: { r: number; g: number; b: number }): string {
  const part = (v: number) => Math.round(v).toString(16).padStart(2, '0')
  return `#${part(r)}${part(g)}${part(b)}`
}

/** 由背景亮度推断明暗模式：深色背景 → dark，浅色白标背景 → light。 */
export function schemeForBackground(color: string): 'dark' | 'light' {
  const rgb = toRgb(color)
  if (!rgb) return 'dark'
  const luminance = (0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b) / 255
  return luminance < 0.5 ? 'dark' : 'light'
}

/**
 * 计算品牌/状态色当文字或图标使用时的可读版本：
 * 在全部目标表面上均达到 ≥ 4.5:1 时返回原色；浅底白标下向深处压暗到满足 4.5:1 的最亮版本。
 */
export function readableInkFor(color: string, backgrounds: string[]): string {
  const fgRgb = toRgb(color)
  const bgRgbs = backgrounds.map(toRgb).filter((v): v is { r: number; g: number; b: number } => v !== null)
  if (!fgRgb || bgRgbs.length === 0) return color
  const passesAll = (candidate: { r: number; g: number; b: number }) =>
    bgRgbs.every((bg) => contrastRatio(candidate, bg) >= 4.5)
  if (passesAll(fgRgb)) return color
  for (let keep = 0.96; keep >= 0.16; keep -= 0.04) {
    const darkened = { r: fgRgb.r * keep, g: fgRgb.g * keep, b: fgRgb.b * keep }
    if (passesAll(darkened)) return toHex(darkened)
  }
  return toHex({ r: fgRgb.r * 0.16, g: fgRgb.g * 0.16, b: fgRgb.b * 0.16 })
}

function adminColors(t: ThemeConfig) {
  return {
    primary: t.colors.primary,
    primaryHover: t.colors.primaryHover,
    onPrimary: t.colors.onPrimary,
    bgBase: t.colors.bodyBg,
    bgContainer: t.colors.floatBg,
    bgElevated: t.colors.controlsBg,
    siderBg: t.colors.bodyBg,
    headerBg: t.colors.bodyBg,
    textPrimary: t.colors.text.primary,
    textSecondary: t.colors.text.secondary,
    textTertiary: t.colors.text.tertiary,
    borderL1: t.colors.border.l1,
    borderL2: t.colors.border.l2,
    navSelectedBg: `color-mix(in srgb, ${t.colors.primary} 16%, transparent)`,
    navHoverBg: `color-mix(in srgb, ${t.colors.text.primary} 5%, transparent)`,
    success: t.colors.success,
    warning: t.colors.warning,
    danger: t.colors.danger,
  }
}

export const COLORS = adminColors(DEFAULT_THEME)
export const FONT_FAMILY = DEFAULT_THEME.typography.fontFamily

export const METRICS = {
  fontSizeBody: 14,
  fontSizeMeta: 12,
  headerHeight: 56,
  siderWidth: 220,
  contentPadding: 24,
  radius: DEFAULT_THEME.radius.button,
  radiusPanel: DEFAULT_THEME.radius.toolbar,
} as const

export function themeCssVars(t: ThemeConfig = DEFAULT_THEME): Record<string, string> {
  return themeToCssVars(t)
}

export function applyThemeCssVars(
  el: HTMLElement = document.documentElement,
  t: ThemeConfig = DEFAULT_THEME,
): void {
  for (const [key, value] of Object.entries(themeCssVars(t))) el.style.setProperty(key, value)
  const scheme = schemeForBackground(t.colors.bodyBg)
  const surfaces = [t.colors.bodyBg, t.colors.floatBg, t.colors.controlsBg]
  el.style.setProperty('--color-scheme', scheme)
  el.style.colorScheme = scheme
  el.style.setProperty('--brand-ink', readableInkFor(t.colors.primary, surfaces))
}

export function createAdminAntdTheme(t: ThemeConfig): NonNullable<ConfigProviderProps['theme']> {
  const colors = adminColors(t)
  const isLight = schemeForBackground(t.colors.bodyBg) === 'light'
  const surfaces = [t.colors.bodyBg, t.colors.floatBg, t.colors.controlsBg]
  const brandInk = readableInkFor(t.colors.primary, surfaces)
  const dangerInk = isLight ? readableInkFor(t.colors.danger, surfaces) : t.colors.danger
  const linkHover = isLight ? brandInk : t.colors.primaryHover
  return {
    algorithm: isLight ? antdTheme.defaultAlgorithm : antdTheme.darkAlgorithm,
    token: {
      colorPrimary: t.colors.primary,
      colorPrimaryHover: t.colors.primaryHover,
      colorPrimaryText: brandInk,
      colorPrimaryTextHover: linkHover,
      colorPrimaryTextActive: brandInk,
      colorInfo: isLight ? brandInk : t.colors.primary,
      colorLink: brandInk,
      colorLinkHover: linkHover,
      colorLinkActive: brandInk,
      colorBgBase: t.colors.bodyBg,
      colorBgContainer: t.colors.floatBg,
      colorBgElevated: t.colors.controlsBg,
      colorBorder: t.colors.border.control,
      colorBorderSecondary: t.colors.border.l1,
      colorText: t.colors.text.primary,
      colorTextSecondary: t.colors.text.secondary,
      colorTextTertiary: t.colors.text.tertiary,
      colorTextPlaceholder: t.colors.text.tertiary,
      colorSuccess: t.colors.success,
      colorWarning: t.colors.warning,
      colorError: t.colors.danger,
      colorErrorText: dangerInk,
      colorErrorTextHover: dangerInk,
      colorErrorTextActive: dangerInk,
      borderRadius: t.radius.button,
      fontSize: METRICS.fontSizeBody,
      fontFamily: t.typography.fontFamily,
    },
    components: {
      Button: {
        primaryColor: t.colors.onPrimary,
        colorLink: brandInk,
        colorLinkHover: linkHover,
        colorLinkActive: brandInk,
        colorError: dangerInk,
      },
      Pagination: {
        itemActiveColor: brandInk,
        itemActiveColorHover: linkHover,
      },
      Switch: {
        colorTextLightSolid: t.colors.onPrimary,
        colorTextQuaternary: isLight ? t.colors.nodeBorder : t.colors.text.tertiary,
      },
      Tooltip: {
        colorTextLightSolid: 'var(--tooltip-fg, #f5f7fa)',
        colorBgSpotlight: 'var(--tooltip-bg, #20262b)',
      },
      Layout: {
        bodyBg: colors.bgBase,
        headerBg: colors.headerBg,
        siderBg: colors.siderBg,
        headerHeight: METRICS.headerHeight,
        headerPadding: `0 ${METRICS.contentPadding}px`,
      },
      Menu: {
        itemBg: 'transparent',
        subMenuItemBg: 'transparent',
        itemColor: colors.textSecondary,
        itemHoverBg: colors.navHoverBg,
        itemHoverColor: colors.textPrimary,
        itemSelectedBg: colors.navSelectedBg,
        itemSelectedColor: colors.textPrimary,
        darkItemBg: 'transparent',
        darkSubMenuItemBg: 'transparent',
        darkItemColor: colors.textSecondary,
        darkItemHoverBg: colors.navHoverBg,
        darkItemHoverColor: colors.textPrimary,
        darkItemSelectedBg: colors.navSelectedBg,
        darkItemSelectedColor: colors.textPrimary,
        itemBorderRadius: t.radius.button,
        itemHeight: 34,
        itemMarginInline: 8,
        itemMarginBlock: 2,
        iconSize: 15,
      },
      Table: {
        headerBg: colors.bgElevated,
        headerColor: colors.textSecondary,
        rowHoverBg: colors.navHoverBg,
        borderColor: colors.borderL1,
        headerSplitColor: 'transparent',
        cellPaddingBlock: 12,
        footerBg: 'transparent',
      },
      Card: {
        colorBgContainer: colors.bgContainer,
        colorBorderSecondary: colors.borderL1,
        headerFontSize: METRICS.fontSizeBody,
        borderRadiusLG: t.radius.toolbar,
      },
      Tag: {
        defaultBg: `color-mix(in srgb, ${t.colors.text.primary} 8%, transparent)`,
        defaultColor: colors.textSecondary,
      },
      Alert: {
        colorText: colors.textPrimary,
        colorInfoBg: colors.bgElevated,
        colorInfoBorder: colors.borderL2,
      },
    },
  }
}
