import type { ModelDto } from '@/api/client'

import { freeFallbackCost, priceNote, receiptBalances, walletGate } from '../balances'

/**
 * 一次图片生成（拍摄参数 / 局部重绘）的「单价 → 预估 → 实际扣费」口径。
 *
 * 为什么要有这个文件：这两个弹窗在修复之前**一个字都没提积分**，用户点下去之前
 * 不知道自己会花多少，点完也不知道花了多少。项目里已经有现成的计价口径
 * （`priceNote` / `walletGate` / `receiptBalances`），这里只把它们拼成「一次提交」
 * 的四行字，不新造第二套算法，也不推算服务端没有暴露的数字。
 *
 * **张数**：这两个弹窗一次提交只发**一个** `generate` 请求 = **一张图**。
 * 依据是两处唯一的 `generate(` 调用：`imagePresetsRun.ts` 的 `runImagePreset`
 * 与 `imageInpaintRun.ts` 的 `runInpaintInner`；全景 tab 的界面文案也写着
 * 「一次生成一张，多视角请逐个出图」。所以 `shots` 恒为 1，合计 = 单价 × 1，
 * 是准数而不是"约数"——图片模型的 `credit_rate` 是按次固定价（`priceNote` 的
 * `fixed` 口径），没有按 token 的按量部分。
 */

/** 一次提交生成的张数（见文件头注释：两个弹窗都是一次一张） */
export const IMAGE_SHOT_COUNT = 1

/** 钱包三要素：付费余额 / 免费余额 / 免费通道窗口是否已开（`null` = 服务端没说） */
export interface ShotWallet {
  credits: number
  freeCredits: number
  windowOpen?: boolean | null
}

/** 这一次提交会走哪条通道 */
export type ShotChannel = 'free' | 'fallback' | 'paid' | 'blocked'

/** 通道的中文名（直接展示给用户，不吞掉"兜底"这个关键信息） */
const CHANNEL_LABEL: Record<ShotChannel, string> = {
  free: '免费额度',
  fallback: '半价兜底',
  paid: '付费积分',
  blocked: '当前不可提交',
}

function walletCn(wallet: 'free' | 'paid'): string {
  return wallet === 'free' ? '免费积分' : '付费积分'
}

export interface ShotEstimate {
  /** 这一次会走哪条通道 */
  channel: ShotChannel
  /** 通道中文名 */
  channelLabel: string
  /** 扣哪个钱包 */
  wallet: 'free' | 'paid'
  /** 一张图的积分（按通道口径） */
  unitCredits: number
  /** 本次张数 */
  shots: number
  /** 合计积分（= 单价 × 张数） */
  totalCredits: number
  /** 单价行，如「12 付费积分/次」 */
  unitLabel: string
  /** 合计行，如「本次 1 张 · 合计 12 付费积分」 */
  totalLabel: string
  /** 计价口径说明（沿用 `balances.priceNote` 的 detail） */
  detail: string
  /** 非阻塞提醒（半价兜底等）：要显示，但不拦提交 */
  notice?: string
  /** 阻塞原因：显示 + 禁用提交（与 `walletGate` 的判定完全一致） */
  blockedMessage?: string
}

/**
 * 按选中模型算「这一步大概花多少」。
 *
 * 判定完全交给 `walletGate`（**包括免费通道窗口 `windowOpen`**）：不传窗口时，
 * 07:00 之前免费额度还没发放也会被算成"半价兜底放行"，结果是照发请求、
 * 服务端 `charge_free` 抛 `FreeQuotaUnavailable('before_grant')` → 402，
 * 白提交一次。所以这里必须把 `windowOpen` 一起交进去。
 *
 * 返回值 `null` 只表示"没有模型可选"，调用方据此显示"没有可用的图片模型"。
 */
