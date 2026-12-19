/**
 * 镜头上下文与导出元数据的**唯一校验口径**。
 *
 * 宿主（`StudioHost`）与 iframe（`main.ts` / `scene.ts`）共用这一份纯模块：两边对
 * 「什么算合法的参考身份」不许各说各话 —— 否则宿主放过去的东西 iframe 会存下，
 * iframe 回传的东西宿主又认不出，最后写进画布的是一个 `ref_asset_ids` 非法的节点，
 * 整张画布都存不进去。
 *
 * 口径与分镜规划器（`canvas/storyboard/planner.ts`）完全一致：
 *   - 素材 id 是 UUID（大小写无关）；节点 id、任意非空字符串都不算素材身份；
 *   - 参考身份按首次出现顺序去重（键大小写无关，值原样保留）；
 *   - 去重后不超过 `SHOT_REFERENCE_LIMIT`。
 *
 * 这里**不能** import `@/store/graphCodec`：本模块会被转译进 iframe 的静态产物，
 * 而 iframe 那边没有打包器、也没有别名。上限数字在这里单独声明，由测试钉住它与
 * `PARAM_REFS_MAX` 相等。
 *
 * 不 import three / React / zustand：只有类型依赖，宿主主 bundle 不会因此变重。
 */
import type { DirectorShotContext, StudioShotExportMetadata } from '../types.js'
import type { Shot } from './types.js'

/** 一个镜头最多几张参考身份（= `store/graphCodec.PARAM_REFS_MAX`，测试钉住两者相等）。 */
export const SHOT_REFERENCE_LIMIT = 3

/** 素材库里的真实 `assets.id` 是 UUID；这里只做形态校验，归属仍由服务端权威确认。 */
export const ASSET_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ShotContextReading =
  | { ok: true; context: DirectorShotContext }
  | { ok: false; message: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 非空字符串；空白视为缺失。返回 null 表示"不合法"，与"没填"分开。 */
function requiredText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

type ReferenceReading = { ids: string[] } | { error: string }

/**
 * 读取参考身份列表：去重并保持首次出现顺序。
 * 任何一项不是 UUID、整个值不是数组、或去重后超上限 → 带原因的 error（整份拒绝，不静默修剪）。
 */
function collectReferenceIds(value: unknown, field: string): ReferenceReading {
  if (!Array.isArray(value)) return { error: `${field}必须是数组` }
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const id = requiredText(item)
    if (id === null || !ASSET_ID_PATTERN.test(id)) return { error: `${field}必须是素材 UUID` }
    // 键用大小写无关形态：UUID 本来不分大小写；值仍原样保留传入的那一份
    const key = id.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    ids.push(id)
  }
  if (ids.length > SHOT_REFERENCE_LIMIT) {
    return { error: `${field}最多 ${SHOT_REFERENCE_LIMIT} 个（去重后 ${ids.length} 个），不能静默截断` }
  }
  return { ids }
}

/** 只关心"合不合法"的调用方用这个：合法返回去重后的列表，否则 null。 */
export function readReferenceAssetIds(value: unknown): string[] | null {
  const reading = collectReferenceIds(value, '参考身份')
  return 'ids' in reading ? reading.ids : null
}

/** 可选的图片素材身份：缺省 / 空白 = 没有图片；其余非空值就必须是 UUID。 */
function optionalAssetId(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== 'string') return null
  const id = value.trim()
  if (id === '') return undefined
  return ASSET_ID_PATTERN.test(id) ? id : null
}

/**
 * 校验一份分镜上下文（`shot.apply` 的入参、`shot.get` 的回读、分镜表打开导演台时的快照）。
 * 通过时返回**规整后的新对象**：只有契约里的键，参考身份已去重。
 */
export function parseDirectorShotContext(value: unknown): ShotContextReading {
  const reject = (field: string): ShotContextReading => ({ ok: false, message: `镜头上下文的 ${field} 无效` })
  if (!isRecord(value)) return { ok: false, message: '镜头上下文必须是对象' }
  const shotId = requiredText(value.shotId)
  const groupId = requiredText(value.groupId)
  const title = requiredText(value.title)
  if (shotId === null) return reject('shotId')
  if (groupId === null) return reject('groupId')
  if (title === null) return reject('title')
  if (typeof value.intent !== 'string') return reject('intent')
  if (typeof value.videoPrompt !== 'string') return reject('videoPrompt')
  const imageAssetId = optionalAssetId(value.imageAssetId)
  if (imageAssetId === null) return reject('imageAssetId')
  const references = collectReferenceIds(value.referenceAssetIds, '镜头上下文的参考身份')
  if ('error' in references) return { ok: false, message: references.error }
  return {
    ok: true,
    context: {
      shotId,
      groupId,
      title,
      intent: value.intent,
      videoPrompt: value.videoPrompt,
      ...(imageAssetId === undefined ? {} : { imageAssetId }),
      referenceAssetIds: references.ids,
    },
  }
}

