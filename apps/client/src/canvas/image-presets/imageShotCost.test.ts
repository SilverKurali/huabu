import { describe, expect, it } from 'vitest'

import type { ModelDto } from '@/api/client'

import {
  IMAGE_SHOT_COUNT,
  describeSettledSpend,
  describeShotSpend,
  estimateImageShot,
  shotBillingLine,
} from './imageShotCost'

/** 付费图片模型：一次 3 付费积分 */
const PAID_MODEL: ModelDto = {
  id: 'img-paid',
  provider: 'mock',
  display_name: '付费图片',
  kind: 'image',
  credit_rate: 3,
  supports_reference: true,
}

/** 免费图片模型：一次 4 免费积分，用完按 ceil(4/2)=2 付费积分兜底 */
const FREE_MODEL: ModelDto = {
  id: 'img-free',
  provider: 'mock',
  display_name: '免费图片',
  kind: 'image',
  credit_rate: 0,
  supports_reference: true,
  is_free: true,
  free_credit_rate: 4,
}

/** 一次提交只生成一张（两个弹窗都只发一个 generate 请求） */
describe('IMAGE_SHOT_COUNT', () => {
  it('是一次提交一张', () => {
    expect(IMAGE_SHOT_COUNT).toBe(1)
  })
})

describe('estimateImageShot · 付费模型', () => {
  it('余额够时给出准确的单价与合计，且不提醒', () => {
    const estimate = estimateImageShot(PAID_MODEL, { credits: 20, freeCredits: 0 })
    expect(estimate).not.toBeNull()
    expect(estimate?.channel).toBe('paid')
    expect(estimate?.channelLabel).toBe('付费积分')
    expect(estimate?.wallet).toBe('paid')
    expect(estimate?.unitCredits).toBe(3)
    expect(estimate?.shots).toBe(1)
    expect(estimate?.totalCredits).toBe(3)
    expect(estimate?.unitLabel).toBe('3 付费积分/次')
    expect(estimate?.totalLabel).toBe('本次 1 张 · 合计 3 付费积分')
    // 该提示的才提示：正常付费不该弹任何提醒
    expect(estimate?.notice).toBeUndefined()
    expect(estimate?.blockedMessage).toBeUndefined()
  })

  it('付费余额为负时按欠费拦下，并给出欠多少', () => {
    const estimate = estimateImageShot(PAID_MODEL, { credits: -5, freeCredits: 0 })
    expect(estimate?.channel).toBe('blocked')
    expect(estimate?.blockedMessage).toBe('付费欠 5 积分，充值后可继续')
  })
})

describe('estimateImageShot · 免费额度', () => {
  it('免费余额够时走免费通道，金额按免费单价算', () => {
    const estimate = estimateImageShot(FREE_MODEL, { credits: 0, freeCredits: 4 })
    expect(estimate?.channel).toBe('free')
    expect(estimate?.channelLabel).toBe('免费额度')
    expect(estimate?.wallet).toBe('free')
    expect(estimate?.unitCredits).toBe(4)
    expect(estimate?.totalCredits).toBe(4)
    expect(estimate?.unitLabel).toBe('4 免费积分/次')
    expect(estimate?.totalLabel).toBe('本次 1 张 · 合计 4 免费积分（不扣付费积分）')
    expect(estimate?.notice).toBeUndefined()
    expect(estimate?.blockedMessage).toBeUndefined()
  })

  it('免费额度用完、窗口已开时按半价兜底并提醒（不拦提交）', () => {
    const estimate = estimateImageShot(FREE_MODEL, { credits: 20, freeCredits: 0, windowOpen: true })
    expect(estimate?.channel).toBe('fallback')
    expect(estimate?.channelLabel).toBe('半价兜底')
    expect(estimate?.wallet).toBe('paid')
    expect(estimate?.unitCredits).toBe(2)
    expect(estimate?.totalCredits).toBe(2)
    expect(estimate?.unitLabel).toBe('2 付费积分/次')
    expect(estimate?.totalLabel).toBe('本次 1 张 · 合计 2 付费积分（免费额度用完后的半价兜底）')
    expect(estimate?.notice).toBe('免费额度已用完：本次将按 2 付费积分半价兜底（原免费 4）')
    expect(estimate?.blockedMessage).toBeUndefined()
  })

  it('免费额度还没发放（窗口未开）时拦下，不再算成半价兜底', () => {
    const estimate = estimateImageShot(FREE_MODEL, { credits: 20, freeCredits: 0, windowOpen: false })
    expect(estimate?.channel).toBe('blocked')
    expect(estimate?.blockedMessage).toBe('免费通道每天 07:00 发放，当前未到开放时间：本次需要 4，剩余 0')
  })

  it('付费余额不够兜底时拦下，并说明兜底要多少', () => {
    const estimate = estimateImageShot(FREE_MODEL, { credits: 1, freeCredits: 0, windowOpen: true })
    expect(estimate?.channel).toBe('blocked')
    expect(estimate?.blockedMessage).toBe(
      '免费额度已用完，付费积分也不够兜底：兜底需要 2 积分（原免费 4 的 0.5 倍），当前付费 1',
    )
  })
})

