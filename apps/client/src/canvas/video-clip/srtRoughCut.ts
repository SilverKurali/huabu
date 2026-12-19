import { serverTimestampMs, type ClipSegment, type LibraryItem } from '@/api/client'

import { MAX_CLIP_SECONDS, type ClipSaveResult } from './clipVideo'

export const MAX_SRT_ROUGH_CUT_SEGMENTS = 12

/** 选 SRT 文件的体量上限（与服务端 `MAX_SRT_BYTES` 一致）：整个文件会发给文本模型。 */
export const MAX_SRT_FILE_BYTES = 256 * 1024

export interface SrtRoughCutItem {
  id: string
  segment: ClipSegment
  removed: boolean
  save?: ClipSaveResult
}

export function createRoughCutDraft(segments: readonly ClipSegment[]): SrtRoughCutItem[] {
  return segments.map((segment, index) => ({
    id: `srt-segment-${index + 1}`,
    segment,
    removed: false,
  }))
}

export function confirmedRoughCutItems(items: readonly SrtRoughCutItem[]): SrtRoughCutItem[] {
  return items.filter((item) => !item.removed)
}

export function setRoughCutSegmentRemoved(
  items: readonly SrtRoughCutItem[],
  id: string,
  removed: boolean,
): SrtRoughCutItem[] {
  return items.map((item) => item.id === id ? { ...item, removed } : item)
}

export function restoreRoughCutSegment(
  items: readonly SrtRoughCutItem[],
  id: string,
): SrtRoughCutItem[] {
  return setRoughCutSegmentRemoved(items, id, false)
}

export function moveRoughCutSegment(
  items: readonly SrtRoughCutItem[],
  id: string,
  direction: -1 | 1,
): SrtRoughCutItem[] {
  const index = items.findIndex((item) => item.id === id && !item.removed)
  if (index < 0) return items.slice()
  let target = index + direction
  while (target >= 0 && target < items.length && items[target]?.removed) target += direction
  if (target < 0 || target >= items.length) return items.slice()
  const next = items.slice()
  const moved = next[index]!
  next[index] = next[target]!
  next[target] = moved
  return next
}

function hasUnresolvedFailure(item: SrtRoughCutItem): boolean {
  return item.save !== undefined && item.save.status !== 'saved' && item.save.status !== 'unknown'
}

/** 完整草稿（包括已删除段）有结果未知：删除只改确认顺序，不能销掉尚未对账的请求。 */
export function hasUnknownOutcome(items: readonly SrtRoughCutItem[]): boolean {
  return items.some((item) => item.save?.status === 'unknown')
}

function unknownReason(items: readonly SrtRoughCutItem[]): string | null {
  const count = items.filter((item) => item.save?.status === 'unknown').length
  return count > 0
    ? `有 ${count} 段结果未知：请求已发出但没收到回应，可能已经剪出来了。请先对账，不要直接重复采用`
    : null
}

/**
 * 单段上限预检：底层截取接口拒收超过 `MAX_CLIP_SECONDS` 的片段。
 * 在**第一次写入之前**点名是哪一段，而不是采用到那一段才失败。
 * 已经保存过的段不再截取，不算超限。
 */
export function roughCutTooLongReason(items: readonly SrtRoughCutItem[]): string | null {
  for (const [index, item] of confirmedRoughCutItems(items).entries()) {
    if (item.save?.status === 'saved') continue
    const length = item.segment.end - item.segment.start
    if (length > MAX_CLIP_SECONDS) {
      return `第 ${index + 1} 段长 ${length.toFixed(1)} 秒，超过单段上限 ${MAX_CLIP_SECONDS} 秒：请缩短这一段的字幕范围`
    }
  }
  return null
}

export function roughCutAdoptionBlockReason(items: readonly SrtRoughCutItem[]): string | null {
  const confirmed = confirmedRoughCutItems(items)
  if (confirmed.length === 0) return '至少保留 1 段才能批量采用'
  if (confirmed.length > MAX_SRT_ROUGH_CUT_SEGMENTS) return `一次最多 ${MAX_SRT_ROUGH_CUT_SEGMENTS} 段`
  const tooLong = roughCutTooLongReason(items)
  if (tooLong) return tooLong
  const unknown = unknownReason(items)
  if (unknown) return unknown
  if (confirmed.some(hasUnresolvedFailure)) return '有未解决失败，请删除失败段或重新采用'
  if (confirmed.every((item) => item.save?.status === 'saved')) return '保留段均已保存'
  return null
}

