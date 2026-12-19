/**
 * 任务中心 / 通知 / 详情抽屉的错误人话层。
 *
 * **这里没有表。** 曾经有第二张 `CODE_HINT`（11 条码 → 文案），于是同一个错误码
 * 在节点卡片上是「上游繁忙（排队已满）…」、在任务中心是「平台免费视频通道当前排满了…」，
 * 用户拿同一个码问两次得到两个答案。现在唯一的表在 `canvas/upstreamErrors.ts`
 * （`RULES` 正则表 + `CODE_RULES` 精确码表），这个文件只做三件事：
 *
 * 1. 把 `{ errorCode, errorMessage }` 形状换成分类器的输入；
 * 2. 给一个**不承诺退款**的兜底（分类器默认兜底是「生成失败，积分已退回」，
 *    那句话在任务中心这类能看到真实账本的地方是多余的结论，也可能与账本不符）；
 * 3. 交出四个入口：`describeError`（只要第一行原因）、`describeErrorAction`（下一步）、
 *    `describeErrorDetail`（详情层：错误码 + 脱敏原文）、`describeErrorParts`（三个都要）。
 *
 * 想加一条新错误的译法 → 加到 `canvas/upstreamErrors.ts` 的 `RULES` / `CODE_RULES`，
 * 不要在这里另起一张表。
 */
import { classifyUpstreamError } from '@/canvas/upstreamErrors'

/**
 * 任务侧兜底：认不出、又没有原文时才出现。
 * 刻意不写"积分已退回"：是否退款只有账本行知道，翻译表不下这个结论。
 */
export const TASK_ERROR_FALLBACK = '生成失败，请稍后重试；反复失败请把任务编号发给管理员。'

/** 详情层里"服务端什么都没给"时的占位（不可本地化地编造原因） */
const NO_DETAIL = '(供应商未返回详细信息)'

export interface TaskErrorParts {
  /** 第一行：可行动的中文原因（抽屉顶部红框、通知、行内都在用这一句） */
  reason: string
  /** 下一步该做什么（抽屉「下一步」区块） */
  action: string
  /** 详情层：`错误码：…` + `上游原文：…`（脱敏）。什么都没有时是 `NO_DETAIL` */
  detail: string
}

/** 一次拿齐"第一行 / 动作 / 详情层"，避免三个界面各调一次分类器时口径漂移 */
export function describeErrorParts(
  error: { errorCode?: string; errorMessage?: string },
  fallback: string = TASK_ERROR_FALLBACK,
): TaskErrorParts {
  const classified = classifyUpstreamError(
    { message: error.errorMessage, code: error.errorCode },
    fallback,
  )
  return {
    reason: classified.reason,
    action: classified.action,
    detail: classified.detail ?? NO_DETAIL,
  }
}

/** 只要第一行原因：`errorSummary`、通知、任务中心行内文案都走这里 */
export function describeError(error: {
  errorCode?: string
  errorMessage?: string
}): string {
  return describeErrorParts(error).reason
}

/** 只要下一步动作（抽屉「下一步」区块） */
export function describeErrorAction(error: {
  errorCode?: string
  errorMessage?: string
}): string {
  return describeErrorParts(error).action
}

/**
 * 详情层全文：`错误码：xxx` + `上游原文：…`（脱敏、截断到 200 字）。
 *
 * 为什么不再直接把 `error_message` 塞进 `<pre>`：那条 message 可能是
 * `POST https://…?api_key=sk-… failed`，也可能是模型自夸的一段正文
 * （`provider_no_image` 的真实行就是）。原文仍然保留，只是要脱敏、要标清它是原文。
 */
export function describeErrorDetail(error: {
  errorCode?: string
  errorMessage?: string
}): string {
  return describeErrorParts(error).detail
}
