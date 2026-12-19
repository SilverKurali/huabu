import { describe, expect, it } from 'vitest'

import type { FreeWalletDto } from '@/api/client'
import {
  FREE_FALLBACK_SHORT_HINT,
  freeFallbackCost,
  freeGrantTime,
  freeLabel,
  paidDebtHint,
  paidLabel,
  priceNote,
  walletGate,
} from './balances'

const wallet = (patch: Partial<FreeWalletDto> = {}): FreeWalletDto => ({
  balance: 40,
  daily_grant: 40,
  day: '2026-10-31',
  timezone: 'Asia/Shanghai',
  window_open: true,
  grant_at: '2026-10-31T07:00:00+08:00',
  expires_at: '2026-11-01T00:00:00+08:00',
  ...patch,
})

const freeModel = { is_free: true, free_credit_rate: 1 }
const paidModel = { is_free: false, free_credit_rate: 0 }

describe('双钱包展示文案', () => {
  it('付费为正显示余额，为负显示欠款并引导充值', () => {
    expect(paidLabel(120)).toBe('付费积分 120')
    expect(paidLabel(0)).toBe('付费积分 0')
    expect(paidLabel(-7)).toBe('付费积分欠 7 · 去充值')
  })

  it('免费窗口开着显示余额，关着显示 0 与发放时刻', () => {
    expect(freeLabel(40, wallet())).toBe('免费积分 40')
    expect(freeLabel(0, wallet({ window_open: false }))).toBe('免费积分 0（07:00 发放）')
    // 还没拿到钱包快照时不假装窗口关闭
    expect(freeLabel(12, null)).toBe('免费积分 12')
  })

  it('发放时刻优先取服务端 grant_at，取不到退回 07:00', () => {
    expect(freeGrantTime(wallet())).toBe('07:00')
    expect(freeGrantTime(wallet({ grant_at: '2026-10-31T06:30:00+08:00' }))).toBe('06:30')
    expect(freeGrantTime(null)).toBe('07:00')
  })
})

describe('按通道判定能否提交', () => {
  it('免费模型只看免费额度，付费欠款不影响', () => {
    expect(walletGate(freeModel, { credits: -50, freeCredits: 40 }).blocked).toBe(false)
  })

  it('免费额度不足、窗口已开：付费够兜底就放行并提示半价兜底（与服务端一致）', () => {
    const gate = walletGate(freeModel, { credits: 999, freeCredits: 0, windowOpen: true })
    expect(gate.blocked).toBe(false)
    expect(gate.notice).toContain('半价兜底')
    expect(gate.notice).toContain('1 付费积分')
  })

  it('免费不足且付费也不够兜底：拦截并说明兜底价', () => {
    const gate = walletGate(freeModel, { credits: 0, freeCredits: 0, windowOpen: true })
    expect(gate.blocked).toBe(true)
    expect(gate.message).toContain(FREE_FALLBACK_SHORT_HINT)
    expect(gate.message).toContain('兜底需要 1')
    // 3 免费积分的兜底价 = ceil(3/2) = 2
    const gate3 = walletGate({ is_free: true, free_credit_rate: 3 }, { credits: 1, freeCredits: 0, windowOpen: true })
    expect(gate3.blocked).toBe(true)
    expect(gate3.message).toContain('兜底需要 2')
    expect(walletGate({ is_free: true, free_credit_rate: 3 }, { credits: 2, freeCredits: 0, windowOpen: true }).blocked).toBe(false)
  })

  it('免费窗口未开（07:00 前）：拦下并说明开放时间，兜底也不可用', () => {
    const gate = walletGate(freeModel, { credits: 999, freeCredits: 0, windowOpen: false })
    expect(gate.blocked).toBe(true)
    expect(gate.message).toContain('07:00')
    expect(gate.message).toContain('未到开放时间')
  })

  it('免费模型按模型自己的 free_credit_rate 算门槛', () => {
    expect(walletGate({ is_free: true, free_credit_rate: 3 }, { credits: 0, freeCredits: 2 }).blocked).toBe(true)
    expect(walletGate({ is_free: true, free_credit_rate: 3 }, { credits: 0, freeCredits: 3 }).blocked).toBe(false)
    // 没有声明费率时按 1 计
    expect(walletGate({ is_free: true }, { credits: 0, freeCredits: 1 }).blocked).toBe(false)
  })

  it('付费模型只看付费余额，免费额度用完不影响', () => {
    expect(walletGate(paidModel, { credits: 5, freeCredits: 0 }).blocked).toBe(false)
    const gate = walletGate(paidModel, { credits: -15, freeCredits: 40 })
    expect(gate.blocked).toBe(true)
    expect(gate.message).toBe(paidDebtHint(-15))
    expect(gate.message).toBe('付费欠 15 积分，充值后可继续')
  })

  it('模型未知（目录还没加载）时按付费通道处理，不误放免费任务', () => {
    expect(walletGate(undefined, { credits: 10, freeCredits: 40 }).blocked).toBe(false)
    expect(walletGate(undefined, { credits: -1, freeCredits: 40 }).blocked).toBe(true)
  })
})

