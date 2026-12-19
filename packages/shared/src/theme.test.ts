import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'
import { DEFAULT_THEME, mergeTheme, themeToCssVars, type ThemeConfig } from './theme'

describe('mergeTheme', () => {
  it('空对象返回默认主题', () => {
    expect(mergeTheme({})).toEqual(DEFAULT_THEME)
  })

  it('null / undefined 返回默认主题', () => {
    expect(mergeTheme(null)).toEqual(DEFAULT_THEME)
    expect(mergeTheme(undefined)).toEqual(DEFAULT_THEME)
  })

  it('部分覆盖 brand 时其余字段保留默认值', () => {
    const t = mergeTheme({ brand: { name: '客户A' } })
    expect(t.brand.name).toBe('客户A')
    expect(t.brand.logoUrl).toBe(DEFAULT_THEME.brand.logoUrl)
    expect(t.colors.primary).toBe('#04caf6')
  })

  it('部分覆盖嵌套 colors.text 时保留未覆盖的层级', () => {
    const t = mergeTheme({ colors: { text: { primary: '#eeeeee' } } })
    expect(t.colors.text.primary).toBe('#eeeeee')
    expect(t.colors.text.secondary).toBe('#b2bbc5')
    expect(t.colors.canvasBg).toBe('#101315')
  })

  it('undefined 字段不覆盖默认值', () => {
    const t = mergeTheme({ colors: { primary: undefined } })
    expect(t.colors.primary).toBe('#04caf6')
  })

  it('不修改 DEFAULT_THEME 本体', () => {
    mergeTheme({ colors: { primary: '#ff0000' } })
    expect(DEFAULT_THEME.colors.primary).toBe('#04caf6')
    expect(DEFAULT_THEME.colors.nodeBorderSelected).toBe('#04caf6')
  })

  it('primary-only 白标让节点选中色继承本次 primary', () => {
    const t = mergeTheme({ colors: { primary: '#123456' } })
    expect(t.colors.primary).toBe('#123456')
    expect(t.colors.nodeBorderSelected).toBe('#123456')
    expect(themeToCssVars(t)['--brand']).toBe('#123456')
    expect(themeToCssVars(t)['--canvas-node-border-selected']).toBe('#123456')
  })

  it('显式 nodeBorderSelected 优先于 primary 派生', () => {
    const t = mergeTheme({
      colors: { primary: '#123456', nodeBorderSelected: '#abcdef' },
    })
    expect(t.colors.nodeBorderSelected).toBe('#abcdef')
  })

  it('primary 或 selected 为 undefined 时不触发错误派生', () => {
    const primaryUndefined = mergeTheme({ colors: { primary: undefined } })
    expect(primaryUndefined.colors.nodeBorderSelected).toBe(
      DEFAULT_THEME.colors.nodeBorderSelected,
    )
    const selectedUndefined = mergeTheme({ colors: { nodeBorderSelected: undefined } })
    expect(selectedUndefined.colors.nodeBorderSelected).toBe(
      DEFAULT_THEME.colors.nodeBorderSelected,
    )
  })
})

describe('themeToCssVars', () => {
  it('输出品牌主色与画布底', () => {
    const vars = themeToCssVars(DEFAULT_THEME)
    expect(vars['--brand']).toBe('#04caf6')
    expect(vars['--canvas-bg']).toBe('#101315')
    expect(vars['--canvas-node-bg']).toBe('#171b1f')
  })

  it('尺寸带 px 单位', () => {
    const vars = themeToCssVars(DEFAULT_THEME)
    expect(vars['--radius-node']).toBe('12px')
    expect(vars['--base-size']).toBe('13px')
  })

  it('输出状态色与交互控件边界', () => {
    expect(DEFAULT_THEME.colors).toMatchObject({
      success: '#22c55e',
      warning: '#f59e0b',
      danger: '#ef4444',
    })
    expect(DEFAULT_THEME.colors.border.control).toBe('#89949f')
    expect(themeToCssVars(DEFAULT_THEME)).toMatchObject({
      '--success': '#22c55e',
      '--warning': '#f59e0b',
      '--danger': '#ef4444',
      '--control-border': '#89949f',
    })
  })
})

describe('默认主题镜像与静态令牌接入', () => {
  it('服务端 default.json 与 DEFAULT_THEME 完全 parity', () => {
    const serverTheme = JSON.parse(
      readFileSync(new URL('../../../apps/server/theme/default.json', import.meta.url), 'utf8'),
    ) as ThemeConfig
    expect(serverTheme).toEqual(DEFAULT_THEME)
  })

  it('客户端首先导入 tokens.css，再加载 Tailwind', () => {
    const css = readFileSync(new URL('../../../apps/client/src/index.css', import.meta.url), 'utf8')
    expect(css.trimStart().startsWith("@import '../../../design/contract/tokens.css';")).toBe(true)
    expect(css.indexOf("@import '../../../design/contract/tokens.css';")).toBeLessThan(
      css.indexOf('@tailwind base;'),
    )
  })

  it('客户端删除重复语义块与旧 space5/6 定义但保留基础样式', () => {
    const css = readFileSync(new URL('../../../apps/client/src/index.css', import.meta.url), 'utf8')
    for (const declaration of [
      '--brand:',
      '--surface-page:',
      '--fs-title:',
      '--space-5:',
      '--space-6:',
      '--space-8:',
      '--radius-panel:',
      '--focus-ring:',
    ]) {
      expect(css).not.toContain(declaration)
    }
    expect(css).toContain('color-scheme: dark;')
    expect(css).toContain('.react-flow__controls-button')
    expect(css).toContain(':focus-visible')
  })

  it('tokens Layer 1 与 themeToCssVars 的默认 resolved 值 parity', () => {
    const css = readFileSync(new URL('../../../design/contract/tokens.css', import.meta.url), 'utf8')
    const layer1 = css.match(/\/\* Layer 1[\s\S]*?:root\s*\{([\s\S]*?)\}/)?.[1]
    expect(layer1).toBeDefined()
    const declarations = new Map<string, string>()
    for (const match of layer1?.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g) ?? []) {
      declarations.set(match[1], match[2].trim().replace(/\s+/g, ' '))
    }

    const runtime = themeToCssVars(DEFAULT_THEME)
    for (const [key, value] of Object.entries(runtime)) {
      const declaration = declarations.get(key)
      expect(declaration, `${key} 缺少 Layer 1 镜像`).toBeDefined()
      const alias = declaration?.match(/^var\((--[\w-]+),\s*[^)]+\)$/)?.[1]
      const resolved = alias ? runtime[alias] : declaration
      expect(resolved, `${key} 的 Layer 1 与运行时值不一致`).toBe(value)
    }
  })

  it('契约注释记录已接入状态与 space computed 验收方法', () => {
    const tokens = readFileSync(new URL('../../../design/contract/tokens.css', import.meta.url), 'utf8')
    const design = readFileSync(new URL('../../../design/contract/DESIGN.md', import.meta.url), 'utf8')
    expect(tokens).toContain('已接入客户端与管理后台')
    expect(tokens).not.toContain('当前不导入应用')
    expect(design).toContain('后台启动时读取 `/api/public/theme`')
    expect(design).toContain('getComputedStyle')
    expect(design).toContain('padding')
    expect(design).toContain('gap')
  })
})