describe('estimateImageShot · 没有模型', () => {
  it('没有选中模型时返回 null（调用方显示"没有可用的图片模型"）', () => {
    expect(estimateImageShot(null, { credits: 100, freeCredits: 100 })).toBeNull()
    expect(estimateImageShot(undefined, { credits: 100, freeCredits: 100 })).toBeNull()
  })
})

describe('describeShotSpend · 实际扣了多少', () => {
  it('走免费通道：按免费余额的减少量算', () => {
    const spend = describeShotSpend({ credits: 10, freeCredits: 4 }, { credits_left: 10, free_credits_left: 0 }, null)
    expect(spend.channel).toBe('free')
    expect(spend.freeSpent).toBe(4)
    expect(spend.paidSpent).toBe(0)
    expect(spend.totalCredits).toBe(4)
    expect(spend.text).toBe('本次预扣 4 免费积分')
    expect(spend.warning).toBeUndefined()
  })

  it('走半价兜底：说清楚扣的是付费积分，并给出提醒', () => {
    const estimate = estimateImageShot(FREE_MODEL, { credits: 10, freeCredits: 0, windowOpen: true })
    const spend = describeShotSpend(
      { credits: 10, freeCredits: 0 },
      { credits_left: 8, free_credits_left: 0, credit_cost: 2 },
      estimate,
    )
    expect(spend.channel).toBe('paid')
    expect(spend.paidSpent).toBe(2)
    expect(spend.text).toBe('免费额度已用完，本次按 2 付费积分半价兜底')
    expect(spend.warning).toBe('免费额度已用完：这一张走了半价兜底，扣 2 付费积分')
    // 半句不重复前提，只补"实际扣多少"
    expect(spend.warningSuffix).toBe('实际扣 2 付费积分')
  })

  it('付费通道：实际扣费与预估一致时不报警', () => {
    const estimate = estimateImageShot(PAID_MODEL, { credits: 20, freeCredits: 0 })
    const spend = describeShotSpend({ credits: 20, freeCredits: 0 }, { credits_left: 17, free_credits_left: 0 }, estimate)
    expect(spend.paidSpent).toBe(3)
    expect(spend.text).toBe('本次预扣 3 付费积分')
    expect(spend.warning).toBeUndefined()
  })

  it('付费通道：实际扣费与预估不一致时报警', () => {
    const estimate = estimateImageShot(PAID_MODEL, { credits: 20, freeCredits: 0 })
    const spend = describeShotSpend({ credits: 20, freeCredits: 0 }, { credits_left: 14, free_credits_left: 0 }, estimate)
    expect(spend.paidSpent).toBe(6)
    expect(spend.warning).toBe('实际扣 6 付费积分，与界面预估的 3 不一致')
    expect(spend.warningSuffix).toBe('与界面预估的 3 不一致')
  })

  it('两个钱包都少了：按两段分别报', () => {
    const spend = describeShotSpend({ credits: 10, freeCredits: 4 }, { credits_left: 8, free_credits_left: 3 }, null)
    expect(spend.channel).toBe('mixed')
    expect(spend.text).toBe('本次预扣 1 免费积分 + 2 付费积分')
  })

  it('余额没动：说没扣积分', () => {
    const spend = describeShotSpend({ credits: 20, freeCredits: 0 }, { credits_left: 20, free_credits_left: 0 }, null)
    expect(spend.channel).toBe('none')
    expect(spend.text).toBe('本次没有扣积分')
  })

  it('回执没带余额时退回预扣金额，并说明以结算为准', () => {
    const spend = describeShotSpend({ credits: 20, freeCredits: 0 }, { credit_cost: 3 }, null)
    expect(spend.totalCredits).toBe(3)
    expect(spend.text).toBe('服务端预扣 3 付费积分（回执没带余额变动，实际以任务结算为准）')
  })
})

