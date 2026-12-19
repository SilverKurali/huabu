import type { ModelPatchBody, ModelRow } from './api'

/** 后台唯一允许"人看着数字改"的一页，所以计费语义必须一次说清，不能笼统写"生成一次扣 N"。 */
export interface BillingInfo {
  /** 列表/摘要用的一句话结论 */
  label: string
  /** 抽屉里的解释：钱怎么走、什么不算钱 */
  detail: string
  kind: 'free' | 'paid-token' | 'paid-fixed'
}

const UNIT_TEXT: Record<string, string> = {
  per_image: '/张',
  per_second: '/秒',
  per_1m_token: '/百万 token',
  per_1k_char: '/千字',
  per_call: '/次',
}

export function unitLabel(unit: string | undefined): string {
  return UNIT_TEXT[unit ?? 'per_call'] ?? unit ?? ''
}

/**
 * 三种计费语义必须分清楚（这是运营最容易理解错的地方）：
 *
 * - 免费通道：扣每日免费额度，不动付费余额；
 * - 按量：**只有文本模型 + cost_unit=per_1m_token** 才真的按 token 结算
 *   （后端 settlement.py 只有文本任务进 metered 分支；图片/视频写 token 单位也仍走固定价）；
 * - 固定价：每次扣 credit_rate，与秒数/字数/尺寸无关。
 *
 * `per_second` / `per_1k_char` 在当前后端只是**成本口径标签**，不参与计价，
 * 所以文案里绝不能出现"按秒计费"。
 */
export function describeBilling(m: ModelRow): BillingInfo {
  const free = m.free_credit_rate ?? 1
  if (m.is_free) {
    return {
      kind: 'free',
      label: `免费 ${free}`,
      detail: `每次扣 ${free} 免费积分（每天 40，07:00 发、00:00 清）。成本价 / 毛利只作对账。`,
    }
  }
  if (m.kind === 'text' && m.cost_unit === 'per_1m_token') {
    return {
      kind: 'paid-token',
      label: `预扣 ${m.credit_rate} · 按量结算`,
      detail:
        '预扣：本页填的积分只在提交时先押一笔，只有你改这个字段时它才会变' +
        '——改成本价 / 毛利不会动它。' +
        '实扣：完成后按（成本价 × 实际 token 用量 × 毛利 ÷ 积分汇率）结算，多退少补；' +
        '补扣时余额可能被扣成负数（欠款），充值后自动恢复。',
    }
  }
  return {
    kind: 'paid-fixed',
    label: `${m.credit_rate} / 次`,
    detail: `每次固定扣本页填的积分。成本价 / 毛利只作记录与对账，不影响用户扣费。`,
  }
}

/** 抽屉草稿：只放可编辑字段，避免把只读字段一起塞进 PUT */
export type ModelDraft = {
  cost_unit: string
  cost_input: number | null
  cost_output: number | null
  margin: number | null
  credit_rate: number | null
  is_free: boolean
  free_credit_rate: number | null
  enabled: boolean
  /** R90：生成参数草稿，三项都用「逗号分隔文本」编辑；空串 = 清空该维度 */
  paramsRatios: string
  paramsResolutions: string
  paramsDurations: string
}

/** 模型编辑的字段名（save 前的 diff 用）。不出现"售价"，价格就是"每次扣多少积分"。 */
export const FIELD_LABEL: Record<keyof ModelPatchBody, string> = {
  cost_unit: '供应商成本单位',
  cost_input: '供应商输入成本',
  cost_output: '供应商输出成本',
  margin: '毛利系数',
  credit_rate: '每次扣多少积分',
  is_free: '是否走免费通道',
  free_credit_rate: '每次扣多少免费积分',
  enabled: '是否上架',
  supported_params: '生成参数（比例 / 分辨率 / 时长）',
}

/**
 * 管理 Agent 提案里的字段名映射。Agent 用的是后端原始字段名（credit_rate / value ...），
 * 运营看不懂，所以展示层统一翻成中文；查不到的字段保留原名，不假装认识。
 */
export const AGENT_FIELD_LABEL: Record<string, string> = {
  ...FIELD_LABEL,
  value: '公告内容',
}

/**
 * Agent 提案里的字段名 → 人话。
 *
 * `credit_rate` 的语义取决于目标模型走哪条计费路径：按量文本模型里它是"预扣"，
 * 固定价模型里它就是"每次扣"。所以要么传目标模型，要么老实给中性词——
 * 查不到模型（已删除 / 目标不是模型）时不许猜成"每次扣"，那会把预扣讲错。
 */