export function estimateImageShot(
  model: ModelDto | null | undefined,
  wallet: ShotWallet,
  shots: number = IMAGE_SHOT_COUNT,
): ShotEstimate | null {
  if (!model) return null
  const count = Math.max(1, Math.trunc(shots) || 1)
  const priced = priceNote(model)
  const booked = walletGate(model, {
    credits: wallet.credits,
    freeCredits: wallet.freeCredits,
    windowOpen: wallet.windowOpen,
  })
  const blockedMessage = booked.blocked ? booked.message : undefined
  const freeRate = Math.max(1, Math.trunc(model.free_credit_rate ?? 1))
  const fallback = freeFallbackCost(freeRate)

  if (model.is_free && wallet.freeCredits >= freeRate) {
    const total = freeRate * count
    return {
      channel: 'free',
      channelLabel: CHANNEL_LABEL.free,
      wallet: 'free',
      unitCredits: freeRate,
      shots: count,
      totalCredits: total,
      unitLabel: `${freeRate} 免费积分/次`,
      totalLabel: `本次 ${count} 张 · 合计 ${total} 免费积分（不扣付费积分）`,
      detail: priced.detail,
    }
  }

  if (model.is_free && wallet.windowOpen === false) {
    // 免费额度还没发放：服务端此时不会走兜底，提交必被 402 拒，所以这里直接拦
    const total = freeRate * count
    return {
      channel: 'blocked',
      channelLabel: CHANNEL_LABEL.blocked,
      wallet: 'free',
      unitCredits: freeRate,
      shots: count,
      totalCredits: total,
      unitLabel: `${freeRate} 免费积分/次`,
      totalLabel: `本次 ${count} 张 · 需要 ${total} 免费积分（当前免费 ${wallet.freeCredits}）`,
      detail: priced.detail,
      blockedMessage,
    }
  }

  if (model.is_free) {
    // 免费额度用完、窗口已开：服务端按半价从付费余额兜底（至少 1 分）
    const total = fallback * count
    return {
      channel: booked.blocked ? 'blocked' : 'fallback',
      channelLabel: booked.blocked ? CHANNEL_LABEL.blocked : CHANNEL_LABEL.fallback,
      wallet: 'paid',
      unitCredits: fallback,
      shots: count,
      totalCredits: total,
      unitLabel: `${fallback} 付费积分/次`,
      totalLabel: `本次 ${count} 张 · 合计 ${total} 付费积分（免费额度用完后的半价兜底）`,
      detail: priced.detail,
      notice: booked.notice,
      blockedMessage,
    }
  }

  const unit = Math.max(0, Math.trunc(model.credit_rate ?? 0))
  const total = unit * count
  return {
    channel: booked.blocked ? 'blocked' : 'paid',
    channelLabel: booked.blocked ? CHANNEL_LABEL.blocked : CHANNEL_LABEL.paid,
    wallet: 'paid',
    unitCredits: unit,
    shots: count,
    totalCredits: total,
    unitLabel: `${unit} 付费积分/次`,
    totalLabel: `本次 ${count} 张 · 合计 ${total} 付费积分`,
    detail: priced.detail,
    blockedMessage,
  }
}

/** 提交回执里能读到的余额与金额（`GenerateResult` 的结构子集，测试可只给一部分） */
export interface ShotReceipt {
  credit_cost?: number
  credits_left?: number
  free_credits_left?: number
}

