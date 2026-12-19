import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import {
  formatBuildDetail,
  formatBuildShortAdmin,
  formatRevision,
  type BuildInfo,
} from '../build'
import { BuildTag } from '../components/BuildTag'

const BASE: BuildInfo = {
  version: '0.1.0',
  revision: '246d6949c609b8ab20f096d5f4b629a2844809e1',
  built_at: '2026-10-31T09:30:00Z',
  dirty: false,
}

describe('后台构建身份（纯函数 + 受控组件）', () => {
  it('短值取 7 位，未知写未知', () => {
    expect(formatRevision(BASE.revision)).toBe('246d694')
    expect(formatRevision(null)).toBe('revision 未知')
  })

  it('干净构建不带噪声', () => {
    expect(formatBuildShortAdmin(BASE)).toBe('v0.1.0 · 246d694')
  })

  it('本地改动显式标注', () => {
    expect(formatBuildShortAdmin({ ...BASE, dirty: true })).toBe('v0.1.0 · 246d694 · 本地改动')
  })

  it('dirty 未知既不写干净也不写脏', () => {
    const detail = formatBuildDetail({ ...BASE, dirty: null })
    expect(detail).toContain('工作区 未知')
    expect(detail).not.toContain('本地改动')
    expect(detail).not.toContain('工作区 干净')
  })

  it('头部标记按传入的构建值渲染，不复用全局状态', () => {
    render(<BuildTag build={{ ...BASE, revision: null }} />)
    expect(screen.getByText('v0.1.0 · revision 未知')).toBeInTheDocument()
  })

  it('头部标记带完整详情，且版本正确', () => {
    render(<BuildTag build={BASE} />)
    const tag = screen.getByText('v0.1.0 · 246d694')
    expect(tag).toHaveAttribute('title')
    expect(tag.getAttribute('title')).toContain(BASE.revision as string)
    expect(tag.getAttribute('title')).toContain('构建时间 2026-10-31T09:30:00Z')
  })
})
