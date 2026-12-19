/**
 * 运行前的「防呆闸」：占位/空提示词绝不提交。
 *
 * 实测事故（R95 的由头）：一键模板给文本节点塞的占位说明
 * （"在这里写你要的画面（谁、在哪…）"）被用户原样跑了生成——
 * 「运行全部」把占位语当提示词发给模型，整条链白跑白扣免费额度。
 * 拦截必须在**提交前**，且不能把节点标成 failed（这不是生成失败，
 * 是还没开始创作）。
 */

import { TEMPLATE_PLACEHOLDERS } from '@/store/templates'

export interface GuardTarget {
  kind: string
  prompt?: string
  /** 手动引用的素材（不算上游连线） */
  refAssetIds?: string[]
}

/** 是模板塞的占位说明吗（精确匹配：模板写入的就是这几个字面量） */
export function isPlaceholderPrompt(prompt?: string): boolean {
  const p = prompt?.trim() ?? ''
  return p.length > 0 && TEMPLATE_PLACEHOLDERS.has(p)
}

/**
 * 返回不可运行的原因；null = 放行。
 *
 * - 任何类型：占位说明一律拦（它永远不是用户想要的内容）；
 * - 文本节点：空内容且没有上游（读图/引用素材）时拦——有上游的空文本
 *   是合法用法（如"看图写文案"）；
 * - 其余类型空提示词：有上游连线或手动引用就放行（图生图/接上游配音），
 *   两者皆无的情况已由 `runner.canRun` 排除，这里不重复。
 */
export function promptBlockReason(
  data: GuardTarget,
  hasUpstream: boolean,
): string | null {
  if (isPlaceholderPrompt(data.prompt)) {
    return '这里还是模板的占位说明，点开节点改成你真正想要的内容再运行'
  }
  const empty = !(data.prompt ?? '').trim()
  if (data.kind === 'text' && empty && !hasUpstream && !(data.refAssetIds?.length)) {
    return '文本节点还是空的：写下画面描述或台词再运行'
  }
  return null
}