describe('引导模板的逐节点价格说明', () => {
  it('免费模型按次扣免费积分，取模型自己的费率，缺省按 1', () => {
    expect(priceNote({ kind: 'image', credit_rate: 0, is_free: true })).toEqual({
      tone: 'free',
      label: '1 免费积分/次',
      detail: '免费额度每天 07:00 发放 40、次日 00:00 失效；用完后按半价自动转付费积分兜底（至少 1 分）',
    })
    expect(priceNote({ kind: 'image', credit_rate: 0, is_free: true, free_credit_rate: 3 }).label)
      .toBe('3 免费积分/次')
  })

  it('按量文本：预扣金额 + 补退说明', () => {
    const note = priceNote({ kind: 'text', credit_rate: 8, is_free: false, cost_unit: 'per_1m_token' })
    expect(note.tone).toBe('metered')
    expect(note.label).toBe('预扣 8 付费积分')
    expect(note.detail).toContain('按实际用量结算')
    expect(note.detail).toContain('补扣')
  })

  it('缺 cost_unit 的文本不假定固定价，标 unknown 且说明以服务端为准', () => {
    const missing = priceNote({ kind: 'text', credit_rate: 5, is_free: false })
    expect(missing.tone).toBe('unknown')
    expect(missing.label).toBe('预扣 5 付费积分')
    expect(missing.detail).toContain('最终以服务端结算为准')

    const blank = priceNote({ kind: 'text', credit_rate: 5, is_free: false, cost_unit: '' })
    expect(blank.tone).toBe('unknown')
  })

  it('文本但不是按 token 计量时按固定次价', () => {
    const note = priceNote({ kind: 'text', credit_rate: 5, is_free: false, cost_unit: 'per_call' })
    expect(note.tone).toBe('fixed')
    expect(note.label).toBe('5 付费积分/次')
  })

  it('视频的 per_second 不写成按秒计费', () => {
    const note = priceNote({ kind: 'video', credit_rate: 120, is_free: false, cost_unit: 'per_second' })
    expect(note.tone).toBe('fixed')
    expect(note.label).toBe('120 付费积分/次')
    expect(`${note.label}${note.detail}`).not.toContain('按秒')
  })

  it('免费优先于计价单位', () => {
    const note = priceNote({ kind: 'text', credit_rate: 0, is_free: true, cost_unit: 'per_1m_token' })
    expect(note.tone).toBe('free')
  })

  it('只出现用户积分，不出现成本字段、合计或自动退款承诺', () => {
    const samples = [
      priceNote({ kind: 'image', credit_rate: 120, is_free: false, cost_unit: 'per_image' }),
      priceNote({ kind: 'text', credit_rate: 8, is_free: false, cost_unit: 'per_1m_token' }),
      priceNote({ kind: 'text', credit_rate: 5, is_free: false }),
      priceNote({ kind: 'image', credit_rate: 0, is_free: true, free_credit_rate: 1 }),
    ]
    for (const note of samples) {
      const text = `${note.label} ${note.detail}`
      expect(text).not.toContain('cost_input')
      expect(text).not.toContain('cost_output')
      expect(text).not.toContain('margin')
      expect(text).not.toContain('合计')
      expect(text).not.toContain('自动退款')
      expect(text).not.toContain('已退回')
    }
  })

  it('固定价的结算措辞以服务端记录为准', () => {
    const note = priceNote({ kind: 'image', credit_rate: 120, is_free: false, cost_unit: 'per_image' })
    expect(note.tone).toBe('fixed')
    expect(note.label).toBe('120 付费积分/次')
    expect(note.detail).toContain('以服务端记录为准')
  })
})

describe('freeFallbackCost 与服务端同式', () => {
  it('0.5 倍向上取整、至少 1 分：1→1、2→1、3→2、4→2', () => {
    expect(freeFallbackCost(1)).toBe(1)
    expect(freeFallbackCost(2)).toBe(1)
    expect(freeFallbackCost(3)).toBe(2)
    expect(freeFallbackCost(4)).toBe(2)
    expect(freeFallbackCost(0)).toBe(1)
  })
})
