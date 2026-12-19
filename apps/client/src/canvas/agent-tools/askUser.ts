/**
 * `ask_user`：结构化追问。
 *
 * 为什么要这个工具：缺关键信息（比例、时长、风格、预算）时，模型要么编一个，
 * 要么在回复里问一句"请问您想要什么比例"然后等用户手打一段话。前者是幻觉，
 * 后者信息常常不全。结构化追问把"要问什么"变成卡片，用户点选就能回答。
 *
 * 不做轮内续接（协议是单发 JSON，没有工具回调），所以回答会作为**新的一次用户消息**
 * 重发 —— 也就是**会再调用一次模型、再计一次费**，卡片上必须写清楚这一点。
 * 追问轮数由服务端按 `ask_round` 计数，第 4 次直接丢弃。
 */

import type { AskQuestion } from './types'

/** 卡片里允许的控件类型（与后端枚举一致） */
const TYPES: AskQuestion['type'][] = [
  'input',
  'textarea',
  'radio',
  'checkbox',
  'select',
  'inputNumber',
  'switch',
]

/** 一次最多问几题（多了用户会烦，也占上下文） */
export const MAX_QUESTIONS = 4

/** 回答的文本前缀：拼进 history 时能一眼看出这是追问的回答 */
export const ANSWER_PREFIX = '【追问回答】'

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * 把模型给的 questions 收敛成合法集合。
 *
 * 外部输入一律先验后用：字段名缺失、类型不认识、选择类没有选项的题直接丢掉，
 * 宁可少问一题，也不要给用户一张填不了的卡片。
 */
export function parseQuestions(raw: unknown): AskQuestion[] {
  if (!Array.isArray(raw)) return []
  const out: AskQuestion[] = []
  const seen = new Set<string>()
  for (const item of raw.slice(0, MAX_QUESTIONS)) {
    if (item === null || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const field = asString(record.field)?.trim()
    const title = asString(record.title)?.trim()
    const type = asString(record.type) as AskQuestion['type'] | undefined
    if (!field || !title || !type || !TYPES.includes(type)) continue
    if (seen.has(field)) continue
    const options = Array.isArray(record.options)
      ? record.options.filter((option): option is string => typeof option === 'string' && option.trim() !== '')
      : []
    // 选择类没选项 = 卡片点不了，直接丢
    if ((type === 'radio' || type === 'checkbox' || type === 'select') && options.length === 0) continue
    seen.add(field)
    out.push({
      field,
      title,
      type,
      options: options.length > 0 ? options.slice(0, 20) : undefined,
      required: record.required === true,
    })
  }
  return out
}

/** 用户答案：单选取字符串、多选取数组、开关取布尔、数字取 number */
export type AskAnswer = string | string[] | boolean | number

function formatAnswer(value: AskAnswer): string {
  if (Array.isArray(value)) return value.join('、') || '（未选）'
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (typeof value === 'number') return String(value)
  return value.trim() || '（未填）'
}

/**
 * 把答案拼成一条用户消息。
 *
 * 同时把"没回答的题"如实写出来（未填/未选），让模型知道该按默认假设走，
 * 而不是以为用户已经确认过。
 */
export function buildAnswerMessage(
  questions: AskQuestion[],
  answers: Record<string, AskAnswer>,
): string {
  const lines = questions.map((question) => {
    const value = answers[question.field]
    if (value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) {
      return `- ${question.title}：未回答（请按最合理的默认值继续，并在回复里说明你的假设）`
    }
    return `- ${question.title}：${formatAnswer(value)}`
  })
  return `${ANSWER_PREFIX}\n${lines.join('\n')}`
}

/** 必答题是否都答了（用来禁用提交按钮） */
export function missingRequired(
  questions: AskQuestion[],
  answers: Record<string, AskAnswer>,
): string[] {
  return questions
    .filter((question) => {
      if (!question.required) return false
      const value = answers[question.field]
      if (value === undefined) return true
      if (Array.isArray(value)) return value.length === 0
      if (typeof value === 'string') return value.trim() === ''
      return false
    })
    .map((question) => question.field)
}