export interface ShotSpend {
  /** 按余额变动推断出的扣费通道 */
  channel: 'free' | 'paid' | 'mixed' | 'none'
  freeSpent: number
  paidSpent: number
  /** 本次扣掉的积分（两个钱包之和） */
  totalCredits: number
  /** 一行金额说明 */
  text: string
  /**
   * 完整句，自己就能读懂（如「免费额度已用完：这一张走了半价兜底，扣 2 付费积分」）。
   *
   * 读者只有一个：**节点告警**（`imagePresetsRun` / `imageInpaintRun` 里写进
   * `updateNodeData({ billingWarning })` 和任务通知）—— 那里没有 `text` 陪着，必须是完整句。
   * 弹窗金额行读的是 `warningSuffix`，**不许有第三个调用方**。
   */
  warning?: string
  /**
   * `warning` 贴在金额后面给人看时的半句。
   *
   * 它**不重复** `text` 里已经说过的前提：半价兜底那句的"免费额度已用完"只该出现一次，
   * 所以这里只补"实际扣了多少"。
   *
   * 读者只有一个：**弹窗金额行**（`shotBillingLine` 拼进 `ShotBillingLine.text`，
   * 显示在 `ImageShotPrice` 旁边的那行 `…-spend`）。节点告警读的是 `warning`，
   * **不许有第三个调用方**。
   */
  warningSuffix?: string
}

/**
 * 「实际花了多少」。
 *
 * 金额只用**回执里的余额变动**算（`before - after`），不用 `credit_cost` 猜净扣——
 * 项目里已有这条规矩（`task/historyPresentation.ts` 的 `chargesSummary`：
 * 「没有账本行就说暂无账本记录，不能用 Task.credit_cost 猜一个净扣数字」）。
 * 回执没带余额字段时才退回 `credit_cost`，并明确说"实际以任务结算为准"。
 */
export function describeShotSpend(
  before: { credits: number; freeCredits: number },
  receipt: ShotReceipt,
  estimate?: ShotEstimate | null,
): ShotSpend {
  const hasBalances = typeof receipt.credits_left === 'number' || typeof receipt.free_credits_left === 'number'
  if (!hasBalances) {
    const cost = typeof receipt.credit_cost === 'number' ? Math.max(0, Math.trunc(receipt.credit_cost)) : 0
    const wallet = estimate?.wallet ?? 'paid'
    return {
      channel: cost > 0 ? wallet : 'none',
      freeSpent: wallet === 'free' ? cost : 0,
      paidSpent: wallet === 'paid' ? cost : 0,
      totalCredits: cost,
      text: cost > 0
        ? `服务端预扣 ${cost} ${walletCn(wallet)}（回执没带余额变动，实际以任务结算为准）`
        : '回执没有带扣费金额，实际以任务结算为准',
    }
  }

  const after = receiptBalances(receipt, before)
  const freeSpent = Math.max(0, Math.trunc(before.freeCredits - after.freeCredits))
  const paidSpent = Math.max(0, Math.trunc(before.credits - after.credits))
  const channel = freeSpent > 0 && paidSpent > 0
    ? 'mixed'
    : freeSpent > 0
      ? 'free'
      : paidSpent > 0
        ? 'paid'
        : 'none'

  let text = '本次没有扣积分'
  if (channel === 'mixed') text = `本次预扣 ${freeSpent} 免费积分 + ${paidSpent} 付费积分`
  else if (channel === 'free') text = `本次预扣 ${freeSpent} 免费积分`
  else if (channel === 'paid') {
    text = estimate?.channel === 'fallback'
      ? `免费额度已用完，本次按 ${paidSpent} 付费积分半价兜底`
      : `本次预扣 ${paidSpent} 付费积分`
  }

  let warning: string | undefined
  let warningSuffix: string | undefined
  if (estimate?.channel === 'fallback' && paidSpent > 0) {
    // 完整句给节点用（节点那里只有这一句），半句给弹窗的一行字用（前面已经有前提了）
    warning = `免费额度已用完：这一张走了半价兜底，扣 ${paidSpent} 付费积分`
    warningSuffix = `实际扣 ${paidSpent} 付费积分`
  } else if (estimate?.channel === 'paid' && paidSpent > 0 && paidSpent !== estimate.totalCredits) {
    // 完整句要能独立说清（节点告警只显示这一句）；半句不再重复金额，因为金额口径那半句已经说了
    warning = `实际扣 ${paidSpent} 付费积分，与界面预估的 ${estimate.totalCredits} 不一致`
    warningSuffix = `与界面预估的 ${estimate.totalCredits} 不一致`
  }

  return { channel, freeSpent, paidSpent, totalCredits: freeSpent + paidSpent, text, warning, warningSuffix }
}

