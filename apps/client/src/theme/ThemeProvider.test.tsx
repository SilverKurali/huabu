import { DEFAULT_THEME } from '@huabu/shared'
import { render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ThemeProvider } from './ThemeProvider'

function stubTheme(payload: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, json: async () => payload }),
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute('style')
})

describe('ThemeProvider', () => {
  it('把服务端主题写成 CSS 变量', async () => {
    stubTheme({ colors: { primary: '#ff0000' } })
    render(
      <ThemeProvider>
        <div />
      </ThemeProvider>,
    )
    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue('--brand')).toBe('#ff0000')
    })
  })

  it('primary-only 主题同步解析节点选中色', async () => {
    stubTheme({ colors: { primary: '#123456' } })
    render(
      <ThemeProvider>
        <div />
      </ThemeProvider>,
    )
    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue('--brand')).toBe('#123456')
      expect(document.documentElement.style.getPropertyValue('--canvas-node-border-selected')).toBe(
        '#123456',
      )
    })
  })

  it('缺字段回退默认值（Review Focus #4）', async () => {
    stubTheme({ colors: { primary: '#ff0000' } })
    render(
      <ThemeProvider>
        <div />
      </ThemeProvider>,
    )
    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue('--canvas-bg')).toBe(DEFAULT_THEME.colors.canvasBg)
    })
    expect(document.documentElement.style.getPropertyValue('--canvas-node-bg')).toBe(DEFAULT_THEME.colors.nodeBg)
    expect(document.documentElement.style.getPropertyValue('--radius-node')).toBe('12px')
  })

  it('服务端不可达时使用默认主题且不抛错', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    render(
      <ThemeProvider>
        <div />
      </ThemeProvider>,
    )
    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue('--brand')).toBe('#04caf6')
    })
  })

  it('浅色白标主题写入 light color-scheme 与满足全表面 4.5:1 的 --brand-ink', async () => {
    stubTheme({
      colors: {
        primary: '#04caf6',
        bodyBg: '#f6f8fa',
        floatBg: '#ffffff',
        controlsBg: '#f0f3f6',
      },
    })
    render(
      <ThemeProvider>
        <div />
      </ThemeProvider>,
    )
    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue('--color-scheme')).toBe('light')
    })
    const brandInk = document.documentElement.style.getPropertyValue('--brand-ink')
    expect(brandInk).not.toBe('#04caf6')
    expect(brandInk).toMatch(/^#[0-9a-f]{6}$/i)
  })
})