export function roughCutFilmBlockReason(items: readonly SrtRoughCutItem[]): string | null {
  const confirmed = confirmedRoughCutItems(items)
  if (confirmed.length === 0) return '至少保留 1 段成功素材才能送入 FilmCraft'
  if (confirmed.length > MAX_SRT_ROUGH_CUT_SEGMENTS) return `一次最多 ${MAX_SRT_ROUGH_CUT_SEGMENTS} 段`
  const unknown = unknownReason(items)
  if (unknown) return unknown
  if (confirmed.some(hasUnresolvedFailure)) return '有未解决失败，请删除失败段或重新采用'
  const pending = confirmed.filter((item) => !item.save).length
  if (pending > 0) return `还有 ${pending} 段尚未采用，请先完成批量采用`
  if (confirmed.some((item) => !item.save?.assetId || !item.save.nodeId)) {
    return '有成功段缺少新素材或画布节点引用，不能送入 FilmCraft'
  }
  if (!confirmed.some((item) => item.save?.status === 'saved')) return '没有成功保存的片段'
  return null
}

export function formatRoughCutTime(milliseconds: number | undefined, seconds: number): string {
  const fallback = Number.isFinite(seconds) ? seconds * 1000 : 0
  const total = Math.max(0, Math.round(milliseconds ?? fallback))
  const minutes = Math.floor(total / 60000)
  const secs = Math.floor((total % 60000) / 1000)
  const millis = total % 1000
  return `${minutes}:${String(secs).padStart(2, '0')}.${String(millis).padStart(3, '0')}`
}

export function summarizeRoughCutBatch(items: readonly SrtRoughCutItem[]): string {
  const confirmed = confirmedRoughCutItems(items)
  const saved = confirmed.filter((item) => item.save?.status === 'saved').length
  const failed = confirmed.filter((item) => (
    item.save && item.save.status !== 'saved' && item.save.status !== 'aborted' && item.save.status !== 'unknown'
  )).length
  const aborted = confirmed.filter((item) => item.save?.status === 'aborted').length
  const unknown = confirmed.filter((item) => item.save?.status === 'unknown').length
  const pending = confirmed.filter((item) => !item.save).length
  if (failed > 0 || aborted > 0 || unknown > 0 || pending > 0) {
    const details = [`已保存 ${saved} 段`]
    if (failed > 0) details.push(`${failed} 段失败`)
    if (aborted > 0) details.push(`${aborted} 段中止`)
    if (unknown > 0) details.push(`${unknown} 段结果未知`)
    if (pending > 0) details.push(`${pending} 段未处理`)
    return `部分完成：${details.join('，')}。请查看逐段原因；已保存段不会重复保存`
  }
  return `已保存 ${saved} 段为独立新素材和节点；尚未送入 FilmCraft，也未导出成片`
}

/**
 * 一段的稳定身份：毫秒区间 + 有序 cueId。时间很接近但区间或 cue 不同的段不算同一段。
 * 缺毫秒或 cue 的段没有稳定身份（返回 null）。
 */
function segmentIdentity(segment: ClipSegment): string | null {
  if (!Number.isInteger(segment.start_ms) || !Number.isInteger(segment.end_ms)) return null
  if (!segment.cues || segment.cues.length === 0) return null
  return `${segment.start_ms}|${segment.end_ms}|${segment.cues.map((cue) => cue.cueId).join(',')}`
}

/**
 * 重新生成方案后迁移保存记录：cue 与毫秒区间完全相同的新段，继承旧草稿里
 * `saved` / `not-inserted` 的记录 —— 再采用一次会重复剪出同样的片段。
 *
 * `rejected` 不继承（可以重试）。旧草稿里有结果未知的段时返回 null：
 * 换一份方案会把这笔没对清的账留在原地，必须先对账。
 */
