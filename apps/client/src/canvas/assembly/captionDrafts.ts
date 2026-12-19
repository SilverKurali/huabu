/**
 * 分镜成片「同时带入字幕」：台词来源、切句、逐镜草稿与冻结计划。
 *
 * 与 `dubbedAssembly` 的分工：
 *   - `dubbedAssembly` 只回答「每一镜带哪一段**音频素材**」；
 *   - 这里只回答「每一镜的**字幕文本**是什么、怎么切段」，不取任何素材、不看音频产物，
 *     也不要求配音已经生成。
 *
 * 三条硬规则（R15）：
 *   1. 台词来源只有一处：该镜唯一 audio 节点的**已保存 prompt**。没有音频节点就是没有台词
 *      （可以手填），绝不拿视频/图片提示词冒充台词；关系说不清（多组、多个音频节点、
 *      组不完整）一律 blocked，不猜。
 *   2. 草稿按 **video 节点 id** 保存：重排不减、不改；用户改过的（dirty）不被派生覆盖，
 *      本次成片不回写原 prompt。
 *   3. 切句规则固定且可测：换行 + 句末标点断句，长句按 32 个 Unicode 码点硬切，
 *      保留全部可见文字与标点；每镜 2000 码点、整批 1200 段是上限，超了明确失败。
 */
import type { Edge } from '@xyflow/react'

import { deriveRows } from '@/canvas/storyboard-table/rows'
import type { CanvasGroup, CanvasNode } from '@/store/canvas'
import type { CaptionImportPlan } from '@/studios/types'

/** 每镜字幕文本上限（Unicode 码点，不是 UTF-16 单元）。 */
export const MAX_CAPTION_CODEPOINTS = 2000
/** 单段字幕的硬上限（码点）：超过就切成多段，绝不截断。 */
export const CAPTION_SEGMENT_CODEPOINTS = 32
/** 一次成片最多带入的字幕段数（所有镜头合计）。 */
export const MAX_CAPTION_SEGMENTS = 1200

/** 句末标点：出现在这些字符之后就是一句的结尾。 */
const SENTENCE_END = new Set(Array.from('。！？；…!?;'))
/** 紧跟在句末标点后的收尾字符：留在同一句里（`。”`、`……」`）。 */
const SENTENCE_TAIL = new Set(['”', '’', '"', "'", '」', '』', '）', '】', '》', '〉', '…'])

/** 统一的空白归一化：CRLF/CR → LF；逐行 trim 并把行内连续空白压成一个空格；丢空行。 */
export function normalizeCaptionText(text: string): string {
  return String(text ?? '')
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) =>
      line
        .replace(/[\t\u00a0\u3000 ]+/g, ' ')
        .trim(),
    )
    .filter((line) => line.length > 0)
    .join('\n')
}

/** 码点数量（emoji 等代理对按 1 个算，与「2000 码点」的说法一致）。 */
export function codePointLength(text: string): number {
  let count = 0
  for (const _ of text) count += 1
  return count
}

/** 把一行按句末标点切成句子（收尾引号/括号跟着前一句）。 */
function splitSentences(line: string): string[] {
  const chars = Array.from(line)
  const out: string[] = []
  let current = ''
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]!
    current += char
    if (!SENTENCE_END.has(char)) continue
    // 把紧跟的句末标点与收尾字符一起带上（“……”、“。”、“……”）
    while (index + 1 < chars.length) {
      const next = chars[index + 1]!
      if (!SENTENCE_END.has(next) && !SENTENCE_TAIL.has(next)) break
      current += next
      index += 1
    }
    out.push(current)
    current = ''
  }
  if (current) out.push(current)
  return out
}

/** 行内能放下多少码点（含行尾空格；burn.rs 只按空格自动换行，所以这里自己断行）。 */
export const CAPTION_LINE_CODEPOINTS = 16

/** 把一段码点按行宽上限切成若干行：优先在空格后断，找不到空格才硬切。 */
function breakLines(chars: readonly string[], limit = CAPTION_LINE_CODEPOINTS): string[] {
  const lines: string[] = []
  let cursor = 0
  while (cursor < chars.length) {
    const remaining = chars.length - cursor
    if (remaining <= limit) {
      lines.push(chars.slice(cursor).join(''))
      break
    }
    const window = chars.slice(cursor, cursor + limit)
    let cut = window.lastIndexOf(' ')
    cut = cut > 0 ? cut + 1 : limit
    lines.push(chars.slice(cursor, cursor + cut).join(''))
    cursor += cut
  }
  return lines
}

/**
 * 把一段文本按固定规则切成字幕段：
 *   1. 换行与句末标点断句（收尾引号/括号跟着前一句）；
 *   2. 超长句按每段 32 码点硬切（保留全部可见文字与标点）；
 *   3. 每段再按每行 16 码点显式插入换行——固定内核只按 ASCII 空格自动换行，
 *      竖屏/方形上整行中文会被直接裁到画幅外，所以换行必须在文本里。
 */
