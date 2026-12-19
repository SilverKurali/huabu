import { modelChannel, type NodeKind } from '@huabu/shared'

import type { ModelDto } from '@/api/client'

/**
 * 「套用技能」的选型层：给一条技能挑一个**能直接跑的模型**。
 *
 * 为什么要有这一步：技能库此前只能把提示词插成节点，用户还得自己去节点上挑模型——
 * 而 1581 条技能里有 792 条连正文都没有，光看名字根本不知道该配哪个模型。
 * 这里按技能的 `node_kind`（经生成通道换算）在目录里挑一个，用户点「插入并生成」
 * 就能直接出结果。
 */

/** 模型目录里真实存在的品类；认不出的技能类型按 text 兜底 */
const KNOWN_MODEL_KINDS = new Set<string>(['image', 'video', 'audio', 'text', 'transcribe'])

/** 技能 → 可用的模型列表（按积分升序，同价按 id 升序，与仓库既有默认口径一致） */
export function modelsForSkill(
  models: readonly ModelDto[],
  nodeKind: NodeKind | string,
): ModelDto[] {
  // node_kind 来自服务端字符串；认不出的按 text 通道兜底，不要在这里抛错。
  // 注意 `modelChannel` 对未知值返回的是**原值**（它只负责改道，不做白名单），
  // 所以这里要自己判一次"是不是模型目录里真实存在的品类"。
  const mapped = modelChannel((nodeKind as NodeKind) ?? 'text')
  const channel = KNOWN_MODEL_KINDS.has(mapped) ? mapped : 'text'
  return models
    .filter((model) => model.kind === channel)
    .sort((a, b) => a.credit_rate - b.credit_rate || a.id.localeCompare(b.id))
}

/**
 * 挑默认模型：优先免费通道，再按积分升序。
 *
 * 免费优先的理由与 R24 预算预估一致：`PromptPanel` 的默认落点就是积分升序第一条，
 * 而免费模型 `credit_rate` 是 0，所以"什么都不选直接点"走的就是免费通道。
 */
export function defaultSkillModel(
  models: readonly ModelDto[],
  nodeKind: NodeKind | string,
): ModelDto | null {
  const usable = modelsForSkill(models, nodeKind)
  const free = usable.find((model) => model.is_free)
  return free ?? usable[0] ?? null
}

/** 模型的唯一键：同一模型可挂多个供应商，优先 uid（与 PromptPanel / store 同一个口径） */
export function skillModelKey(model: ModelDto): string {
  return String(model.uid ?? model.id)
}

/**
 * 生成前的可跑性判定。
 *
 * 返回中文原因而不是布尔：按钮禁用时旁边要写清"为什么点不动"，
 * 否则用户只会反复点一个灰按钮。
 */
export function skillRunBlocker(
  models: readonly ModelDto[],
  nodeKind: NodeKind | string,
  modelId: string | null,
): string {
  if (models.length === 0) return '正在读取模型目录…'
  const usable = modelsForSkill(models, nodeKind)
  if (usable.length === 0) return '后台没有启用这个类型的模型，暂时不能直接生成'
  if (!modelId) return '先选一个模型'
  if (!usable.some((model) => skillModelKey(model) === modelId)) {
    // 目录刷新后旧选择可能已下架：不静默替换成别的模型（那会悄悄换掉用户的选择）
    return '这个模型已不在目录里，请重新选择'
  }
  return ''
}
