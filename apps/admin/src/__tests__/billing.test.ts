import { describe, expect, it } from 'vitest'

import { describeBilling, diffFields } from '../modelBilling'
import type { ModelRow } from '../api'

const base: ModelRow = {
  uid: 'u1',
  id: 'x',
  provider: 'p',
  display_name: 'X',
  kind: 'image',
  credit_rate: 15,
  supports_reference: false,
  enabled: true,
  cost_unit: 'per_image',
}

describe('describeBilling：三种计费语义必须分开说', () => {
  it('付费文本模型：列表写「预扣 + 按量结算」，抽屉说明成本与毛利直接决定实扣', () => {
    const info = describeBilling({ ...base, kind: 'text', cost_unit: 'per_1m_token', credit_rate: 5 })
    expect(info.label).toBe('预扣 5 · 按量结算')
    // 成本/毛利就是实扣价格的直接决定因素，文案必须这么说，不能写"成本不影响扣费"
    // 预扣与实扣是两件独立的事：预扣只由手填的 credit_rate 决定
    expect(info.detail).toContain('改成本价 / 毛利不会动它')
    expect(info.detail).toContain('成本价 × 实际 token 用量 × 毛利 ÷ 积分汇率')
    // 补扣允许扣成欠款，运营要能提前知道
    expect(info.detail).toContain('欠款')
    expect(info.detail).not.toContain('不影响用户扣费')
    expect(info.detail).not.toContain('按公式重算预扣')
  })

  it('固定价模型：成本与扣费无关，且不把 per_second 说成按秒计费', () => {
    const info = describeBilling({ ...base, cost_unit: 'per_second', credit_rate: 8 })
    expect(info.label).toBe('8 / 次')
    expect(info.detail).toContain('每次固定扣本页填的积分')
    expect(info.detail).toContain('不影响用户扣费')
    expect(info.detail).not.toContain('按秒')
  })

  it('免费通道：列表写「免费 N」，抽屉说明发放规则且成本只作记录', () => {
    const info = describeBilling({ ...base, is_free: true, credit_rate: 0, free_credit_rate: 2 })
    expect(info.label).toBe('免费 2')
    expect(info.detail).toContain('每天 40')
    expect(info.detail).toContain('07:00')
    expect(info.detail).toContain('只作对账')
  })

  it('图片模型即使写了 token 成本单位，也仍是固定价（不走按量结算）', () => {
    const info = describeBilling({ ...base, kind: 'image', cost_unit: 'per_1m_token', credit_rate: 12 })
    expect(info.kind).toBe('paid-fixed')
    expect(info.label).toBe('12 / 次')
    expect(info.detail).toContain('不影响用户扣费')
  })

  it('免费通道缺 free_credit_rate 时按 1 兜底，不显示 undefined', () => {
    const info = describeBilling({ ...base, is_free: true, free_credit_rate: undefined })
    expect(info.label).toBe('免费 1')
  })
})

describe('diffFields：只在真的改了才进 diff', () => {
  it('浮点误差与非改动不产生 diff', () => {
    const draft = { credit_rate: 15, cost_input: 0.36, margin: 1.2000000001, enabled: true }
    const row: ModelRow = { ...base, cost_input: 0.36, margin: 1.2, enabled: true }
    expect(diffFields(row, draft)).toEqual([])
  })

  it('列出字段旧值到新值', () => {
    const row: ModelRow = { ...base, credit_rate: 15 }
    const diff = diffFields(row, { credit_rate: 20 })
    expect(diff).toHaveLength(1)
    expect(diff[0]).toMatchObject({ field: 'credit_rate', label: '每次扣多少积分', before: 15, after: 20 })
  })

  it('免费开关切换也进 diff', () => {
    const row: ModelRow = { ...base, is_free: false }
    const diff = diffFields(row, { is_free: true })
    expect(diff[0]).toMatchObject({ field: 'is_free', before: false, after: true })
  })

  it('只改成本/毛利时，diff 里不会冒出一个"预扣变了"的改动', () => {
    const row: ModelRow = { ...base, credit_rate: 15, cost_input: 1, margin: 1.2 }
    const diff = diffFields(row, { margin: 1.5 })
    expect(diff.map((c) => c.field)).toEqual(['margin'])
    expect(diff.some((c) => c.field === 'credit_rate')).toBe(false)
  })
})