export function splitCaptionSegments(text: string): string[] {
  const normalized = normalizeCaptionText(text)
  if (!normalized) return []
  const segments: string[] = []
  for (const line of normalized.split('\n')) {
    for (const sentence of splitSentences(line)) {
      const chars = Array.from(sentence)
      if (chars.length === 0) continue
      for (let start = 0; start < chars.length; start += CAPTION_SEGMENT_CODEPOINTS) {
        const piece = chars.slice(start, start + CAPTION_SEGMENT_CODEPOINTS)
        if (piece.length === 0) continue
        const lines = breakLines(piece)
        const segment = lines.join('\n')
        if (segment) segments.push(segment)
      }
    }
  }
  return segments
}

/** 该镜文本最后的段数（用于编辑面板预告条数）。 */
export function captionSegmentCount(text: string): number {
  return splitCaptionSegments(text).length
}

/** 一镜的字幕来源关系。 */
export type CaptionRelation =
  | { state: 'dialogue'; audioNodeId: string; prompt: string }
  /** 这一镜没有台词来源（未分组 / 组里没有音频节点）：草稿从空开始，可手填 */
  | { state: 'none' }
  /** 关系说不清：不预填、不猜，整批带字幕时阻止提交 */
  | { state: 'blocked'; reason: string }

export interface CaptionShotSource {
  videoNodeId: string
  title: string
  relation: CaptionRelation
  /**
   * 关系的完整身份签名（冻结比对用）：分组、成员、图→视频/音频节点、台词原文。
   * 台词或归属在准备期间变了，就要作废这次打开。
   */
  signature: string
}

export interface CaptionLinkSource {
  nodes: CanvasNode[]
  edges: Edge[]
  groups: CanvasGroup[]
}

const NODE_MISSING = '已经不在画布上'
const AMBIGUOUS_GROUP = '同时属于多个分组，无法确定该用哪一段台词'

function nodeTitle(node: CanvasNode): string {
  return node.data.title || node.id
}

/**
 * 逐镜的字幕来源（顺序与传入的 videoNodeIds 一致）。
 *
 * 只读画布数据；与分镜表同一套行规则（`deriveRows`），不另造一套归属判断。
 */
export function collectCaptionSources(
  videoNodeIds: readonly string[],
  source: CaptionLinkSource,
): CaptionShotSource[] {
  const nodeById = new Map(source.nodes.map((node) => [node.id, node]))
  const model = deriveRows({ nodes: source.nodes, edges: source.edges, groups: source.groups })
  const rowByGroup = new Map(model.rows.map((row) => [row.groupId, row]))
  const skippedByGroup = new Map(model.skipped.map((item) => [item.groupId, item.reason]))
  const claimingGroups = new Map<string, CanvasGroup[]>()
  for (const group of source.groups) {
    for (const id of new Set(group.memberIds)) {
      const list = claimingGroups.get(id)
      if (!list) claimingGroups.set(id, [group])
      else list.push(group)
    }
  }

  return videoNodeIds.map((videoNodeId) => {
    const node = nodeById.get(videoNodeId)
    if (!node || node.data.kind !== 'video') {
      return {
        videoNodeId,
        title: node ? nodeTitle(node) : videoNodeId,
        relation: { state: 'blocked', reason: `「${node ? nodeTitle(node) : videoNodeId}」${NODE_MISSING}` },
        signature: `blocked|missing:${videoNodeId}`,
      }
    }
    const title = nodeTitle(node)
    const groups = claimingGroups.get(videoNodeId) ?? []

    if (groups.length === 0) {
      return { videoNodeId, title, relation: { state: 'none' }, signature: `none|video:${videoNodeId}` }
    }
    if (groups.length > 1) {
      return {
        videoNodeId,
        title,
        relation: { state: 'blocked', reason: `「${title}」${AMBIGUOUS_GROUP}` },
        signature: `blocked|ambiguous:${videoNodeId}`,
      }
    }

    const group = groups[0]!
    const row = rowByGroup.get(group.id)
    if (row && row.videoNodeId !== videoNodeId) {
      // 行是同一分组派生的，但视频节点不是这一镜：不把别处的台词填进来
      return {
        videoNodeId,
        title,
        relation: { state: 'blocked', reason: `「${title}」分镜行对应的不是这一镜的视频` },
        signature: `blocked|mismatch:${videoNodeId}|row:${row.videoNodeId}`,
      }
    }
    if (!row) {
      const reason = skippedByGroup.get(group.id) ?? '分镜关系不完整'
      return {
        videoNodeId,
        title,
        relation: { state: 'blocked', reason: `「${title}」${reason}` },
        signature: `blocked|group:${group.id}|${reason}`,
      }
    }
    // 图 → 视频这条必要连线的身份也是来源：被改接、换边、删边都要作废这次打开
    const bridgeEdges = source.edges
      .filter((edge) => edge.source === row.imageNodeId && edge.target === videoNodeId)
      .map((edge) => `${edge.id}:${edge.source}>${edge.target}`)
      .sort()
      .join(',')
    const members = [...new Set(group.memberIds)].sort().join(',')
    if (!row.audioNodeId) {
      return {
        videoNodeId,
        title,
        relation: { state: 'none' },
        signature: `none|group:${group.id}|members:${members}|edges:${bridgeEdges}`,
      }
    }
    const prompt = row.audioPrompt
    return {
      videoNodeId,
      title,
      relation: { state: 'dialogue', audioNodeId: row.audioNodeId, prompt },
      signature: `dialogue|group:${group.id}|members:${members}|image:${row.imageNodeId}|audio:${row.audioNodeId}|edges:${bridgeEdges}|text:${prompt}`,
    }
  })
}

