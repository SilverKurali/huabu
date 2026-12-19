import type { Edge } from '@xyflow/react'

import { textLength } from '@/canvas/storyboard/planner'
import { deriveRows } from '@/canvas/storyboard-table/rows'
import type { CanvasGroup, CanvasNode } from '@/store/canvas'
import { PARAM_PROMPT_MAX, PARAM_REFS_MAX } from '@/store/graphCodec'

/**
 * 导演台「一键归一」的**纯**计算层（R21 契约 §3 / §4）。
 *
 * 这里只回答一个问题：按当前画布的镜头结构，把用户点的那个修复动作落成
 * 「改哪些节点、每个节点改成什么」。它不读 store、不发请求、不生成、不扣费，
 * 也不改任何入参——同样的输入永远得到同样的输出，所以面板可以先把结果列成
 * 逐条计划让用户确认，确认后才交给 store 的 `applyFixes` 一次写回（一条撤销）。
 *
 * 上限一律 import：`PARAM_PROMPT_MAX`、`PARAM_REFS_MAX` 各自只有一处事实源。
 * 这里再抄一份必然漂移，最后的表现是「面板显示还能写 500 字、应用时却被拦下」
 * 这种自相矛盾。
 */

/**
 * 统一设定标记（契约 §3）。
 *
 * 体检层的 `missing_context` 也用它判定，两边共用这一个字面量：各写一份
 * `includes` 迟早会一处改、一处漏，表现就是「面板说缺统一设定，补完却还说缺」。
 * 剧本里的 `【角色：X】` 是另一种标记，两者互不干扰。
 */
export const CONTEXT_MARK = '【统一设定】'

/** 提示词里是否已经有统一设定段。逐字匹配，不做模糊或去空格匹配。 */
export function hasContextMark(prompt: string): boolean {
  return prompt.includes(CONTEXT_MARK)
}

/** 四个修复动作。界面一个按钮各对应一个 */
export type FixKind = 'fill_motion' | 'fill_context' | 'unify_voice' | 'unify_refs'

export interface FixRequest {
  kind: FixKind
  /** fill_context 用的统一设定正文（trim 后为空则该项不可用） */
  context?: string
  /** unify_voice 用的音色 id */
  voice?: string
  /** unify_refs 用的参考图 id 列表（0..3） */
  refAssetIds?: readonly string[]
}

export interface FixChange {
  nodeId: string
  title: string
  /** 只含真正变化的键 */
  patch: { prompt?: string; voice?: string; refAssetIds?: string[] }
  /** 一句话说明这次改了什么，给预览用 */
  note: string
}

export type FixResult =
  | { ok: true; changes: FixChange[]; skipped: SkippedFix[] }
  | { ok: false; reason: string }

/** 被跳过的一个节点：为什么没改它。契约 §4 的内联结构，抽出来只为少写两遍 */
interface SkippedFix {
  nodeId: string
  title: string
  reason: string
}

/** 修复的输入就是画布的已保存结构；与 `deriveRows` 的入参同一份 */
interface FixInput {
  nodes: readonly CanvasNode[]
  edges: readonly Edge[]
  groups: readonly CanvasGroup[]
}

/**
 * 契约 §4 逐字对齐的跳过原因。
 *
 * 这三条是**对外文案**：界面直接显示、测试逐字断言，所以不做「更顺口」的改写。
 */
const REASON_MOTION_KEPT = '已有运动描述，未覆盖'
const REASON_VOICE_SAME = '音色已经是这个'

/** 契约只要求「reason 说明会超上限」，这三条文案由这一层给，带真实数字便于排查 */
const REASON_CONTEXT_EMPTY = '统一设定是空的，先写一句再统一'
const REASON_CONTEXT_PRESENT = '提示词里已经有统一设定，未重复追加'
const REASON_VOICE_EMPTY = '还没有选音色，先选一个再统一'
const REASON_REFS_SAME = '参考图已经一致，未重复写入'

const reasonContextTooLong = (next: number) =>
  `追加后会到 ${next} 字，超过 ${PARAM_PROMPT_MAX} 字上限（按码点计），未写入`

const reasonTooManyRefs = (given: number) =>
  `一次最多统一成 ${PARAM_REFS_MAX} 张参考图，现在给了 ${given} 张，未写入任何节点`

const textOf = (value: string | undefined): string => value ?? ''

/**
 * 节点标题：面板预览里显示的锚点。空标题退回节点 id——留一个空白行
 * 用户根本认不出要改的是哪个节点，宁可显示 id。
 */
