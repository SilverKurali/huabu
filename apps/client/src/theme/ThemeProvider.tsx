import { DEFAULT_THEME, mergeTheme, themeToCssVars, type ThemeConfig } from '@huabu/shared'
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'

import { fetchTheme } from '@/api/client'

const ThemeCtx = createContext<ThemeConfig>(DEFAULT_THEME)

/**
 * 由 body 背景亮度推断原生控件的配色方案。
 *
 * 原生 `<select>` 的弹层、滚动条、日期选择器等由浏览器自己绘制，**不读**我们的
 * CSS 变量；只有 `color-scheme` 能让它们跟随主题。深色背景 → dark，浅色 → light。
 */
export function schemeForBackground(color: string): 'dark' | 'light' {
  const raw = String(color || '').trim().replace(/^#/, '')
  const hex = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw
  if (!/^[0-9a-f]{6}$/i.test(hex)) return 'dark'
  const n = parseInt(hex, 16)
  const r = (n >> 16) & 0xff
  const g = (n >> 8) & 0xff
  const b = n & 0xff
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  return luminance < 0.5 ? 'dark' : 'light'
}


function toRgb(color: string): { r: number; g: number; b: number } | null {
  const raw = String(color || '').trim().replace(/^#/, '')
  const hex = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw
  if (!/^[0-9a-f]{6}$/i.test(hex)) return null
  const n = parseInt(hex, 16)
  return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff }
}

function relativeLuminance({ r, g, b }: { r: number; g: number; b: number }): number {
  const channel = (v: number) => {
    const x = v / 255
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

function contrastRatio(a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }): number {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  const [hi, lo] = la > lb ? [la, lb] : [lb, la]
  return (hi + 0.05) / (lo + 0.05)
}

function toHex({ r, g, b }: { r: number; g: number; b: number }): string {
  const part = (v: number) => Math.round(v).toString(16).padStart(2, '0')
  return `#${part(r)}${part(g)}${part(b)}`
}

/**
 * 把品牌色压成"能当文字用"的版本（``--brand-ink``）。
 *
 * 为什么需要：品牌青 ``#04caf6`` 在深色底上对比度约 8:1，当文字没问题；但白标
 * 把 ``bodyBg`` 配成浅色后，同一串青字对比度掉到 1.95:1，几乎看不见。
 * 这里按背景亮度就地调和：往黑里压，取**仍满足 4.5:1** 的最亮版本——保留品牌
 * 色相与饱和感，同时保证可读。深色主题下第一次尝试就达标，返回值与原品牌色一致。
 */
function brandInkFor(brand: string, backgrounds: string | string[]): string {
  const brandRgb = toRgb(brand)
  const list = Array.isArray(backgrounds) ? backgrounds : [backgrounds]
  const bgRgbs = list.map(toRgb).filter((v): v is { r: number; g: number; b: number } => v !== null)
  if (!brandRgb || bgRgbs.length === 0) return brand
  const passesAll = (candidate: { r: number; g: number; b: number }) =>
    bgRgbs.every((bg) => contrastRatio(candidate, bg) >= 4.5)
  for (let keep = 1; keep >= 0.16; keep -= 0.04) {
    const mixed = {
      r: brandRgb.r * keep,
      g: brandRgb.g * keep,
      b: brandRgb.b * keep,
    }
    if (passesAll(mixed)) return toHex(mixed)
  }
  return toHex({ r: brandRgb.r * 0.16, g: brandRgb.g * 0.16, b: brandRgb.b * 0.16 })
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<ThemeConfig>(DEFAULT_THEME)

  useEffect(() => {
    let alive = true
    fetchTheme().then((partial) => {
      if (alive && partial) setTheme(mergeTheme(partial))
    })
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    const root = document.documentElement
    for (const [key, value] of Object.entries(themeToCssVars(theme))) {
      root.style.setProperty(key, value)
    }
    // 原生表单控件（select 弹层 / 滚动条）跟随主题明暗，否则深色页面里
    // 下拉选项会是「白底白字」或「系统浅色弹层」，看起来像坏掉了。
    const scheme = schemeForBackground(theme.colors.bodyBg)
    root.style.setProperty('--color-scheme', scheme)
    root.style.colorScheme = scheme
    // 品牌色当文字用时的可读版本：浅色白标下品牌青对比度只有 1.95:1，
    // 这里压到满足 4.5:1 的最亮版本；深色主题下与品牌色本身相同。
    root.style.setProperty(
      '--brand-ink',
      brandInkFor(theme.colors.primary, [
        theme.colors.bodyBg,
        theme.colors.floatBg,
        theme.colors.controlsBg,
      ]),
    )
    document.title = theme.brand.name || DEFAULT_THEME.brand.name
  }, [theme])

  return <ThemeCtx.Provider value={theme}>{children}</ThemeCtx.Provider>
}

export function useTheme(): ThemeConfig {
  return useContext(ThemeCtx)
}
