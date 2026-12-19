/**
 * 分镜成片「同时带入配音」：关系判定、计划冻结、整批取素材。
 *
 * 与 `videoAssembly.ts` 的分工：
 *   - `videoAssembly` 只管画布上的视频候选、顺序、以及**视频**的整批取回（原功能不动）；
 *   - 这里只负责「每个已选镜头对应哪一段配音」以及把视频+配音一起取回来的那份计划。
 *
 * 三条硬规则（R11 设计）：
 *   1. 关系必须来自明确舱位：`group.memberIds` + 分镜表同一套行规则（1 图 + 最多 1 视频
 *      + 最多 1 音频 + 图→视频连线）。说不清（多组、多音频、缺连线、成员缺失、非媒体节点）
 *      一律 blocked —— 让用户自己处理，绝不猜一段声音塞进去。
 *   2. 组里确实没有音频才是 none：这种镜头仍然可以视频成片，只是说明「本次仅视频」。
 *   3. 计划里只有**索引与展示名**（视频位/音频位），绝不带 token、URL 或函数：
 *      它要穿过 session → Host → iframe 桥接，能被伪造，所以两侧都要严格校验。
 */
import type { Edge } from '@xyflow/react'

import { audioStatusLabel, deriveRows } from '@/canvas/storyboard-table/rows'
import type { CanvasGroup, CanvasNode } from '@/store/canvas'
import { isAudioMime, mediaKindOf, normalizeMime } from '@/studios/media/files'
import type { DubbedClipRef, DubbedImportPlan, StudioSeed } from '@/studios/types'

import {
  MAX_ASSEMBLY_FILE_BYTES,
  MAX_ASSEMBLY_BATCH_BYTES,
  MAX_ASSEMBLY_SEGMENTS,
  isAssemblyUsable,
  segmentFileName,
  type AssemblyLoadDeps,
  type AssemblyPick,
} from './videoAssembly'

/** 一次成片最多带 12 段配音（每镜最多 1 段）。 */
export const MAX_DUBBED_AUDIO = 12
/** 整批最多 24 个 seed：12 段视频 + 12 段配音。 */
export const MAX_DUBBED_SEEDS = MAX_ASSEMBLY_SEGMENTS + MAX_DUBBED_AUDIO

/** 一个已选镜头的配音关系。 */
export type DubbedAudioRelation =
  | {
      state: 'ready'
      audioNodeId: string
      audioAssetId: string
      audioTitle: string
    }
  /** 这一镜确实没有配音（未分组，或组里没有音频节点）：仍可视频成片 */
  | { state: 'none' }
  /** 有关联但说不清/不可用：必须明示，并阻止本次带配音提交 */
  | { state: 'blocked'; reason: string }

export interface DubbedShotLink {
  videoNodeId: string
  title: string
  relation: DubbedAudioRelation
  /**
   * 关系的完整身份签名（冻结快照比对用）。
   *
   * 只签「视频 + 音频节点」不够：把视频换成**另一个合法分组**（同样的音频也可能被
   * 另一个组以不同成员/连线认领）时，声音归属其实已经变了。所以签名里带上
   * 分组 id、完整成员表（排序后）与 image→video 这条必要连线的身份；
   * 未分组 / 说不清也各有稳定的签名。
   */
  signature: string
}

export interface DubbedLinkSource {
  nodes: CanvasNode[]
  edges: Edge[]
  groups: CanvasGroup[]
}

const NODE_MISSING = '已经不在画布上'
const AMBIGUOUS_GROUP = '同时属于多个分组，无法确定该用哪一段配音'

function nodeTitle(node: CanvasNode): string {
  return node.data.title || node.id
}

/**
 * 逐镜头的配音关系（顺序与传入的 videoNodeIds 一致）。
 *
 * 只读画布数据，不改节点、不取素材、不发请求。
 */