export function agentFieldLabel(
  field: string,
  model?: { kind: string; cost_unit?: string } | null,
): string {
  if (field === 'credit_rate') {
    if (!model) return '预扣 / 固定积分'
    return model.kind === 'text' && model.cost_unit === 'per_1m_token'
      ? '预扣积分'
      : '每次扣多少积分'
  }
  return AGENT_FIELD_LABEL[field] ?? field
}

export interface FieldChange {
  field: keyof ModelPatchBody
  label: string
  before: number | string | boolean | null
  after: number | string | boolean | null
}

function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    // 0.36 存回时可能是 0.36000000000000004，不能当成改动
    return Math.abs(a - b) < 1e-9
  }
  return a === b
}

function norm(v: number | null | undefined): number | null {
  return v === undefined ? null : v
}

/** R90：结构化 supported_params ↔ 草稿的三段文本（逗号/空格分隔均可） */
export function paramsToDraftText(
  params: ModelRow['supported_params'],
): { ratios: string; resolutions: string; durations: string } {
  return {
    ratios: (params?.ratios ?? []).join(', '),
    resolutions: (params?.resolutions ?? []).join(', '),
    durations: (params?.durations ?? []).join(', '),
  }
}

export function draftTextToParams(
  draft: Partial<Pick<ModelDraft, 'paramsRatios' | 'paramsResolutions' | 'paramsDurations'>>,
) {
  const split = (s: string | undefined) =>
    (s ?? '')
      .split(/[,，\s]+/)
      .map((p) => p.trim())
      .filter(Boolean)
  const ratios = split(draft.paramsRatios)
  const resolutions = split(draft.paramsResolutions).map(Number)
  const durations = split(draft.paramsDurations).map(Number)
  // 全空 = 显式清空（客户端用通用兜底）；解析出 NaN 直接报给调用方
  if (resolutions.some(Number.isNaN) || durations.some(Number.isNaN)) return null
  const empty = !ratios.length && !resolutions.length && !durations.length
  return empty ? {} : { ratios, resolutions, durations }
}

/**
 * 只把真正变化的字段列出来：diff 为空时不该发请求，
 * 也不该让运营在"确认改 3 处"里看到 2 处假改动。
 */
export function diffFields(row: ModelRow, draft: Partial<ModelDraft>): FieldChange[] {
  const pairs: [keyof ModelPatchBody, unknown, unknown][] = [
    ['cost_unit', row.cost_unit ?? 'per_call', draft.cost_unit],
    ['cost_input', norm(row.cost_input) ?? 0, norm(draft.cost_input)],
    ['cost_output', norm(row.cost_output) ?? 0, norm(draft.cost_output)],
    ['margin', norm(row.margin) ?? 1.2, norm(draft.margin)],
    ['credit_rate', row.credit_rate, draft.credit_rate],
    ['is_free', Boolean(row.is_free), draft.is_free],
    ['free_credit_rate', norm(row.free_credit_rate) ?? 1, norm(draft.free_credit_rate)],
    ['enabled', row.enabled, draft.enabled],
  ]
  const out: FieldChange[] = []
  for (const [field, before, after] of pairs) {
    if (after === undefined || after === null) continue
    if (sameValue(before, after)) continue
    out.push({
      field,
      label: FIELD_LABEL[field],
      before: before as FieldChange['before'],
      after: after as FieldChange['after'],
    })
  }
  // R90：生成参数单独比——三段文本拼成一行字符串，变化才进 diff
  if (draft.paramsRatios !== undefined || draft.paramsResolutions !== undefined || draft.paramsDurations !== undefined) {
    const beforeText = paramsToDraftText(row.supported_params)
    const beforeLine = `比例[${beforeText.ratios || '—'}] 分辨率[${beforeText.resolutions || '—'}] 时长[${beforeText.durations || '—'}]`
    const afterLine = `比例[${draft.paramsRatios || '—'}] 分辨率[${draft.paramsResolutions || '—'}] 时长[${draft.paramsDurations || '—'}]`
    if (beforeLine !== afterLine) {
      out.push({ field: 'supported_params', label: FIELD_LABEL.supported_params, before: beforeLine, after: afterLine })
    }
  }
  return out
}

/** diff → 一次 PUT 的 body */
export function draftToPatch(
  diff: FieldChange[],
  draft?: Partial<ModelDraft>,
): ModelPatchBody {
  const body: Record<string, unknown> = {}
  for (const c of diff) {
    if (c.field === 'supported_params') {
      // 三段文本草稿 → 结构化对象；draft 缺席时（理论不会）跳过
      if (!draft) continue
      const parsed = draftTextToParams(draft)
      if (parsed === null) continue
      body.supported_params = parsed
    } else {
      body[c.field] = c.after
    }
  }
  return body as ModelPatchBody
}
