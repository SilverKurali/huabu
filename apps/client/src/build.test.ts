import { describe, expect, it } from 'vitest'

import {
  formatBuildDetail,
  formatBuildShort,
  formatRevision,
  type BuildInfo,
} from './build'

const BASE: BuildInfo = {
  version: '0.2.0',
  revision: '246d6949c609b8ab20f096d5f4b629a2844809e1',
  built_at: '2026-10-31T09:30:00Z',
  dirty: false,
}

describe('构建身份展示（纯函数）', () => {
  it('有 revision 时取 7 位短值', () => {
    expect(formatRevision(BASE.revision)).toBe('246d694')
  })

  it('未知 revision 明确写未知，不伪造', () => {
    expect(formatRevision(null)).toBe('revision 未知')
    expect(formatBuildShort({ ...BASE, revision: null })).toBe('版本 0.2.0 · revision 未知')
  })

  it('干净构建不加噪声', () => {
    expect(formatBuildShort(BASE)).toBe('版本 0.2.0 · 246d694')
  })

  it('本地改动必须显式标注', () => {
    expect(formatBuildShort({ ...BASE, dirty: true })).toBe('版本 0.2.0 · 246d694 · 本地改动')
  })

  it('dirty 未知时既不说干净也不说脏', () => {
    const detail = formatBuildDetail({ ...BASE, dirty: null })
    expect(detail).toContain('工作区 未知')
    expect(detail).not.toContain('本地改动')
    expect(detail).not.toContain('工作区 干净')
  })

  it('详情给出四个字段的真实值', () => {
    const detail = formatBuildDetail(BASE)
    expect(detail).toContain('版本 0.2.0')
    expect(detail).toContain(BASE.revision as string)
    expect(detail).toContain('构建时间 2026-10-31T09:30:00Z')
    expect(detail).toContain('工作区 干净')
  })

  it('构建时间为空时写未知', () => {
    expect(formatBuildDetail({ ...BASE, built_at: null })).toContain('构建时间 未知')
  })
})