/**
 * 校验 `export-captured` 事件里的 `shot` 元数据。
 * 不合法返回 null：调用方据此**拒绝整张导出**，而不是丢掉元数据后建一个来历不明的节点。
 */
export function parseShotExportMetadata(value: unknown): StudioShotExportMetadata | null {
  if (!isRecord(value)) return null
  const shotId = requiredText(value.shotId)
  const sourceGroupId = requiredText(value.sourceGroupId)
  if (shotId === null || sourceGroupId === null || typeof value.intent !== 'string') return null
  if (value.motionPreset !== undefined && requiredText(value.motionPreset) === null) return null
  if (value.timeSec !== undefined && (
    typeof value.timeSec !== 'number' || !Number.isFinite(value.timeSec) || value.timeSec < 0
  )) return null
  if (value.referenceAssetIds !== undefined && !Array.isArray(value.referenceAssetIds)) return null
  const referenceAssetIds = readReferenceAssetIds(value.referenceAssetIds ?? [])
  if (referenceAssetIds === null) return null
  return {
    shotId,
    sourceGroupId,
    intent: value.intent,
    ...(value.motionPreset === undefined ? {} : { motionPreset: value.motionPreset as string }),
    ...(value.timeSec === undefined ? {} : { timeSec: value.timeSec }),
    ...(value.referenceAssetIds === undefined ? {} : { referenceAssetIds }),
  }
}

/**
 * `shot.get` 回读与送入的上下文是否逐字段相同。
 * 两边都先过同一套校验：任何一边非法直接判不相等，不让坏数据混过比较。
 */
export function sameDirectorShotContext(left: unknown, right: unknown): boolean {
  const a = parseDirectorShotContext(left)
  const b = parseDirectorShotContext(right)
  if (!a.ok || !b.ok) return false
  const sameAsset = (x?: string, y?: string): boolean =>
    x === undefined || y === undefined ? x === y : x.toLowerCase() === y.toLowerCase()
  return a.context.shotId === b.context.shotId
    && a.context.groupId === b.context.groupId
    && a.context.title === b.context.title
    && a.context.intent === b.context.intent
    && a.context.videoPrompt === b.context.videoPrompt
    && sameAsset(a.context.imageAssetId, b.context.imageAssetId)
    && a.context.referenceAssetIds.length === b.context.referenceAssetIds.length
    && a.context.referenceAssetIds.every((id, index) => sameAsset(id, b.context.referenceAssetIds[index]))
}

/**
 * 从机位读回分镜上下文。
 * **未绑定分镜的机位返回 null**：它没有真实的分组身份，不能伪造一个 `sourceGroupId` 让
 * 导出标题显示错误溯源。只有 `applyDirectorShotContext` 绑过的镜头才带身份。
 */
export function shotContextFromShot(shot: Shot): DirectorShotContext | null {
  if (shot.sourceGroupId === undefined) return null
  const reading = parseDirectorShotContext({
    shotId: shot.id,
    groupId: shot.sourceGroupId,
    title: shot.label,
    intent: shot.intent,
    videoPrompt: shot.videoPrompt,
    ...(shot.imageAssetId === undefined ? {} : { imageAssetId: shot.imageAssetId }),
    referenceAssetIds: shot.referenceAssetIds,
  })
  return reading.ok ? reading.context : null
}

/**
 * 一张参考帧的导出元数据；`timeSec` 是运镜三帧的采样时刻。
 * 未绑定分镜 / 身份不合法 → undefined，调用方就不带 `shot` 回传。
 */
export function exportMetadataForShot(shot: Shot, timeSec?: number): StudioShotExportMetadata | undefined {
  const context = shotContextFromShot(shot)
  if (!context) return undefined
  return parseShotExportMetadata({
    shotId: context.shotId,
    sourceGroupId: context.groupId,
    intent: context.intent,
    ...(shot.motion?.preset ? { motionPreset: shot.motion.preset } : {}),
    ...(timeSec === undefined ? {} : { timeSec }),
    referenceAssetIds: context.referenceAssetIds,
  }) ?? undefined
}
