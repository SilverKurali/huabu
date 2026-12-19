import { describe, expect, it } from 'vitest'

import { fmtTime, fmtWallet, isUuid, prettyJson, signedAmount, walletClass } from '../format'

describe('format 工具', () => {
  it('审计的 changes 是 JSON 字符串，要解析成结构再展示', () => {
    const raw = '[{"field":"credit_rate","before":15,"after":20}]'
    expect(prettyJson(raw)).toContain('"after": 20')
    expect(prettyJson(raw)).not.toContain('\\"')
  })

  it('解析不了就原样返回，不吞内容', () => {
    expect(prettyJson('not json')).toBe('not json')
  })

  it('user_id 必须是完整 UUID（后端对非 UUID 返回 invalid_filter）', () => {
    expect(isUuid('6f1c1e2a-1111-4222-8333-944455556666')).toBe(true)
    expect(isUuid('alice')).toBe(false)
    expect(isUuid('6f1c1e2a-1111-4222-8333')).toBe(false)
  })

  it('金额正负与钱包标签', () => {
    expect(signedAmount(40)).toBe('+40')
    expect(signedAmount(-5)).toBe('-5')
    expect(walletClass(40)).toContain('ledger-amount--in')
    expect(walletClass(-5)).toContain('ledger-amount--out')
    expect(fmtWallet('free')).toBe('免费通道')
    expect(fmtWallet(undefined)).toBe('—')
  })
})

describe('fmtTime 的时区语义', () => {
  /**
   * 后端把 datetime 存成 naive UTC（models 里 `datetime.now(timezone.utc)`），
   * SQLite 读回时 tzinfo 丢了，FastAPI 序列化成**没有偏移**的 ISO。
   * 浏览器 `new Date('2026-10-30T17:14:10')` 会把它当成本地时间，
   * 于是东八区看到的时间整体早 8 小时（实际 10/31 01:14，显示 10/30 17:14）。
   */
  const NAIVE = '2026-10-30T17:14:10'
  const ZULU = '2026-10-30T17:14:10Z'
  const OFFSET = '2026-10-31T01:14:10+08:00'

  it('无偏移的 ISO 按 UTC 解释：与同值的 Z 完全一致', () => {
    expect(fmtTime(NAIVE)).toBe(fmtTime(ZULU))
  })

  it('无偏移的 ISO 按 UTC 解释：与同一时刻的 +08:00 写出完全一致', () => {
    expect(fmtTime(NAIVE)).toBe(fmtTime(OFFSET))
  })

  it('无偏移值的展示等于该 UTC 时刻的本地化结果（与运行机器时区无关）', () => {
    const expected = new Date(Date.UTC(2026, 9, 30, 17, 14, 10)).toLocaleString('zh-CN', {
      hour12: false,
    })
    expect(fmtTime(NAIVE)).toBe(expected)
  })

  it('东八区下无偏移 UTC 显示为次日 01:14（不被当成本地 17:14）', () => {
    if (process.env.TZ !== 'Asia/Shanghai') return
    const shown = fmtTime(NAIVE)
    expect(shown).toContain('2026/10/31')
    expect(shown).toContain('01:14:10')
    expect(shown).not.toContain('17:14')
  })

  it('带显式 Z / 偏移的值保持原有语义，不被二次平移', () => {
    const z = new Date(ZULU).toLocaleString('zh-CN', { hour12: false })
    const o = new Date(OFFSET).toLocaleString('zh-CN', { hour12: false })
    expect(fmtTime(ZULU)).toBe(z)
    expect(fmtTime(OFFSET)).toBe(o)
    expect(fmtTime(ZULU)).toBe(fmtTime(OFFSET))
  })

  it('SQLite 原始空格分隔的无偏移时间同样按 UTC 解释', () => {
    expect(fmtTime('2026-10-30 17:14:10')).toBe(fmtTime(ZULU))
  })

  it('空值与非法值兼容，且不抛异常', () => {
    expect(fmtTime(null)).toBe('—')
    expect(fmtTime(undefined)).toBe('—')
    expect(fmtTime('')).toBe('—')
    expect(fmtTime('not-a-time')).toBe('not-a-time')
  })
})