function titleOf(node: CanvasNode): string {
  return node.data.title.trim() || node.id
}

/**
 * 镜头内的节点 id，按 `deriveRows` 的镜头顺序（y → x → id）展开。
 *
 * 为什么不自己扒 `group.memberIds`：镜头认定规则（恰好 1 图、最多 1 视频、
 * 图片与视频之间真的有连线、成员不能被两个分组共同认领……）已经在
 * `storyboard-table/rows.ts` 里冻结成一套。这里再写一套就等于允许两个页面
 * 对「什么算一个镜头」给出不同答案——体检说三镜、修复却改了四镜。
 *
 * `deriveRows` 只接受可变数组，这里复制一份：既满足类型，也保证入参不被改。
 */
function shotNodeIds(input: FixInput): {
  images: string[]
  videos: string[]
  audios: string[]
} {
  const model = deriveRows({
    nodes: [...input.nodes],
    edges: [...input.edges],
    groups: [...input.groups],
  })
  const images: string[] = []
  const videos: string[] = []
  const audios: string[] = []
  for (const row of model.rows) {
    images.push(row.imageNodeId)
    if (row.videoNodeId !== null) videos.push(row.videoNodeId)
    if (row.audioNodeId !== null) audios.push(row.audioNodeId)
  }
  return { images, videos, audios }
}

/**
 * 补运动描述：默认值改为空串后不再自动填充——运动描述是用户唯一的运镜表达，
 * AI 代填一句通用运镜（曾经是"镜头缓慢推进"）会盖掉用户意图，且已花额度不退。
 * 改为全部 skip，提示用户自己写或让 AI 根据画面内容生成。
 */
function planFillMotion(
  nodeById: Map<string, CanvasNode>,
  videoIds: readonly string[],
): FixResult {
  const skipped: SkippedFix[] = []
  for (const id of videoIds) {
    const node = nodeById.get(id)
    if (!node) continue
    const title = titleOf(node)
    if (textOf(node.data.prompt).trim() !== '') {
      skipped.push({ nodeId: id, title, reason: REASON_MOTION_KEPT })
      continue
    }
    skipped.push({ nodeId: id, title, reason: '运镜描述为空，请手动填写或让 AI 根据画面内容生成' })
  }
  return { ok: true, changes: [], skipped }
}

/**
 * 补统一设定：只在提示词里还没有标记时追加。
 *
 * 长度按**码点**核对（`textLength`），与服务端 Python `len()` 同一口径：
 * `String.length` 会把一个 emoji 算 2，4000 个 emoji 的设定会被前端提前拦下，
 * 而服务端明明放行——用户看到的就是「体检说超限，服务端又能跑」，纯属自伤。
 * 超限的节点进 `skipped` 而**不**截断：截断后的统一设定会缺半句设定，
 * 比没有更难排查；而且用户以为已生效，生成出来才发现角色对不上。
 */
function planFillContext(
  nodeById: Map<string, CanvasNode>,
  imageIds: readonly string[],
  rawContext: string | undefined,
): FixResult {
  // 空设定先整体拦下：给每个镜头追加一个空标题段只会污染全部提示词
  const context = (rawContext ?? '').trim()
  if (context === '') return { ok: false, reason: REASON_CONTEXT_EMPTY }

  const changes: FixChange[] = []
  const skipped: SkippedFix[] = []
  for (const id of imageIds) {
    const node = nodeById.get(id)
    if (!node) continue
    const title = titleOf(node)
    const prompt = textOf(node.data.prompt)
    // 幂等锚点：标记在就认为已经统一过。同一段设定应用两次，第二次全进 skipped
    if (hasContextMark(prompt)) {
      skipped.push({ nodeId: id, title, reason: REASON_CONTEXT_PRESENT })
      continue
    }
    // 契约 §4 的追加串逐字落地：两个换行把统一设定与原有提示词隔成两段
    const next = `${prompt}\n\n${CONTEXT_MARK}\n${context}`
    const nextLength = textLength(next)
    if (nextLength > PARAM_PROMPT_MAX) {
      skipped.push({ nodeId: id, title, reason: reasonContextTooLong(nextLength) })
      continue
    }
    changes.push({
      nodeId: id,
      title,
      patch: { prompt: next },
      note: `追加统一设定（${textLength(context)} 字）`,
    })
  }
  return { ok: true, changes, skipped }
}

