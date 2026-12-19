import type {
  TaskHistoryCharges,
  TaskHistoryItem,
  TaskHistoryResult,
  TaskHistoryTarget,
} from '@/api/client'

import { describeError } from './upstreamErrors'

/**
 * 任务中心的**纯展示**逻辑：状态文案、阶段说明、账本分行、错误摘要、目标动作。
 *
 * 这里不请求、不缓存、不判断权限——只把服务端给的白名单字段翻译成中文。
 * 之所以单独抽一层：这些判断（终态优先 status、free 旧日期桶、无流水不显示假 0、
 * 失败不等于已退款）最容易被后续改文案时悄悄改坏，放在纯函数里能钉住。
 */

const STATUS_LABELS: Record<string, string> = {
  pending: '排队中',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
}

/** running 的阶段说明；终态与 pending 一律以 status 文案为准 */
const PHASE_LABELS: Record<string, string> = {
  queued: '准备中',
  claimed: '提交中',
  submitting: '提交中',
  submitted: '等待结果',
  finalizing: '收尾中',
}

/** 失败但服务端没给文案时的兜底（不含任何退款承诺） */
export const GENERIC_FAILURE_MESSAGE = '生成失败，请联系管理员并提供任务编号'

export function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? '未知状态'
}

/**
 * 一行状态文案。
 *
 * 终态必须压过 phase：worker 失败后 phase 常停在旧的 queued/submitted，
 * 若按 phase 显示，一个已经失败的任务会写成"排队中"。
 */
export function stageLabel(status: string, phase: string): string {
  const label = statusLabel(status)
  if (status !== 'running') return label
  const detail = PHASE_LABELS[phase]
  return detail ? `${label} · ${detail}` : label
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** ISO 时间 → 本地「YYYY-MM-DD HH:mm」；空值/非法值返回空串（不出现 Invalid Date） */
export function formatTaskTime(iso: string | null | undefined): string {
  if (!iso) return ''
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} `
    + `${pad(at.getHours())}:${pad(at.getMinutes())}`
}

export function walletLabel(wallet: string): string {
  if (wallet === 'paid') return '付费积分'
  if (wallet === 'free') return '免费额度'
  return wallet
}

/**
 * 免费额度退回的日期桶说明。
 *
 * 这句话必须说清"退回 ≠ 今天可用额度增加"：旧桶在次日 00:00 就失效了，
 * 用户看到"退回 4"很容易以为今天的免费额度涨了。
 */
export function freeBucketNote(bucket: string): string {
  return `免费额度按 ${bucket} 日期桶结算，退款只回到该日期额度，不代表今天可用额度增加`
}

export interface ChargeLine {
  wallet: string
  bucket: string | null
  label: string
  debited: number
  refunded: number
  net: number
  /** 「付费积分：累计扣除 10 · 累计退回 0 · 当前净扣 10」 */
  text: string
  /** 仅 free 行：日期桶说明 */
  note: string | null
}

/** 逐 wallet/bucket 分行；付费与免费的数字永远不合并 */
export function chargeLines(charges: TaskHistoryCharges): ChargeLine[] {
  return charges.entries.map((entry) => {
    const label = walletLabel(entry.wallet)
    const bucketSuffix = entry.bucket ? `（${entry.bucket} 日期桶）` : ''
    return {
      wallet: entry.wallet,
      bucket: entry.bucket,
      label,
      debited: entry.debited,
      refunded: entry.refunded,
      net: entry.net,
      text: `${label}：累计扣除 ${entry.debited} · 累计退回 ${entry.refunded}`
        + ` · 当前净扣 ${entry.net}${bucketSuffix}`,
      note: entry.wallet === 'free' && entry.bucket ? freeBucketNote(entry.bucket) : null,
    }
  })
}

export interface ChargesSummary {
  hasRecords: boolean
  /** true = 没有账本行，净额未知；界面必须显示"暂无账本记录"而不是 0 */
  unknown: boolean
  lines: ChargeLine[]
  headline: string
  hint: string | null
}

/**
 * 账本摘要。
 *
 * 没有账本行时说"暂无账本记录"，**不能**用 Task.credit_cost 猜一个净扣数字；
 * 失败任务也不因为 status=failed 就宣称已退款——退没退只看有没有正的流水。
 */
export function chargesSummary(charges: TaskHistoryCharges): ChargesSummary {
  const lines = chargeLines(charges)
  if (!charges.has_records || lines.length === 0) {
    return {
      hasRecords: false,
      unknown: true,
      lines: [],
      headline: '暂无账本记录',
      hint: '没有可回读的账本流水，实际扣费以账户余额变动为准',
    }
  }
  return {
    hasRecords: true,
    unknown: false,
    lines,
    headline: lines.map((line) => line.text).join('；'),
    hint: null,
  }
}

/** 未结束的任务：结算可能还会变（补扣/退款都发生在结束之后） */
export function settlementHint(status: string): string | null {
  if (status === 'pending' || status === 'running') return '任务尚未结束，结算可能继续更新'
  return null
}

export interface ErrorSummary {
  code: string | null
  /** 人话原因：能译就译成中文，认不出才保留原文，都没有才是通用提示 */
  message: string
  /** 服务端原始 `error_message`（可能为空串）：与 message 相同时不重复展示 */
  raw: string
}

/**
 * 只有失败任务展示原因；进行中/成功的旧错误字段一律不展示。
 *
 * 译法不在这个文件里：`describeError` 走 `canvas/upstreamErrors` 那张唯一的表，
 * 所以同一个错误码在任务中心、节点卡片、通知与运行条上是**同一句中文**。
 */
export function errorSummary(item: TaskHistoryItem): ErrorSummary | null {
  if (item.status !== 'failed') return null
  const raw = item.error_message?.trim() ?? ''
  const code = item.error_code?.trim() ?? ''
  const message = raw || code
    ? describeError({ errorCode: code || undefined, errorMessage: raw || undefined })
    : GENERIC_FAILURE_MESSAGE
  return { code: item.error_code, message, raw }
}

/** 只有"本人 + 文件仍在"的素材才给下载入口 */
export function canDownloadResult(result: TaskHistoryResult | null): boolean {
  return Boolean(result?.available)
}

export interface TargetAction {
  /** true = 可以直接选中目标节点 */
  canLocate: boolean
  label: string
  /** 不可定位时的解释（画布没了 / 节点没了） */
  hint: string | null
}

/**
 * 目标动作：画布没了就没有入口；画布在但节点没了，只能打开画布。
 *
 * 不重建节点、不重新运行——定位只是"带我去看一眼"。
 */
export function targetAction(target: TaskHistoryTarget): TargetAction {
  if (!target.canvas_available) {
    return {
      canLocate: false,
      label: '打开画布',
      hint: '目标已删除或不可访问，任务记录与结果仍可在这里查看',
    }
  }
  if (!target.node_available) {
    return {
      canLocate: false,
      label: '打开画布',
      hint: '画布还在，但目标节点已不存在；只能打开所在画布',
    }
  }
  return { canLocate: true, label: '定位节点', hint: null }
}
