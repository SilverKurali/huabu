import type { FreeWalletDto, ModelDto } from '@/api/client'

/**
 * 双钱包（付费 + 每日免费）的统一口径。
 *
 * 这两个钱包互相独立：付费欠款不影响免费额度，免费额度用完也不能用付费积分顶替。
 * 所以「能不能提交」永远按**选中模型走的通道**判定，而不是看账户总余额。
 * 文案集中在这里，避免面板、批量运行、工具栏各写一份不一致的提示。
 */

/** 免费额度每天在这个时刻发放（与服务端 wallet.GRANT_HOUR 一致） */
export const FREE_GRANT_HOUR = '07:00'

/** 免费通道未到开放时间（07:00 前免费桶不发，兜底也不可用） */
export const FREE_WINDOW_CLOSED_HINT = '免费通道每天 07:00 发放，当前未到开放时间'
/** 免费额度用完且付费余额也不够兜底 */
export const FREE_FALLBACK_SHORT_HINT = '免费额度已用完，付费积分也不够兜底'

/** 付费通道欠款 */
export function paidDebtHint(credits: number): string {
  return `付费欠 ${-credits} 积分，充值后可继续`
}

/** 服务端给的发放时刻（grant_at 是带时区的 ISO）；拿不到就退回固定 07:00 */
export function freeGrantTime(wallet: FreeWalletDto | null | undefined): string {
  const match = /T(\d{2}):(\d{2})/.exec(wallet?.grant_at ?? '')
  return match ? `${match[1]}:${match[2]}` : FREE_GRANT_HOUR
}

/** 顶栏付费部分：欠款时变红并提示去充值 */
export function paidLabel(credits: number): string {
  return credits < 0 ? `付费积分欠 ${-credits} · 去充值` : `付费积分 ${credits}`
}

/** 顶栏免费部分：窗口没开（07:00 之前）一律显示 0，并说明什么时候发放 */
export function freeLabel(freeCredits: number, wallet: FreeWalletDto | null | undefined): string {
  if (wallet && !wallet.window_open) return `免费积分 0（${freeGrantTime(wallet)} 发放）`
  return `免费积分 ${freeCredits}`
}

export interface WalletGate {
  /** 该通道当前不可提交 */
  blocked: boolean
  /** 阻塞原因（中文，直接展示给用户）；不阻塞时为空串 */
  message: string
}

export type GatedModel = { is_free?: boolean; free_credit_rate?: number } | null | undefined

/** 模型目录使用实际通道单价；免费模型的付费价格0不是免费额度的扣分数。 */
export function modelCreditLabel(model: {
  kind?: string
  credit_rate: number
  is_free?: boolean
  free_credit_rate?: number
}): string {
  if (model.is_free) return `${model.free_credit_rate ?? 1}免费积分`
  return `${model.kind === 'text' ? '预扣 ' : ''}${model.credit_rate}付费积分`
}

/**
 * 免费额度耗尽后的付费兜底单价：原免费单价的 0.5 倍、向上取整、至少 1 分。
 * 与服务端 `app/wallet.py::free_fallback_cost` 同一个算式，两边必须一起改。
 */
export function freeFallbackCost(freeRate: number): number {
  const rate = Math.max(1, Math.trunc(freeRate || 1))
  return Math.max(1, Math.ceil(rate / 2))
}

/**
 * 按**选中模型的通道**判定能否提交，与服务端 `generate.py` 的扣费顺序对齐：
 * - 免费模型、免费余额够 → 走免费；
 * - 免费模型、免费额度用完（窗口已开）→ **付费兜底放行**（半价、至少 1 分），
 *   `notice` 带给用户"这次会按 N 付费积分结算"的提示；付费余额连兜底都不够才拦。
 *   （旧实现在这里直接锁死并声称"付费积分不能顶替"，与服务端的兜底规则相反——
 *   连规则设计者本人都被 UI 骗了。）
 * - 免费模型、窗口未开（07:00 前）→ 拦：免费桶不发，服务端此时也不走兜底；
 * - 付费模型：只要不欠款（credits >= 0）就放行，余额够不够由服务端预扣时判。
 */