export function collectDubbedLinks(
  videoNodeIds: readonly string[],
  source: DubbedLinkSource,
): DubbedShotLink[] {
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

  const signatureOfGroup = (group: CanvasGroup, imageNodeId: string, audioNodeId?: string): string => {
    const members = [...new Set(group.memberIds)].sort().join(',')
    const base = `group:${group.id}|members:${members}|image:${imageNodeId}`
    return audioNodeId ? `${base}|audio:${audioNodeId}` : base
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
      return { videoNodeId, title, relation: { state: 'none' }, signature: `none|ungrouped:${videoNodeId}` }
    }

    if (groups.length > 1) {
      const names = groups.map((group) => (group.name ?? '').trim() || group.id).join('、')
      return {
        videoNodeId,
        title,
        relation: {
          state: 'blocked',
          reason: `「${title}」${AMBIGUOUS_GROUP}（${names}）`,
        },
        signature: `blocked|ambiguous:${videoNodeId}`,
      }
    }

    const group = groups[0]!
    const skipped = skippedByGroup.get(group.id)
    if (skipped) {
      return {
        videoNodeId,
        title,
        relation: { state: 'blocked', reason: `「${title}」所在分组不按镜头处理：${skipped}` },
        signature: `blocked|skipped:${group.id}:${videoNodeId}`,
      }
    }
    const row = rowByGroup.get(group.id)
    if (!row || row.videoNodeId !== videoNodeId) {
      return {
        videoNodeId,
        title,
        relation: {
          state: 'blocked',
          reason: `「${title}」所在分组确定不了它自己的镜头位置（成员不是「1 图 + 1 视频」）`,
        },
        signature: `blocked|norow:${group.id}:${videoNodeId}`,
      }
    }
    if (!row.audioNodeId) {
      return {
        videoNodeId,
        title,
        relation: { state: 'none' },
        signature: `none|${signatureOfGroup(group, row.imageNodeId)}`,
      }
    }

    const audioNode = nodeById.get(row.audioNodeId)
    // 展示名用音频节点自己的标题（用户命名的那段台词），没有才退回节点 id
    const audioName = audioNode?.data.title || row.audioNodeId
    const status = row.audioStatus ?? 'idle'
    const hasAsset = typeof row.audioAssetId === 'string' && row.audioAssetId.length > 0
    // taskId 非空 = 这一镜的配音还在跑（或排队）：即使节点上留着旧产物也不拿它冒充就绪
    if (row.audioTaskId) {
      return {
        videoNodeId,
        title,
        relation: {
          state: 'blocked',
          reason: `「${audioName}」的配音还在执行中（任务 ${row.audioTaskId}）：等它结束或先关掉总开关`,
        },
        signature: `blocked|task:${group.id}:${videoNodeId}`,
      }
    }
    if (!isAssemblyUsable(status, row.audioAssetId)) {
      return {
        videoNodeId,
        title,
        relation: {
          state: 'blocked',
          reason: `「${audioName}」的配音${audioStatusLabel(status, hasAsset)}：先等它完成，或先关掉总开关`,
        },
        signature: `blocked|notready:${group.id}:${videoNodeId}`,
      }
    }
    return {
      videoNodeId,
      title,
      relation: {
        state: 'ready',
        audioNodeId: row.audioNodeId,
        audioAssetId: row.audioAssetId!,
        audioTitle: audioName,
      },
      signature: `ready|video:${videoNodeId}|${signatureOfGroup(group, row.imageNodeId, row.audioNodeId)}`,
    }
  })
}

/** 冻结下来的一整套计划：视频段、配音段，以及两侧对不上的地方都在这里定死。 */
export interface DubbedAssemblyPlan {
  videos: AssemblyPick[]
  audios: AssemblyPick[]
  plan: DubbedImportPlan
}

export type DubbedPlanResult =
  | { ok: true; value: DubbedAssemblyPlan }
  | { ok: false; message: string }

function titlesOf(picks: readonly { title: string }[]): string {
  return picks.map((pick) => `「${pick.title}」`).join('、')
}

/**
 * 把「已选视频 + 逐镜关系」冻成一份可传输的计划。
 *
 * 规则：
 *   - 顺序完全按 picks（用户的排序），link 只按 videoNodeId 取，绝不按下标对齐；
 *   - 同一个 asset 出现在多个镜头里是合法的：每段都留，各自的配音也各自留；
 *   - 任何一段 blocked 就整批不成立（配音计划不能带一个说不清的镜头）。
 */
