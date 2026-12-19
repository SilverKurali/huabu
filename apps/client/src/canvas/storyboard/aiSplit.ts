import type { StoryboardShot } from './planner'
import { MAX_SHOTS, MAX_SHOT_MOTION, MAX_SHOT_PROMPT, MAX_SHOT_TITLE, textLength } from './planner'

/**
 * AI 自动拆镜响应的**运行时**校验。
 *
 * 为什么不能只用 TS 类型断言：服务端合同再严，客户端拿到的仍是 `unknown`。
 * 一次 `as StoryboardShot[]` 就会把"少一个字段""多一条""标题 41 字"直接塞进
 * 镜头卡，用户看到的是半批脏数据，而且窗口里已经没有"哪条是模型给的"的信息了。
 *
 * 所以这里的规则只有两种结果：整批接受（生成全新镜头 id）或整批拒绝。
 * 回执字段（钱包/余额）同样严格：宁可当作无效响应，也不把余额写进错误的钱包。
 */

export interface AiSplitReceipt {
  /** 本次走的钱包；响应没给就 null（调用方不得臆测） */
  wallet: 'paid' | 'free' | null
  paidCreditsLeft: number | null
  freeCreditsLeft: number | null
  creditCost: number | null
}

export type AiSplitParseResult =
  | { ok: true; shots: StoryboardShot[]; receipt: AiSplitReceipt }
  | { ok: false; message: string }

/** 对用户的可读文案：不透露任何内部细节，明确"什么都没改" */
export const AI_SPLIT_INVALID_MESSAGE = (
  `AI 返回的镜头数据不符合要求（需 ${MAX_SHOTS} 条以内，标题 ${MAX_SHOT_TITLE} 字、`
  + `画面 ${MAX_SHOT_PROMPT} 字、运动 ${MAX_SHOT_MOTION} 字），未做任何改动`
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 未配对代理项（例如 "\ud800"）能通过 JSON.parse，但会让后续 UTF-8 序列化抛错。
 * 这类字符串不能进镜头卡，直接判为无效字段。
 */
function wellFormed(value: string): boolean {
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
}

/** trim 后按上限校验；超长不截断，直接判无效 */
function readText(value: unknown, limit: number, required: boolean): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (required && text === '') return null
  // 按 Unicode 码点计，与服务端 Python len 同口径（emoji 算 1 个字）
  if (textLength(text) > limit) return null
  if (!wellFormed(text)) return null
  return text
}

const MISSING = Symbol('missing')

function readCount(value: unknown): number | null | typeof MISSING {
  if (value === undefined) return MISSING
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    return null
  }
  return value
}

function newShotId(): string {
  return `shot-${crypto.randomUUID()}`
}

function parseShots(raw: unknown): StoryboardShot[] | null {
  if (!Array.isArray(raw)) return null
  if (raw.length < 1 || raw.length > MAX_SHOTS) return null
  const shots: StoryboardShot[] = []
  for (const item of raw) {
    if (!isRecord(item)) return null
    const title = readText(item.title, MAX_SHOT_TITLE, true)
    const prompt = readText(item.prompt, MAX_SHOT_PROMPT, true)
    const motion = readText(item.motion, MAX_SHOT_MOTION, false)
    if (title === null || prompt === null || motion === null) return null
    // 只保留规范字段：模型给的 id / model_id / op 之类一律丢弃，绝不执行
    shots.push({ id: newShotId(), title, prompt, motion })
  }
  return shots
}

function parseReceipt(raw: Record<string, unknown>): AiSplitReceipt | null {
  const wallet = raw.wallet
  if (wallet !== undefined && wallet !== 'paid' && wallet !== 'free') return null
  const paid = readCount(raw.paid_credits_left)
  const free = readCount(raw.free_credits_left)
  const cost = readCount(raw.credit_cost)
  if (paid === null || free === null || cost === null) return null
  return {
    wallet: wallet === undefined ? null : wallet,
    paidCreditsLeft: paid === MISSING ? null : paid,
    freeCreditsLeft: free === MISSING ? null : free,
    creditCost: cost === MISSING ? null : cost,
  }
}

export function parseAiSplitResponse(raw: unknown): AiSplitParseResult {
  if (!isRecord(raw)) return { ok: false, message: AI_SPLIT_INVALID_MESSAGE }
  const shots = parseShots(raw.shots)
  if (shots === null) return { ok: false, message: AI_SPLIT_INVALID_MESSAGE }
  const receipt = parseReceipt(raw)
  if (receipt === null) return { ok: false, message: AI_SPLIT_INVALID_MESSAGE }
  return { ok: true, shots, receipt }
}