export function walletGate(
  model: GatedModel,
  balances: { credits: number; freeCredits: number; windowOpen?: boolean | null },
): WalletGate & { notice?: string } {
  if (model?.is_free) {
    const rate = model.free_credit_rate ?? 1
    if (balances.freeCredits >= rate) return { blocked: false, message: '' }
    if (balances.windowOpen === false) {
      return {
        blocked: true,
        message: `${FREE_WINDOW_CLOSED_HINT}：本次需要 ${rate}，剩余 0`,
      }
    }
    const fallback = freeFallbackCost(rate)
    if (balances.credits < 0) return { blocked: true, message: paidDebtHint(balances.credits) }
    if (balances.credits < fallback) {
      return {
        blocked: true,
        message: `${FREE_FALLBACK_SHORT_HINT}：兜底需要 ${fallback} 积分（原免费 ${rate} 的 0.5 倍），当前付费 ${balances.credits}`,
      }
    }
    return {
      blocked: false,
      message: '',
      notice: `免费额度已用完：本次将按 ${fallback} 付费积分半价兜底（原免费 ${rate}）`,
    }
  }
  if (balances.credits < 0) return { blocked: true, message: paidDebtHint(balances.credits) }
  return { blocked: false, message: '' }
}

/**
 * 提交回执里的余额：服务端两个字段都是**钱包当前真实值**
 * （`credits_left` 永远是付费余额，`free_credits_left` 永远是免费余额），
 * 不管本次走的是哪个通道。字段缺失时保留本地值，别把余额抹成 0。
 */
export function receiptBalances(
  res: { credits_left?: number; free_credits_left?: number },
  current: { credits: number; freeCredits: number },
): { credits: number; freeCredits: number } {
  return {
    credits: typeof res.credits_left === 'number' ? res.credits_left : current.credits,
    freeCredits: typeof res.free_credits_left === 'number' ? res.free_credits_left : current.freeCredits,
  }
}

/**
 * 引导模板的**逐节点**价格说明。
 *
 * 只给用户积分（`credit_rate` / `free_credit_rate`），不透出供应商成本与毛利；
 * 不产出跨节点合计。文本的计价单位必须来自服务端 `cost_unit`：
 * 缺了就不假定是固定价，只说"最终以服务端结算为准"。
 */
export interface GuidedPriceNote {
  tone: 'free' | 'metered' | 'fixed' | 'unknown'
  label: string
  detail: string
}

const FREE_DETAIL = '免费额度每天 07:00 发放 40、次日 00:00 失效；用完后按半价自动转付费积分兜底（至少 1 分）'
const METERED_DETAIL = '提交时预扣，完成后按实际用量结算：可能补扣（余额可为负）或退回'
const UNKNOWN_DETAIL = '预扣金额已知，最终以服务端结算为准'
const FIXED_DETAIL = '按次预扣；任务结束时的实际结算以服务端记录为准'

export function priceNote(
  model: Pick<ModelDto, 'kind' | 'credit_rate' | 'is_free' | 'free_credit_rate' | 'cost_unit'>,
): GuidedPriceNote {
  if (model.is_free) {
    return {
      tone: 'free',
      label: `${model.free_credit_rate ?? 1} 免费积分/次`,
      detail: FREE_DETAIL,
    }
  }

  const credits = Math.max(0, Math.trunc(model.credit_rate ?? 0))
  if (model.kind !== 'text') {
    return { tone: 'fixed', label: `${credits} 付费积分/次`, detail: FIXED_DETAIL }
  }

  const unit = (model.cost_unit ?? '').trim()
  if (unit === 'per_1m_token') {
    return { tone: 'metered', label: `预扣 ${credits} 付费积分`, detail: METERED_DETAIL }
  }
  if (!unit) {
    return { tone: 'unknown', label: `预扣 ${credits} 付费积分`, detail: UNKNOWN_DETAIL }
  }
  return { tone: 'fixed', label: `${credits} 付费积分/次`, detail: FIXED_DETAIL }
}
