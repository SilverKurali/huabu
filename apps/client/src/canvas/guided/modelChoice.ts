import type { NodeKind } from '@huabu/shared'

import type { ModelDto } from '@/api/client'

/**
 * 引导模板的模型筛选。
 *
 * 与 `PromptPanel` 现有的筛选**分开**：本阶段不改节点面板的模型下拉，
 * 这里只为弹窗提供"严格按能力筛"的一份实现。
 *
 * 两类能力刻意不互相顶替：
 * - `supports_reference`：给它一张图当参考（图生图、参考图生视频）；
 * - `supports_image_input`：让它读图后产出文本（多模态理解）。
 * 用错方向等于让模型做它不支持的事，服务端会拒绝，用户白填一遍。
 */
export type CapabilityNeed = 'none' | 'reference' | 'image_input'

const KIND_LABEL: Record<string, string> = {
  image: '图片',
  video: '视频',
  text: '文本',
  audio: '音频',
  transcribe: '转写',
  edit: '剪辑',
  script: '剧本',
  director: '导演台',
}

function kindLabel(kind: NodeKind): string {
  return KIND_LABEL[kind] ?? kind
}

function passes(model: ModelDto, need: CapabilityNeed): boolean {
  if (need === 'reference') return model.supports_reference === true
  if (need === 'image_input') return model.supports_image_input === true
  return true
}

/** 免费优先 → 积分升序 → id → uid：只影响展示顺序，绝不作为"默认选中"的依据 */
function byPrice(a: ModelDto, b: ModelDto): number {
  return (
    Number(Boolean(b.is_free)) - Number(Boolean(a.is_free))
    || (a.credit_rate ?? 0) - (b.credit_rate ?? 0)
    || a.id.localeCompare(b.id)
    || String(a.uid ?? '').localeCompare(String(b.uid ?? ''))
  )
}

/** 某类节点可选的模型：先按 kind，再按需要的能力，最后排序。返回新数组，不改入参。 */
export function chooseModels(models: ModelDto[], kind: NodeKind, need: CapabilityNeed): ModelDto[] {
  return models
    .filter((model) => model.kind === kind && passes(model, need))
    .slice()
    .sort(byPrice)
}

/**
 * 缺模型的**原因**：`null` 表示有可用记录。
 *
 * 把「后台没启用这类模型」与「启用了但都不满足能力」分开说，
 * 否则用户只会看到一句含糊的"没有模型"。
 */
export function missingModelReason(
  models: ModelDto[],
  kind: NodeKind,
  need: CapabilityNeed,
): string | null {
  const ofKind = models.filter((model) => model.kind === kind)
  if (ofKind.length === 0) return `后台还没有启用${kindLabel(kind)}模型`
  if (ofKind.some((model) => passes(model, need))) return null
  if (need === 'reference') return `后台没有支持参考图的${kindLabel(kind)}模型`
  return `后台没有能读图的${kindLabel(kind)}模型`
}