export type CaptionDrafts = Record<string, string>

/**
 * 派生草稿与用户草稿合并。
 *
 * - `dirty` 里的 id 永远保留用户那一份（自动派生不覆盖正在编辑的文本）；
 * - 其余 id 跟随来源（有台词就用当前台词，没有就空串）；
 * - 不在本次来源里的 id **不删除**：按 video 节点 id 留着，重排/移除再勾回来还是原来那份。
 */
export function mergeCaptionDrafts(
  sources: readonly CaptionShotSource[],
  previous: CaptionDrafts,
  dirty: ReadonlySet<string>,
): CaptionDrafts {
  const next: CaptionDrafts = { ...previous }
  for (const source of sources) {
    if (dirty.has(source.videoNodeId)) continue
    next[source.videoNodeId] = source.relation.state === 'dialogue' ? source.relation.prompt : ''
  }
  return next
}

export interface CaptionPlanPreview {
  /** 每一镜的段数（与传入 sources 顺序一致） */
  perShot: number[]
  total: number
  /** 有文本的镜数 */
  nonEmptyShots: number
}

/** 编辑面板的预告：逐镜段数与总段数（纯函数，不校验上限）。 */
export function previewCaptionSegments(
  sources: readonly CaptionShotSource[],
  drafts: CaptionDrafts,
): CaptionPlanPreview {
  const perShot = sources.map((source) => captionSegmentCount(drafts[source.videoNodeId] ?? ''))
  const total = perShot.reduce((sum, value) => sum + value, 0)
  const nonEmptyShots = perShot.filter((value) => value > 0).length
  return { perShot, total, nonEmptyShots }
}

export type CaptionPlanResult =
  | { ok: true; plan: CaptionImportPlan; segments: number; perShot: number[] }
  | { ok: false; message: string }

/**
 * 把「逐镜草稿」冻成可传输的字幕计划。
 *
 * 顺序完全按 sources（用户的排序）；每镜文本在这里切段，桥接只按真实帧数落时间。
 * 任何一镜关系说不清、文本超限、段数超限或整批全空都**整批不成立**，
 * 绝不用"少带几段"掩盖。
 */
export function buildCaptionPlan(
  sources: readonly CaptionShotSource[],
  drafts: CaptionDrafts,
): CaptionPlanResult {
  if (sources.length === 0) return { ok: false, message: '还没有选中任何镜头' }

  const blocked = sources.filter((source) => source.relation.state === 'blocked')
  if (blocked.length > 0) {
    const reasons = blocked
      .map((source) => (source.relation.state === 'blocked' ? source.relation.reason : ''))
      .join('；')
    return { ok: false, message: `${reasons}。整批没有送出：处理这些字幕来源，或关掉「同时带入分镜字幕」再试` }
  }

  const clips: CaptionImportPlan['clips'] = []
  const perShot: number[] = []
  let segments = 0
  for (let index = 0; index < sources.length; index += 1) {
    const source = sources[index]!
    const text = drafts[source.videoNodeId] ?? ''
    const length = codePointLength(normalizeCaptionText(text))
    if (length > MAX_CAPTION_CODEPOINTS) {
      return {
        ok: false,
        message: `「${source.title}」的字幕有 ${length} 个码点，超过每镜 ${MAX_CAPTION_CODEPOINTS} 的上限：请删减后再送（原文不会被截断）`,
      }
    }
    const shotSegments = splitCaptionSegments(text)
    segments += shotSegments.length
    perShot.push(shotSegments.length)
    clips.push({ video: index, segments: shotSegments })
  }

  const nonEmpty = perShot.filter((value) => value > 0).length
  if (nonEmpty === 0) {
    return { ok: false, message: '字幕已开启，但所有镜头都没有文本：至少给一镜写字幕，或关掉「同时带入分镜字幕」' }
  }
  if (segments > MAX_CAPTION_SEGMENTS) {
    return {
      ok: false,
      message: `字幕共 ${segments} 段，超过一次最多 ${MAX_CAPTION_SEGMENTS} 段的上限：请合并或缩短台词后再送`,
    }
  }
  return { ok: true, plan: { clips }, segments, perShot }
}