export function migrateRoughCutSaves(
  previous: readonly SrtRoughCutItem[],
  segments: readonly ClipSegment[],
): SrtRoughCutItem[] | null {
  if (hasUnknownOutcome(previous)) return null
  const carried = new Map<string, ClipSaveResult>()
  for (const item of previous) {
    if (item.save?.status !== 'saved' && item.save?.status !== 'not-inserted') continue
    const key = segmentIdentity(item.segment)
    if (key) carried.set(key, item.save)
  }
  return segments.map((segment, index) => {
    const key = segmentIdentity(segment)
    const save = key ? carried.get(key) : undefined
    return {
      id: `srt-segment-${index + 1}`,
      segment,
      removed: false,
      ...(save ? { save } : {}),
    }
  })
}

function isCueList(value: unknown, startMs: number, endMs: number): boolean {
  if (!Array.isArray(value) || value.length === 0) return false
  const cues = value as Record<string, unknown>[]
  const first = cues[0]
  const last = cues[cues.length - 1]
  return cues.every((cue) => (
    cue !== null && typeof cue === 'object'
    && typeof cue.cueId === 'string' && cue.cueId !== ''
    && Number.isInteger(cue.startMs) && Number.isInteger(cue.endMs)
  )) && first!.startMs === startMs && last!.endMs === endMs
}

/**
 * 校验 SRT 模式的方案响应：每段都必须带**合法的整数毫秒**与**非空 cue**，
 * 且毫秒与秒是同一时刻、cue 首尾与段对得上。
 *
 * 任一段不符就整份拒绝（返回 null）：调用方保留旧草稿并提示，绝不回退到
 * "AI 猜的秒数"再当成字幕权威时间用。
 */
export function readSrtPlanSegments(value: unknown): ClipSegment[] | null {
  if (!Array.isArray(value)) return null
  const segments: ClipSegment[] = []
  for (const raw of value) {
    if (raw === null || typeof raw !== 'object') return null
    const node = raw as Record<string, unknown>
    const { start, end, start_ms, end_ms } = node
    if (typeof start !== 'number' || !Number.isFinite(start)) return null
    if (typeof end !== 'number' || !Number.isFinite(end)) return null
    if (!Number.isInteger(start_ms) || !Number.isInteger(end_ms)) return null
    if ((start_ms as number) < 0 || (end_ms as number) <= (start_ms as number)) return null
    // 毫秒与秒必须是同一时刻（容 1ms 的浮点舍入）
    if (Math.abs(start * 1000 - (start_ms as number)) > 1) return null
    if (Math.abs(end * 1000 - (end_ms as number)) > 1) return null
    if (!isCueList(node.cues, start_ms as number, end_ms as number)) return null
    segments.push({
      start,
      end,
      note: typeof node.note === 'string' ? node.note : '',
      start_ms: start_ms as number,
      end_ms: end_ms as number,
      ...(typeof node.reason === 'string' ? { reason: node.reason } : {}),
      cues: (node.cues as ClipSegment['cues'])!.map((cue) => ({ ...cue })),
    })
  }
  return segments
}

/** 对账的时间余量：客户端与服务端时钟可能差几十秒，宁多列一个让用户确认，也不漏掉。 */
const RECONCILE_CLOCK_MARGIN_MS = 60_000

/**
 * 给一段"结果未知"的片段找对账候选：请求发出前后新建的、这份草稿里还没认识的视频素材。
 * 只按时间和类型筛，是不是那一段由用户看着素材名与时间确认 —— 不替用户认领。
 */
export function clipReconcileCandidates(
  items: readonly SrtRoughCutItem[],
  item: SrtRoughCutItem,
  catalog: readonly LibraryItem[],
): LibraryItem[] {
  const save = item.save
  if (save?.status !== 'unknown' || !save.attemptedAt) return []
  const attemptedAt = Date.parse(save.attemptedAt)
  if (!Number.isFinite(attemptedAt)) return []
  const known = new Set(items.flatMap((other) => (other.save?.assetId ? [other.save.assetId] : [])))
  const since = attemptedAt - RECONCILE_CLOCK_MARGIN_MS
  // 服务端的 created_at 在 SQLite 下是不带时区的 UTC：必须按 UTC 解析，否则会早 8 小时而全部落空
  const createdOf = (asset: LibraryItem): number => serverTimestampMs(asset.created_at) ?? Number.NEGATIVE_INFINITY
  return catalog
    .filter((asset) => asset.kind === 'video' && !known.has(asset.id) && createdOf(asset) >= since)
    .sort((left, right) => createdOf(right) - createdOf(left))
}