/**
 * 统一音色：只改音频节点。
 *
 * 台词一个字都不碰——那是用户写的内容，音色只是"怎么念"。已经等于目标音色的
 * 进 `skipped`，`patch` 里也就不需要出现 `voice`（契约：只含真正变化的键）。
 * `voice` 为空整体失败而不是"给个默认音色"：音色决定这条配音听起来是谁，
 * 猜一个等于替用户选了角色，扣费之后再改还得重新生成。
 */
function planUnifyVoice(
  nodeById: Map<string, CanvasNode>,
  audioIds: readonly string[],
  rawVoice: string | undefined,
): FixResult {
  const voice = (rawVoice ?? '').trim()
  if (voice === '') return { ok: false, reason: REASON_VOICE_EMPTY }

  const changes: FixChange[] = []
  const skipped: SkippedFix[] = []
  for (const id of audioIds) {
    const node = nodeById.get(id)
    if (!node) continue
    const title = titleOf(node)
    if (textOf(node.data.voice).trim() === voice) {
      skipped.push({ nodeId: id, title, reason: REASON_VOICE_SAME })
      continue
    }
    changes.push({
      nodeId: id,
      title,
      patch: { voice },
      note: `音色统一为 ${voice}`,
    })
  }
  return { ok: true, changes, skipped }
}

/**
 * 「完全一致」= 同序 + 同内容。
 *
 * 顺序敏感是有意的：参考图顺序决定上游 i2i 里每张图扮演的角色（谁当人脸、
 * 谁当服装），`['a','b']` 与 `['b','a']` 生成出来是两个结果。所以顺序不同
 * 就是**不一致**，要写——把它当成"已经一致"才是真的骗人。
 */
function sameRefs(current: readonly string[], target: readonly string[]): boolean {
  return current.length === target.length && current.every((id, i) => id === target[i])
}

/**
 * 统一参考图：只改**镜头内**的图片节点。
 *
 * 只算镜头内：未成组的图片是靠连线直接跑的单点，它可能有自己一套"角色图 +
 * 风格图"；把它们一起统一，等于用户点了一次按钮就改掉画布上所有图片，
 * 而预览里他只看得到镜头那几张。
 *
 * 为什么超过 3 张**整体失败**而不是挑前 3 张：`refAssetIds` 是用户挑的，
 * 静默裁剪的结果是「我明明选了 5 张，生成出来用了另外 3 张」，而且扣过费、
 * 只能重新生成才能发现。失败时把「给了几张、上限几张」说清，决定权交回面板。
 * 也不去重/不排序：目标是什么就写什么，用户看到的计划才和落盘一致。
 */
function planUnifyRefs(
  nodeById: Map<string, CanvasNode>,
  imageIds: readonly string[],
  rawRefs: readonly string[] | undefined,
): FixResult {
  const target = [...(rawRefs ?? [])]
  if (target.length > PARAM_REFS_MAX) {
    return { ok: false, reason: reasonTooManyRefs(target.length) }
  }

  const changes: FixChange[] = []
  const skipped: SkippedFix[] = []
  for (const id of imageIds) {
    const node = nodeById.get(id)
    if (!node) continue
    const title = titleOf(node)
    const current = node.data.refAssetIds ?? []
    if (sameRefs(current, target)) {
      skipped.push({ nodeId: id, title, reason: REASON_REFS_SAME })
      continue
    }
    changes.push({
      nodeId: id,
      title,
      patch: { refAssetIds: [...target] },
      note: target.length === 0 ? '清空参考图' : `参考图统一为 ${target.length} 张`,
    })
  }
  return { ok: true, changes, skipped }
}

/**
 * 按动作算出「改哪些节点、改成什么」。
 *
 * 返回的 `changes` 每一项 `patch` 都非空（四个分支都是"确实要变"才 push），
 * 所以不会再出现"计划里列了一条、应用时什么都没改"的空条目。
 * 全部进 `skipped` 且没有变化时返回 `{ ok: true, changes: [] }`：那只是
 * "没什么可改"，不是错误——报错会让用户以为画布坏了。
 */
export function planFixes(input: FixInput, request: FixRequest): FixResult {
  const { images, videos, audios } = shotNodeIds(input)
  const nodeById = new Map(input.nodes.map((node) => [node.id, node]))
  switch (request.kind) {
    case 'fill_motion':
      return planFillMotion(nodeById, videos)
    case 'fill_context':
      return planFillContext(nodeById, images, request.context)
    case 'unify_voice':
      return planUnifyVoice(nodeById, audios, request.voice)
    case 'unify_refs':
      return planUnifyRefs(nodeById, images, request.refAssetIds)
  }
}
