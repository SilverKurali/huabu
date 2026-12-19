import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

const source = readFileSync('src/task/ErrorDrawer.tsx', 'utf8')

describe('ErrorDrawer 4pt 间距', () => {
  it('原始信息与区块使用真实 4pt token，不用 calc 保留非网格值', () => {
    expect(source).not.toMatch(/calc\(var\(--space-/)
    expect(source).toContain("padding: 'var(--space-3, 12px)'")
    expect(source).toContain("marginBottom: 'var(--space-5, 20px)'")
    expect(source).toContain("padding: 'var(--space-1, 4px) 0'")
  })
})
