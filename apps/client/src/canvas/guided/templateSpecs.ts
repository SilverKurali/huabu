import type { NodeKind } from '@huabu/shared'

import type { ModelDto } from '@/api/client'
import { priceNote, type GuidedPriceNote } from '@/canvas/balances'

export type { GuidedPriceNote }

/**
 * 三条引导模板的**纯**定义与计划构建。
 *
 * 这里只产出"要插哪些节点、每个节点用什么模型/提示词/参考素材"，不碰 store、
 * 不发请求、不生成。价格只做逐节点说明，不做合计。
 *
 * 与旧基础模板（`store/templates.ts`）完全分开：旧模板一条都不改。
 */
export type GuidedTemplateId = 'product-photo' | 'image-to-video' | 'copy-to-image'

export type GuidedTextId = 'productName' | 'sellingPoint' | 'style' | 'motion' | 'copy'

export const DEFAULT_STYLE = '纯净背景、柔和棚拍光、电商主图'
export const DEFAULT_MOTION = ''

export interface GuidedFieldSpec {
  id: GuidedTextId
  label: string
  required: boolean
  /** 上限按 trim 后的长度判定 */
  maxLength: number
  multiline?: boolean
  placeholder?: string
}

export interface GuidedTemplateSpec {
  id: GuidedTemplateId
  name: string
  description: string
  fields: GuidedFieldSpec[]
  /** 需要用户先选一份图片素材 */
  needsAsset: boolean
  assetLabel?: string
  /** 文案配图：可选"先用 AI 改写画面描述" */
  hasPolish?: boolean
  /** 生成节点的类型 */
  modelKind: NodeKind
  /** 生成节点是否必须支持参考图（supports_reference） */
  modelNeedsReference: boolean
}

export const GUIDED_TEMPLATES: readonly GuidedTemplateSpec[] = [
  {
    id: 'product-photo',
    name: '商品图',
    description: '给一张商品原图，写清商品名与卖点，出一个电商场景主图',
    fields: [
      { id: 'productName', label: '商品名', required: true, maxLength: 60, placeholder: '例如：便携咖啡机' },
      { id: 'sellingPoint', label: '卖点', required: false, maxLength: 120, placeholder: '例如：30 秒出一杯、免清洗' },
      { id: 'style', label: '风格', required: false, maxLength: 80, placeholder: `默认：${DEFAULT_STYLE}` },
    ],
    needsAsset: true,
    assetLabel: '商品原图',
    modelKind: 'image',
    modelNeedsReference: true,
  },
  {
    id: 'image-to-video',
    name: '参考图生视频',
    description: '选一张已有图片，写运动说明，让这张图动起来',
    fields: [
      { id: 'motion', label: '运动描述', required: false, maxLength: 120, placeholder: '如：缓慢推进、横摇跟拍、从近景拉到全景' },
    ],
    needsAsset: true,
    assetLabel: '参考图',
    modelKind: 'video',
    modelNeedsReference: true,
  },
  {
    id: 'copy-to-image',
    name: '文案配图',
    description: '写一句文案直接出配图；也可以先用文本模型改写成画面描述',
    fields: [
      {
        id: 'copy',
        label: '文案',
        required: true,
        maxLength: 600,
        multiline: true,
        placeholder: '写一句要配图的文案，例如：秋天的第一杯热可可',
      },
    ],
    needsAsset: false,
    hasPolish: true,
    modelKind: 'image',
    modelNeedsReference: false,
  },
]

export function findGuidedTemplate(id: GuidedTemplateId): GuidedTemplateSpec | undefined {
  return GUIDED_TEMPLATES.find((template) => template.id === id)
}

export interface GuidedForm {
  texts: Partial<Record<GuidedTextId, string>>
  /** 已通过 validateAssets 的图片素材；只用于 ref_asset_ids，不写 asset_id */
  assetId?: string
  /** 生成节点必须显式选择（按 String(uid ?? id) 精确绑定） */
  modelId?: string
  /** 仅文案配图：默认关闭 */
  polish?: { enabled: boolean; modelId?: string }
}

export interface GuidedNodePlan {
  kind: NodeKind
  title: string
  prompt: string
  modelId: string
  refAssetIds?: string[]
}

export interface GuidedPlan {
  ok: boolean
  blockers: string[]
  nodes: GuidedNodePlan[]
  links: Array<[number, number]>
  prices: Array<{ title: string; modelId: string; note: GuidedPriceNote }>
}

interface Slot {
  kind: NodeKind
  title: string
  prompt: string
  needsReference: boolean
  model?: ModelDto
}

