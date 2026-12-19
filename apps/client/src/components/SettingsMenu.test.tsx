import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { SettingsMenu } from './SettingsMenu'
import type { BuildInfo } from '@/build'

const BUILD: BuildInfo = {
  version: '0.2.0',
  revision: '246d6949c609b8ab20f096d5f4b629a2844809e1',
  built_at: '2026-10-31T09:30:00Z',
  dirty: false,
}

function openMenu(build?: BuildInfo) {
  render(<SettingsMenu onReplayTour={vi.fn()} build={build} />)
  fireEvent.click(screen.getByTitle('设置'))
}

describe('设置菜单里的构建身份', () => {
  it('构建值完整时显示版本与短 revision', () => {
    openMenu(BUILD)
    expect(screen.getByText('版本 0.2.0 · 246d694')).toBeInTheDocument()
  })

  it('本地改动的构建必须被标出来', () => {
    openMenu({ ...BUILD, dirty: true })
    expect(screen.getByText('版本 0.2.0 · 246d694 · 本地改动')).toBeInTheDocument()
  })

  it('没有 revision 时明确写未知，而不是留空或编造', () => {
    openMenu({ ...BUILD, revision: null })
    expect(screen.getByText('版本 0.2.0 · revision 未知')).toBeInTheDocument()
  })

  it('悬浮详情给出构建时间；dirty 未知时只写未知', () => {
    openMenu({ ...BUILD, built_at: null, dirty: null })
    const line = screen.getByText(/^版本 0\.2\.0/)
    expect(line).toHaveAttribute('title')
    const detail = line.getAttribute('title') as string
    expect(detail).toContain('构建时间 未知')
    expect(detail).toContain('工作区 未知')
  })

  it('不传 build 时用编译期注入的值，不会渲染空字符串', () => {
    openMenu()
    expect(screen.getByText(/^版本 \d+\.\d+\.\d+/)).toBeInTheDocument()
  })
})
