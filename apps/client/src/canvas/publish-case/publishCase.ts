import { ApiError, NetworkError, RequestTimeoutError } from '@/api/client'

/**
 * 「把这张画布发布为案例」的纯逻辑：字段限值、前端校验、错误码 → 中文话术。
 *
 * 契约：`docs/specs/2026-12-02-case-publish.md` §3.1（错误码）与 §4.1（文案边界）。
 * 这里刻意不 import 任何 React / store：话术和校验要能被单测直接钉住，
 * 也保证「界面上说的」和「服务端会拒的」是同一套数字。
 */

/** 标题 2–64 字（服务端同样判，前端先挡一遍省一次往返） */
export const TITLE_MIN = 2
export const TITLE_MAX = 64
/** 简介 ≤200 字，空串表示不写 */
export const DESCRIPTION_MAX = 200
/** 标签 1–5 个，取值必须来自 `GET /api/cases` 的 `tags[].label` */
export const TAGS_MIN = 1
export const TAGS_MAX = 5

export const TITLE_EMPTY_HINT = `标题要 ${TITLE_MIN}–${TITLE_MAX} 个字`
export const TITLE_TOO_LONG_HINT = `标题最多 ${TITLE_MAX} 个字`
export const DESCRIPTION_TOO_LONG_HINT = `简介最多 ${DESCRIPTION_MAX} 个字`
export const TAGS_EMPTY_HINT = `至少选 ${TAGS_MIN} 个标签，方便别人在案例库里搜到`
export const TAGS_TOO_MANY_HINT = `最多选 ${TAGS_MAX} 个标签，先取消一个再选`

/** 封面：前端不选素材，只把这句说明摆出来（真正挑图在服务端） */
export const COVER_HINT = '封面默认用画布上第一张图（不选素材，服务端自动挑）'

/** 提交成功后的去向：不许说成"已上架" */
export const PUBLISH_SUBMITTED_TITLE = '已提交审核'
export const PUBLISH_SUBMITTED_HINT = '已提交，等待审核通过后才会出现在案例库。'
export const PUBLISH_SUBMITTED_WHERE = '进度可以随时在「个人中心 · 我发布的案例」里看，审核中也能撤回。'
/** 表单里的常态化说明：先说清"提交≠上架"，别等提交完才发现 */
export const PUBLISH_PENDING_NOTICE = '提交后先进入审核，审核通过后才会出现在案例库。'

export interface PublishFormInput {
  title: string
  description: string
  tags: string[]
}

/** 返回空串表示通过；否则是要显示在表单里的中文提示 */
export function validatePublishForm({ title, description, tags }: PublishFormInput): string {
  const name = title.trim()
  if (name.length < TITLE_MIN) return TITLE_EMPTY_HINT
  if (name.length > TITLE_MAX) return TITLE_TOO_LONG_HINT
  if (description.trim().length > DESCRIPTION_MAX) return DESCRIPTION_TOO_LONG_HINT
  if (tags.length < TAGS_MIN) return TAGS_EMPTY_HINT
  if (tags.length > TAGS_MAX) return TAGS_TOO_MANY_HINT
  return ''
}

/** 提交成功后的那句去向说明（对话框切成提示态时显示） */
export function submittedDetail(submission: CaseSubmissionView): string {
  const name = submission.title ? `「${submission.title}」` : ''
  return `${name}${PUBLISH_SUBMITTED_HINT}${PUBLISH_SUBMITTED_WHERE}`
}

/** `submittedDetail` 只需要标题，这里收窄一下避免把整个类型拖进纯函数模块 */
export interface CaseSubmissionView {
  title: string
}

const CODE_HINTS: Record<string, string> = {
  invalid_title: `标题不合格：${TITLE_MIN}–${TITLE_MAX} 个字，去掉首尾空白再试。`,
  invalid_description: `简介不合格：最多 ${DESCRIPTION_MAX} 个字。`,
  invalid_tags: `标签不合格：选 ${TAGS_MIN}–${TAGS_MAX} 个案例库里已有的标签。`,
  workflow_too_small:
    '这张画布还构不成一段流程：至少要 2 个节点、并且节点之间要有连线，别人才能照着复用。',
  workflow_too_large: '这张画布节点太多了：一段流程最多 20 个节点，先精简一下再来。',
  placeholder_prompt: '有节点还是占位提示词：先把提示词写成真正要交代的内容，再发布。',
  invalid_cover: '封面不合格：画布上第一张图不是可用的图片产物，请先生成一张图。',
  not_found: '找不到这张画布：它可能已被删除，或者不属于当前账号。',
}

/**
 * 错误 → 中文话术。
 *
 * 已知码逐条给「怎么改」；未知码不作成"成功"，也不吞掉码本身——
 * 界面上要留着码，用户报问题时才有线索。
 */
export function describePublishError(error: unknown): string {
  if (error instanceof ApiError) {
    const known = CODE_HINTS[error.code]
    if (known) return known
    return `提交没成功：服务端返回了未识别的错误码「${error.code}」，请稍后重试。`
  }
  if (error instanceof NetworkError) return '连不上服务端：检查网络或服务地址后重试。'
  if (error instanceof RequestTimeoutError) return '服务端响应超时：稍后重试。'
  if (error instanceof Error && error.message.trim()) return `提交没成功：${error.message}`
  return '提交没成功：请稍后重试。'
}

/** 撤回失败：只关心「已经不在了」这一种（其余复用同一套兜底话术） */
export function describeWithdrawError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'not_found') return '这条发布已经不在了，刷新一下列表。'
    return `撤回没成功：服务端返回了「${error.code}」，请稍后重试。`
  }
  if (error instanceof NetworkError) return '连不上服务端：检查网络后重试。'
  if (error instanceof RequestTimeoutError) return '服务端响应超时：稍后重试。'
  return '撤回没成功：请稍后重试。'
}