function trimmed(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function planProductPhoto(texts: GuidedForm['texts']): string {
  const lines: string[] = []
  const name = trimmed(texts.productName)
  const selling = trimmed(texts.sellingPoint)
  if (name) lines.push(`商品：${name}`)
  if (selling) lines.push(`卖点：${selling}`)
  lines.push(`风格：${trimmed(texts.style) || DEFAULT_STYLE}`)
  lines.push('要求：保持商品外形、颜色与包装文字不变，只重构背景与光线；输出 1:1 电商主图。')
  return lines.join('\n')
}

function planImageToVideo(texts: GuidedForm['texts']): string {
  const motion = trimmed(texts.motion)
  if (motion) {
    return `以参考图为第一帧，${motion}；保持主体与构图一致，时长 5 秒，16:9。`
  }
  return `以参考图为第一帧；保持主体与构图一致，时长 5 秒，16:9。`
}

function planCopyImagePrompt(copy: string): string {
  return `${copy}\n\n画面要求：按上面的文案画一张配图，主体清晰、构图留白、适合中文社媒封面。`
}

function planPolishPrompt(copy: string): string {
  return `把下面的文案改写成一句中文画面描述，只输出描述本身，不要解释：\n${copy}`
}

/** 按 String(uid ?? id) 精确绑定；找不到就报"下架"，绝不退到同 id 的另一条。 */
function bindModel(
  slot: Slot,
  pickedId: string | undefined,
  models: ModelDto[],
  blockers: string[],
  messages: { missing: string; gone: string },
): void {
  const id = trimmed(pickedId)
  if (!id) {
    blockers.push(messages.missing)
    return
  }
  const found = models.find((model) => String(model.uid ?? model.id) === id)
  if (!found) {
    blockers.push(messages.gone)
    return
  }
  if (found.kind !== slot.kind) {
    blockers.push('所选模型类型不匹配')
    return
  }
  if (slot.needsReference && found.supports_reference !== true) {
    blockers.push('该模型不支持参考图，请更换模型')
    return
  }
  slot.model = found
}

/**
 * 构计划。任何 blocker 存在时 `nodes`/`links` 都为空——调用方不可能"插一半"。
 * `prices` 只要模型已绑定就给出，方便弹窗在填表过程中实时显示单价。
 */
export function planGuided(
  id: GuidedTemplateId,
  form: GuidedForm,
  models: ModelDto[],
): GuidedPlan {
  const spec = findGuidedTemplate(id)
  if (!spec) {
    return { ok: false, blockers: ['未知的引导模板'], nodes: [], links: [], prices: [] }
  }

  const texts = form.texts ?? {}
  const blockers: string[] = []

  for (const field of spec.fields) {
    const value = trimmed(texts[field.id])
    if (field.required && value.length === 0) blockers.push(`请填写${field.label}`)
    else if (value.length > field.maxLength) blockers.push(`${field.label}不能超过 ${field.maxLength} 字`)
  }

  const assetId = trimmed(form.assetId)
  if (spec.needsAsset && !assetId) blockers.push(`请选择${spec.assetLabel}`)

  const copy = trimmed(texts.copy)
  const polishOn = Boolean(spec.hasPolish && form.polish?.enabled)

  const slots: Slot[] = []
  if (polishOn) {
    slots.push({
      kind: 'text',
      title: '改写画面描述',
      prompt: planPolishPrompt(copy),
      needsReference: false,
    })
  }

  if (spec.id === 'product-photo') {
    slots.push({
      kind: 'image', title: '场景主图', prompt: planProductPhoto(texts),
      needsReference: true,
    })
  } else if (spec.id === 'image-to-video') {
    slots.push({
      kind: 'video', title: '生成视频', prompt: planImageToVideo(texts),
      needsReference: true,
    })
  } else {
    slots.push({
      kind: 'image', title: '配图',
      prompt: polishOn ? '' : planCopyImagePrompt(copy),
      needsReference: false,
    })
  }

  const main = slots[slots.length - 1]
  bindModel(main, form.modelId, models, blockers, {
    missing: '请选择生成模型',
    gone: '所选生成模型已下架或被停用，请重新选择',
  })
  if (polishOn) {
    bindModel(slots[0], form.polish?.modelId, models, blockers, {
      missing: '请选择用于改写文案的文本模型',
      gone: '所选文本模型已下架或被停用，请重新选择',
    })
  }

  const prices = slots
    .filter((slot) => slot.model)
    .map((slot) => ({
      title: slot.title,
      modelId: String(slot.model!.uid ?? slot.model!.id),
      note: priceNote(slot.model!),
    }))

  if (blockers.length > 0) {
    return { ok: false, blockers, nodes: [], links: [], prices }
  }

  const nodes: GuidedNodePlan[] = slots.map((slot) => {
    const node: GuidedNodePlan = {
      kind: slot.kind,
      title: slot.title,
      prompt: slot.prompt,
      modelId: String(slot.model!.uid ?? slot.model!.id),
    }
    if (slot === main && spec.needsAsset) node.refAssetIds = [assetId]
    return node
  })

  return {
    ok: true,
    blockers: [],
    nodes,
    links: polishOn ? [[0, 1]] : [],
    prices,
  }
}