export function buildDubbedPlan(
  picks: readonly AssemblyPick[],
  links: readonly DubbedShotLink[],
): DubbedPlanResult {
  const byVideoNodeId = new Map(links.map((link) => [link.videoNodeId, link]))
  const blocked: string[] = []
  const resolved: { pick: AssemblyPick; audio: AssemblyPick | null }[] = []

  for (const pick of picks) {
    const link = byVideoNodeId.get(pick.nodeId)
    if (!link) {
      blocked.push(`「${pick.title}」找不到对应的分镜关系`)
      continue
    }
    if (link.relation.state === 'blocked') {
      const reason = link.relation.reason
      // 失败文案必须点得到用户实际选中的那一镜（pick.title），而不是只有内部节点名
      blocked.push(reason.includes(`「${pick.title}」`) ? reason : `「${pick.title}」：${reason}`)
      continue
    }
    if (link.relation.state === 'none') {
      resolved.push({ pick, audio: null })
      continue
    }
    resolved.push({
      pick,
      audio: {
        nodeId: link.relation.audioNodeId,
        assetId: link.relation.audioAssetId,
        title: link.relation.audioTitle || link.relation.audioNodeId,
      },
    })
  }

  if (blocked.length > 0) {
    return { ok: false, message: `${blocked.join('；')}。整批没有送出：处理这些配音，或关掉「同时带入分镜配音」再试` }
  }

  const videos = resolved.map((item) => item.pick)
  const audios = resolved
    .map((item) => item.audio)
    .filter((audio): audio is AssemblyPick => audio !== null)
  if (videos.length > MAX_ASSEMBLY_SEGMENTS) {
    return { ok: false, message: `一次最多 ${MAX_ASSEMBLY_SEGMENTS} 段视频，当前选了 ${videos.length} 段` }
  }
  if (audios.length > MAX_DUBBED_AUDIO) {
    return { ok: false, message: `一次最多 ${MAX_DUBBED_AUDIO} 段配音，当前带了 ${audios.length} 段` }
  }

  // 视频位 0..N-1，配音位从 N 开始 —— 与整批 seeds 的实际顺序一致
  const firstAudioIndex = videos.length
  let nextAudio = 0
  const clips: DubbedClipRef[] = resolved.map((item, index) => {
    if (!item.audio) return { video: index, label: item.pick.title }
    const audioIndex = firstAudioIndex + nextAudio
    nextAudio += 1
    return { video: index, audio: audioIndex, label: item.pick.title }
  })

  return { ok: true, value: { videos, audios, plan: { clips } } }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 计划与素材位是否自洽（计划可能来自被篡改的 session/props，不能直接信）。 */
function checkPlanMatches(plan: DubbedImportPlan, videoCount: number, audioCount: number): string | null {
  const clips = plan?.clips
  if (!Array.isArray(clips) || clips.length !== videoCount) return '配音计划与视频段数量对不上'
  const usedAudio = new Set<number>()
  for (let index = 0; index < clips.length; index += 1) {
    const clip = clips[index]
    if (!clip || clip.video !== index) return '配音计划里的视频顺序与所选镜头不一致'
    if (clip.audio === undefined) continue
    if (!Number.isInteger(clip.audio)) return '配音计划里的音频位不是整数'
    if (clip.audio < videoCount || clip.audio >= videoCount + audioCount) return '配音计划引用了不存在的配音素材'
    if (usedAudio.has(clip.audio)) return '配音计划里同一段配音被用了两次'
    usedAudio.add(clip.audio)
  }
  if (usedAudio.size !== audioCount) return '配音计划漏掉了一部分配音素材'
  return null
}

export type DubbedSeedsResult =
  | { ok: true; seeds: StudioSeed[]; plan: DubbedImportPlan }
  | { ok: false; message: string }

function failDubbed(message: string): DubbedSeedsResult {
  return { ok: false, message }
}

/**
 * 整批取回视频 + 配音。
 *
 * 顺序固定：本地数量/计划闸门 → 归属校验 → 逐项取 Blob（先视频后音频）。
 * 每次 await 之后都回调 `checkAlive`；任一失败整批作废，不交半批、不打开剪辑台。
 */
export async function loadDubbedSeeds(
  input: DubbedAssemblyPlan,
  deps: AssemblyLoadDeps,
): Promise<DubbedSeedsResult> {
  const videos = input.videos ?? []
  const audios = input.audios ?? []
  if (videos.length === 0) return failDubbed('先选中至少 1 段已就绪的视频镜头')
  if (videos.length > MAX_ASSEMBLY_SEGMENTS) {
    return failDubbed(`一次最多 ${MAX_ASSEMBLY_SEGMENTS} 段视频，当前选了 ${videos.length} 段`)
  }
  if (audios.length > MAX_DUBBED_AUDIO) {
    return failDubbed(`一次最多 ${MAX_DUBBED_AUDIO} 段配音，当前带了 ${audios.length} 段`)
  }
  if (videos.length + audios.length > MAX_DUBBED_SEEDS) {
    return failDubbed(`整批最多 ${MAX_DUBBED_SEEDS} 个素材（视频＋配音），当前是 ${videos.length + audios.length} 个`)
  }
  const planProblem = checkPlanMatches(input.plan, videos.length, audios.length)
  if (planProblem) return failDubbed(`${planProblem}：没有打开剪辑台`)

  const staleBeforeValidate = deps.checkAlive()
  if (staleBeforeValidate) return failDubbed(staleBeforeValidate)

  const uniqueAssetIds = [...new Set([...videos, ...audios].map((pick) => pick.assetId))]
  let owned: { id: string; kind: string }[]
  try {
    owned = await deps.validateAssets(uniqueAssetIds)
  } catch (error) {
    return failDubbed(`无法确认素材归属：${describeError(error)}`)
  }

  const staleAfterValidate = deps.checkAlive()
  if (staleAfterValidate) return failDubbed(staleAfterValidate)

  const byAssetId = new Map((owned ?? []).map((asset) => [asset.id, asset]))
  const missingVideos = videos.filter((pick) => !byAssetId.has(pick.assetId))
  if (missingVideos.length > 0) {
    return failDubbed(`这些镜头的素材已失效或不属于当前账号，未打开剪辑台：${titlesOf(missingVideos)}`)
  }
  const missingAudios = audios.filter((pick) => !byAssetId.has(pick.assetId))
  if (missingAudios.length > 0) {
    return failDubbed(`这些配音的素材已失效或不属于当前账号，未打开剪辑台：${titlesOf(missingAudios)}`)
  }
  const wrongVideoKind = videos.filter((pick) => byAssetId.get(pick.assetId)?.kind !== 'video')
  if (wrongVideoKind.length > 0) {
    return failDubbed(`这些镜头指向的不是视频素材，未打开剪辑台：${titlesOf(wrongVideoKind)}`)
  }
  const wrongAudioKind = audios.filter((pick) => byAssetId.get(pick.assetId)?.kind !== 'audio')
  if (wrongAudioKind.length > 0) {
    return failDubbed(`这些配音指向的不是音频素材，未打开剪辑台：${titlesOf(wrongAudioKind)}`)
  }

  const seeds: StudioSeed[] = []
  let totalBytes = 0

  const loadOne = async (
    pick: AssemblyPick,
    index: number,
    want: 'video' | 'audio',
  ): Promise<{ ok: false; message: string } | { ok: true; size: number }> => {
    const staleBeforeFetch = deps.checkAlive()
    if (staleBeforeFetch) return { ok: false, message: staleBeforeFetch }

    let loaded: { blob: Blob; mime: string; name: string }
    try {
      loaded = await deps.fetchAssetBlobData(pick.assetId)
    } catch (error) {
      return { ok: false, message: `取回「${pick.title}」失败：${describeError(error)}` }
    }

    const staleAfterFetch = deps.checkAlive()
    if (staleAfterFetch) return { ok: false, message: staleAfterFetch }

    const mime = normalizeMime(loaded.mime || loaded.blob?.type)
    const isRightKind = want === 'video' ? mediaKindOf(mime) === 'video' : isAudioMime(mime)
    if (!isRightKind) {
      return {
        ok: false,
        message:
          want === 'video'
            ? `「${pick.title}」取回来的不是视频（${mime || '未知类型'}），未打开剪辑台`
            : `「${pick.title}」取回来的不是音频（${mime || '未知类型'}），未打开剪辑台`,
      }
    }
    const size = loaded.blob?.size ?? 0
    if (size === 0) return { ok: false, message: `「${pick.title}」取回的是空文件，未打开剪辑台` }
    if (size > MAX_ASSEMBLY_FILE_BYTES) {
      return {
        ok: false,
        message: `「${pick.title}」${Math.round(size / 1024 / 1024)}MiB 超过单文件上限 ${Math.round(
          MAX_ASSEMBLY_FILE_BYTES / 1024 / 1024,
        )}MiB，未打开剪辑台`,
      }
    }
    seeds.push({
      file: { blob: loaded.blob, name: segmentFileName(index, pick.title, mime), type: mime },
      sourceAssetId: pick.assetId,
    })
    return { ok: true, size }
  }

  for (let index = 0; index < videos.length; index += 1) {
    const loaded = await loadOne(videos[index]!, index, 'video')
    if (!loaded.ok) return failDubbed(loaded.message)
    totalBytes += loaded.size
    if (totalBytes > MAX_ASSEMBLY_BATCH_BYTES) {
      return failDubbed(
        `整批素材 ${Math.round(totalBytes / 1024 / 1024)}MiB 超过上限 1.5GiB，未打开剪辑台`,
      )
    }
  }
  for (let index = 0; index < audios.length; index += 1) {
    const loaded = await loadOne(audios[index]!, index, 'audio')
    if (!loaded.ok) return failDubbed(loaded.message)
    totalBytes += loaded.size
    if (totalBytes > MAX_ASSEMBLY_BATCH_BYTES) {
      return failDubbed(
        `整批素材 ${Math.round(totalBytes / 1024 / 1024)}MiB 超过上限 1.5GiB，未打开剪辑台`,
      )
    }
  }

  return { ok: true, seeds, plan: { clips: input.plan.clips.map((clip) => ({ ...clip })) } }
}