describe('describeSettledSpend · 结算后的净扣', () => {
  it('只有净扣时只说净扣', () => {
    expect(describeSettledSpend({ charged: 3, refunded: 0, extra_charged: 0 })).toBe('本次净扣 3 积分')
  })

  it('有退回时一并说', () => {
    expect(describeSettledSpend({ charged: 3, refunded: 1, extra_charged: 0 })).toBe('本次净扣 3 积分（已退回 1）')
  })

  it('有补扣时一并说', () => {
    expect(describeSettledSpend({ charged: 2, refunded: 0, extra_charged: 1 })).toBe('本次净扣 2 积分（补扣 1）')
  })

  it('净扣为 0 时说没扣积分', () => {
    expect(describeSettledSpend({ charged: 0 })).toBe('本次没有扣积分')
  })

  it('拿不到 charged 时返回 null，由调用方退回预扣口径', () => {
    expect(describeSettledSpend(null)).toBeNull()
    expect(describeSettledSpend(undefined)).toBeNull()
    expect(describeSettledSpend({ mode: 'fixed' })).toBeNull()
  })
})

describe('shotBillingLine', () => {
  it('有结算时用结算净扣覆盖预扣口径', () => {
    const spend = describeShotSpend({ credits: 20, freeCredits: 0 }, { credits_left: 17, free_credits_left: 0 }, null)
    const line = shotBillingLine(spend, { charged: 2, refunded: 1 })
    expect(line.amountText).toBe('本次净扣 2 积分（已退回 1）')
    expect(line.text).toBe('本次净扣 2 积分（已退回 1）')
    expect(line.warning).toBeUndefined()
  })

  it('服务端没话说时：金额口径 + 半句实际扣多少，前提只说一遍', () => {
    const estimate = estimateImageShot(FREE_MODEL, { credits: 10, freeCredits: 0, windowOpen: true })
    const spend = describeShotSpend({ credits: 10, freeCredits: 0 }, { credits_left: 8, free_credits_left: 0 }, estimate)
    const line = shotBillingLine(spend, null)
    expect(line.amountText).toBe('免费额度已用完，本次按 2 付费积分半价兜底')
    expect(line.text).toBe('免费额度已用完，本次按 2 付费积分半价兜底；实际扣 2 付费积分')
    // 整句里"免费额度已用完"只能出现一次（不能同一件事说两遍）
    expect(line.text.split('免费额度已用完')).toHaveLength(2)
    // 节点告警没有金额句陪着，所以那边仍拿完整的 warning
    expect(line.warning).toBe('免费额度已用完：这一张走了半价兜底，扣 2 付费积分')
  })

  it('服务端 warning 里已经写了这个数（2）→ 一字不补，前提仍只出现一次', () => {
    const estimate = estimateImageShot(FREE_MODEL, { credits: 10, freeCredits: 0, windowOpen: true })
    const spend = describeShotSpend({ credits: 10, freeCredits: 0 }, { credits_left: 8, free_credits_left: 0 }, estimate)
    expect(spend.paidSpent).toBe(2)
    const line = shotBillingLine(spend, {
      charged: 2,
      warning: '免费额度已用完，本次按 2 付费积分半价兜底',
    })
    expect(line.text).toBe('免费额度已用完，本次按 2 付费积分半价兜底')
    expect(line.text.split('免费额度已用完')).toHaveLength(2)
  })

  it('服务端 warning 里只有别的数（余额 18）→ 照样补半句，因为那不是我们要说的数', () => {
    const estimate = estimateImageShot(FREE_MODEL, { credits: 20, freeCredits: 0, windowOpen: true })
    const spend = describeShotSpend({ credits: 20, freeCredits: 0 }, { credits_left: 18, free_credits_left: 0 }, estimate)
    expect(spend.paidSpent).toBe(2)
    const line = shotBillingLine(spend, {
      charged: 2,
      warning: '免费额度已用完，本次走半价兜底，当前余额 18',
    })
    expect(line.text).toBe('免费额度已用完，本次走半价兜底，当前余额 18；实际扣 2 付费积分')
  })

  it('数字边界：扣 1 分遇到"余额 18"不算已经说过 → 该补还是要补', () => {
    const estimate = estimateImageShot(FREE_MODEL, { credits: 12, freeCredits: 0, windowOpen: true })
    const spend = describeShotSpend({ credits: 12, freeCredits: 0 }, { credits_left: 11, free_credits_left: 0 }, estimate)
    expect(spend.paidSpent).toBe(1)
    const line = shotBillingLine(spend, {
      charged: 1,
      warning: '免费额度已用完，本次走半价兜底，当前余额 18',
    })
    expect(line.text).toBe('免费额度已用完，本次走半价兜底，当前余额 18；实际扣 1 付费积分')
  })

  it('服务端 warning 没说金额 → 只补半句"实际扣多少"，不重复前提', () => {
    const estimate = estimateImageShot(FREE_MODEL, { credits: 10, freeCredits: 0, windowOpen: true })
    const spend = describeShotSpend({ credits: 10, freeCredits: 0 }, { credits_left: 8, free_credits_left: 0 }, estimate)
    const line = shotBillingLine(spend, { charged: 2, warning: '免费额度已用完，本次走半价兜底' })
    expect(line.text).toBe('免费额度已用完，本次走半价兜底；实际扣 2 付费积分')
    expect(line.text.split('免费额度已用完')).toHaveLength(2)
  })

  it('与预估不符：金额口径 + 半句差异，不把同一个数字说两遍', () => {
    const estimate = estimateImageShot(PAID_MODEL, { credits: 20, freeCredits: 0 })
    const spend = describeShotSpend({ credits: 20, freeCredits: 0 }, { credits_left: 14, free_credits_left: 0 }, estimate)
    const line = shotBillingLine(spend, null)
    expect(line.text).toBe('本次预扣 6 付费积分；与界面预估的 3 不一致')
    expect(line.warning).toBe('实际扣 6 付费积分，与界面预估的 3 不一致')
  })

  it('服务端 warning 是空白字符串 → 当作没说话，客户端照旧说全', () => {
    const estimate = estimateImageShot(FREE_MODEL, { credits: 10, freeCredits: 0, windowOpen: true })
    const spend = describeShotSpend({ credits: 10, freeCredits: 0 }, { credits_left: 8, free_credits_left: 0 }, estimate)
    const line = shotBillingLine(spend, { charged: 2, warning: '   ' })
    expect(line.text).toBe('本次净扣 2 积分；实际扣 2 付费积分')
  })

  it('没有提醒时一字不多说', () => {
    const spend = describeShotSpend({ credits: 20, freeCredits: 0 }, { credits_left: 19, free_credits_left: 0 })
    const line = shotBillingLine(spend, { charged: 1, warning: null })
    expect(line.text).toBe('本次净扣 1 积分')
    expect(line.warning).toBeUndefined()
  })
})