/** 任务结算回执里与本文件相关的字段（`TaskBillingDto` 的结构子集） */
export interface ShotSettlement {
  mode?: string
  charged?: number
  refunded?: number
  extra_charged?: number
  /** 服务端自己给的提醒；半价兜底那条路（`free_fallback_snapshot`）不产这个字段 */
  warning?: string | null
}

/**
 * 结算后的净扣。
 *
 * `charged` 是服务端「实际净扣（与账本一致）」，比提交时的预扣更权威：
 * 任务结束后的补扣/退回都会体现在这里。拿不到就返回 `null`，由调用方退回预扣口径。
 */
export function describeSettledSpend(settlement: ShotSettlement | null | undefined): string | null {
  if (!settlement || typeof settlement.charged !== 'number') return null
  const charged = Math.trunc(settlement.charged)
  if (charged <= 0) return '本次没有扣积分'
  const refunded = Math.trunc(settlement.refunded ?? 0)
  const extra = Math.trunc(settlement.extra_charged ?? 0)
  if (refunded > 0) return `本次净扣 ${charged} 积分（已退回 ${refunded}）`
  if (extra > 0) return `本次净扣 ${charged} 积分（补扣 ${extra}）`
  return `本次净扣 ${charged} 积分`
}

export interface ShotBillingLine {
  /** 金额行：优先服务端结算净扣，没有就用回执余额变动 */
  amountText: string
  /** 需要提醒的差异（半价兜底 / 与预估不符） */
  warning?: string
  /** 给用户看的一行字 */
  text: string
}

/**
 * 服务端那句提醒里是不是**已经出现过这个数**。
 *
 * 判据不猜"这句话是不是在说钱"（那种判据没契约背书，`本次余额 18` 会被误判成
 * 说了金额），只问一个确定的事：我们要补的那个数，它是不是已经写过了。
 * 数字两边要卡边界，否则 `paidSpent = 1` 会命中 `18`。
 */
function alreadyStates(text: string, amount: number): boolean {
  if (!Number.isFinite(amount) || amount <= 0) return false
  return new RegExp(`(^|\\D)${Math.trunc(amount)}(?!\\d)`).test(text)
}

/** 只认非空白的字符串（`TaskBillingDto.warning` 是 `string | null`） */
function nonEmptyWarning(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

/**
 * 把「实际扣多少」+「有没有要提醒的」拼成一行，供任务通知与弹窗共用。
 *
 * 去重的规矩（同一句话不说两遍）：
 * 1. 服务端 `billing.warning` 已经有话说 → 以它为准；它里面**已经出现过我们要补的那个数**
 *    （`spend.paidSpent`）就**一字不补**，没出现过才在后面补半句「实际扣多少」，
 *    绝不重复"免费额度已用完"这个前提；
 * 2. 服务端没话说（半价兜底那条路它不产 `warning`）→ 金额口径 + 半句
 *    「实际扣多少」，前提只在金额口径那半句里出现一次。
 */
export function shotBillingLine(spend: ShotSpend, settlement?: ShotSettlement | null): ShotBillingLine {
  const amountText = describeSettledSpend(settlement) ?? spend.text
  const serverWarning = nonEmptyWarning(settlement?.warning)
  const suffix = spend.warningSuffix ?? spend.warning
  let text = amountText
  if (suffix) {
    if (!serverWarning) text = `${amountText}；${suffix}`
    else if (alreadyStates(serverWarning, spend.paidSpent)) text = serverWarning
    else text = `${serverWarning}；${suffix}`
  }
  return { amountText, warning: spend.warning, text }
}
