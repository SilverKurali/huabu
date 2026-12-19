import type { ModelDto } from '@/api/client'
import { priceNote, type GuidedPriceNote } from '@/canvas/balances'

import { modelKey } from './dubbing'

/**
 * 分镜批量（图片 / 视频）**共用**的纯函数与类型。
 *
 * 这里只放两批执行器口径必须完全一致的东西：模型信息的读法、素材类型判定、
 * 引用允许范围、以及"两个字符串列表是否同一份"这种比较。
 * 不含任何 React、store 写入或请求 —— 谁调用都不会有副作用。
 *
 * 边界：
 * - 引用素材的类型**只能由服务端元数据（`validateAssets` 的 kind）定论**：本地只能按
 *   节点类型推测；推测只用于提示，绝不当硬阻塞。
 * - 图文之外的引用一旦拿到权威 kind 就拒绝，不因"本地看起来像图片"放行。
 */

/** 服务端权威的素材类型（`validateAssets` 原样返回的 kind） */
export type AssetKindMap = ReadonlyMap<string, string>

/** 一镜当前选中的模型（真名 + 真价 + 通道 + 是否支持参考图） */
export interface BatchModelInfo {
  /** 与节点 `modelId` 同一套标识：`uid ?? id` */
  key: string
  displayName: string
  kind: string
  isFree: boolean
  creditRate: number
  freeCreditRate: number
  supportsReference: boolean
  price: GuidedPriceNote
}

/** 直接输入来源的产物快照：上游产物被重新生成过就不能再用旧快照提交 */
export interface BatchInputSnapshot {
  sourceId: string
  assetId: string | null
}

export function modelInfoOf(model: ModelDto): BatchModelInfo {
  const price = priceNote(model)
  return {
    key: modelKey(model),
    displayName: model.display_name,
    kind: model.kind,
    isFree: Boolean(model.is_free),
    creditRate: Math.max(0, Math.trunc(model.credit_rate ?? 0)),
    freeCreditRate: model.free_credit_rate ?? 1,
    supportsReference: Boolean(model.supports_reference),
    price,
  }
}

export function unique(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0))]
}

export function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index])
}

export function sameInputs(
  a: readonly BatchInputSnapshot[],
  b: readonly BatchInputSnapshot[],
): boolean {
  return a.length === b.length
    && a.every((item, index) => item.sourceId === b[index].sourceId && item.assetId === b[index].assetId)
}

export function kindLabel(kind: string): string {
  switch (kind) {
    case 'image':
      return '图片'
    case 'text':
      return '文本'
    case 'audio':
      return '音频'
    case 'video':
      return '视频'
    default:
      return kind || '未知类型'
  }
}

export interface ReferenceAssessment {
  imageReferenceIds: string[]
  textReferenceIds: string[]
  /** 权威判定出的硬问题（引用类型不支持 / 图片参考但模型不支持）；空串=没问题或还没复核 */
  problem: string
  /** 还没拿到权威 kind 时的提示（不是阻塞原因） */
  hint: string
}

/**
 * 按权威 kind 判定引用：只有 text / image 可以进图片节点与视频节点；
 * 只有 image 要求模型支持参考图（text 产物不能把"不支持参考图"的模型误拦）。
 */
export function assessReferences(
  referenceIds: readonly string[],
  guessedImages: readonly string[],
  kinds: AssetKindMap | undefined,
  modelSupportsReference: boolean,
  ownerLabel: string,
): ReferenceAssessment {
  if (!kinds) {
    const imageReferenceIds = unique(guessedImages)
    return {
      imageReferenceIds,
      textReferenceIds: referenceIds.filter((id) => !imageReferenceIds.includes(id)),
      problem: '',
      hint: imageReferenceIds.length > 0 && !modelSupportsReference
        ? '参考素材里可能有图片，所选模型不支持参考图（确认时按服务端素材类型复核）'
        : '',
    }
  }

  const images: string[] = []
  const texts: string[] = []
  const rejected: string[] = []
  const missing: string[] = []
  for (const id of referenceIds) {
    const kind = kinds.get(id)
    if (!kind) {
      missing.push(id)
      continue
    }
    if (kind === 'image') images.push(id)
    else if (kind === 'text') texts.push(id)
    else rejected.push(`${id}（${kindLabel(kind)}）`)
  }
  if (missing.length > 0) {
    return {
      imageReferenceIds: images,
      textReferenceIds: texts,
      problem: `引用的素材 ${missing.join('、')} 不属于当前账号或文件已丢失`,
      hint: '',
    }
  }
  if (rejected.length > 0) {
    return {
      imageReferenceIds: images,
      textReferenceIds: texts,
      problem: `${ownerLabel}不能引用 ${rejected.join('、')} 素材`,
      hint: '',
    }
  }
  if (images.length > 0 && !modelSupportsReference) {
    return {
      imageReferenceIds: images,
      textReferenceIds: texts,
      problem: '参考素材里有图片，但这个模型不支持参考图',
      hint: '',
    }
  }
  return { imageReferenceIds: images, textReferenceIds: texts, problem: '', hint: '' }
}
