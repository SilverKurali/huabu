import type { Edge } from '@xyflow/react'

import { deriveRows } from '@/canvas/storyboard-table/rows'
import type { SkippedStoryboardGroup, StoryboardTableRow } from '@/canvas/storyboard-table/rows'
import type { CanvasGroup, CanvasNode } from '@/store/canvas'

import { continuityFindings } from './continuity'
import { CONTEXT_MARK, hasContextMark } from './fixes'

/**
 * 导演台「体检层」（R21 契约 §2）。
 *
 * 这里只回答一个问题：这张画布现在**拿去生成，哪里一定会出问题**。
 * 所以它是纯函数：不读 store、不发请求、不生成、不扣费，也不改入参 ——
 * 同一份输入永远得到同一份报告，面板可以随时重算，用户不必担心"看一眼就变了"。
 *
 * 镜头认定一律走 `storyboard-table/rows.ts` 的 `deriveRows`，绝不在这里另写一套派生规则：
 * 两处各写一份必然漂移，最后的表现是「分镜表说这是 3 个镜头，导演台说是 4 个」。
 *
 * 检查分两层，都在这一份报告里：
 * - **结构层**（本文件）：缺提示词、缺运动描述、缺台词、缺统一设定、参考图不一致、没成镜头。
 * - **连续性层**（`continuity.ts`）：衣着/伤势/方向/持物手/声音/素材核对那五条。
 *   它需要"相邻镜头的对照"，逻辑另放一个文件；这里只负责把结果按同一套排序并进报告。
 *   两层共用同一份 `deriveRows` 结果，所以永远对着同一批镜头说话。
 *
 * 「有没有统一设定」同样复用 `fixes.ts` 的 `hasContextMark`，连标记字面量都从这里 import ——
 * 体检说「没有设定」、修复却按另一套判定认为「已经有了」，是这类功能最容易出的错。
 */

/** 稳定的问题类型：界面按它分组、测试按它断言，所以顺序与字面量都要钉死 */
export type FindingCode =
  // 分组没能构成镜头（复用 rows.ts 的跳过原因）
  | 'group_skipped'
  // 图片节点没有提示词
  | 'missing_image_prompt'
  // 视频节点没有运动描述
  | 'missing_video_motion'
  // 有音频节点但台词为空
  | 'missing_audio_text'
  // 图片提示词里没有统一设定（无【统一设定】段）
  | 'missing_context'
  // 同组内参考图不一致
  | 'refs_inconsistent'
  // 只有图片、没有视频镜头
  | 'no_video_node'
  // 画布上有图片节点不属于任何镜头组
  | 'ungrouped_image'
  // 下面五条是**连续性**检查（continuity.ts），判定依据是相邻镜头的文字证据，
  // 不是画布结构，所以一律只是"提醒"，永远不升级成 blocker：连续性没有权威答案，
  // 报了不代表错，只代表"这里需要一个交代"。
  // 状态（衣着/携带物/伤势/情绪）凭空出现，前一镜头没有对应状态也没写承接
  | 'continuity_state_unmarked'
  // 出入方向接反、或主光光轴翻面，且下一镜没有标注跳切/转场
  | 'continuity_space_unmarked'
  // 相邻镜头无说明地换了持物手、或道具数量变了
  | 'continuity_action_unmarked'
  // 镜头写了无声/静音，却挂着有台词的配音节点
  | 'sound_conflict'
  // 提示词里写了画质/口型/运动流畅这类成片属性，但这一镜还没有生成结果，无从核对
  | 'media_claim_uncheckable'

/**
 * 连续性五条的码集合：界面据此把"必须先修"和"值得先看一眼"分开呈现。
 *
 * 为什么放在本文件：`FindingCode` 定义在这儿，而 `continuity.ts` 已经 import 它
 * （反过来再 import 就成了环）。面板也 import 本文件，一处定义两处共用，
 * 才不会出现"面板认三条、体检出五条"这种漂移。
 */
export const CONTINUITY_CODES = [
  'continuity_state_unmarked',
  'continuity_space_unmarked',
  'continuity_action_unmarked',
  'sound_conflict',
  'media_claim_uncheckable',
] as const satisfies readonly FindingCode[]

const CONTINUITY_CODE_SET: ReadonlySet<string> = new Set(CONTINUITY_CODES)

/** 这条发现属于"连续性提醒"（判定依据是相邻镜头的文字证据，不是画布结构） */
export function isContinuityFinding(finding: { code: FindingCode }): boolean {
  return CONTINUITY_CODE_SET.has(finding.code)
}

/** 一条体检发现 */
export interface DirectorFinding {
  /** 稳定的问题类型，界面按它分组、测试按它断言 */
  code: FindingCode
  /** 严重度：blocker = 现在生成一定出问题；warn = 出来会不一致 */
  severity: 'blocker' | 'warn'
  /** 中文一句话，能直接显示 */
  message: string
  /** 涉及的节点 id（0..n 个）；界面据此「定位回画布」 */
  nodeIds: string[]
  /** 所属镜头（没成组的发现用 null） */
  groupId: string | null
}

export interface DirectorReport {
  findings: DirectorFinding[]
  /** 统计：总镜头数、有 blocker 的镜头数等，界面顶部一句话概览 */
  summary: {
    shots: number
    skipped: number
    blockers: number
    warnings: number
    /** 参与体检的图片节点数 */
    images: number
  }
}

const SEVERITY_ORDER: Record<DirectorFinding['severity'], number> = { blocker: 0, warn: 1 }

/** 用码点比较而不是 localeCompare：排序结果不能随用户系统语言变化 */
function compareText(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

/**
 * 参考图集合的「规范形」：先去重再排序，再拼成一个可比较的串。
 *
 * 为什么不是直接比数组：同一个镜头里，节点甲存 `['a','b']`、节点乙存 `['b','a']`，
 * 用户看到的是同一组参考图，不该报「不一致」——那会让这条 warn 变成噪声，
 * 真不一致的时候没人看。重复项同理（`['a','a','b']` 与 `['a','b']` 是同一集合）。
 */
function refsKey(ids: readonly string[]): string {
  const unique = [...new Set(ids)]
  unique.sort()
  return unique.join('\u0000')
}

/** groupId 升序，null 排最后：未成组的发现没有"第几个镜头"可言，堆在末尾最不干扰阅读 */
function compareGroupId(left: string | null, right: string | null): number {
  if (left === right) return 0
  if (left === null) return 1
  if (right === null) return -1
  return compareText(left, right)
}

/**
 * 契约 §2 规则 4 的排序：blocker 在前，同严重度按 groupId（null 最后）→ code → nodeIds[0] 升序。
 *
 * 末位补一个原始下标做兜底：`Array.sort` 虽然在现代引擎里稳定，但这里显式写出来，
 * 将来谁把中间几步改乱序了，同一个画布两次体检的顺序仍然一模一样（面板不会跳动）。
 */
function sortFindings(findings: readonly DirectorFinding[]): DirectorFinding[] {
  const decorated = findings.map((finding, index) => ({ finding, index }))
  decorated.sort((left, right) => (
    SEVERITY_ORDER[left.finding.severity] - SEVERITY_ORDER[right.finding.severity]
    || compareGroupId(left.finding.groupId, right.finding.groupId)
    || compareText(left.finding.code, right.finding.code)
    || compareText(left.finding.nodeIds[0] ?? '', right.finding.nodeIds[0] ?? '')
    || left.index - right.index
  ))
  return decorated.map((entry) => entry.finding)
}

/**
 * 被跳过的分组 → 一条 `group_skipped`。
 *
 * message 直接用 `deriveRows` 给的 reason：那句中文已经写清了跳过原因
 * （少图片、多视频、缺连线……），导演台再编一句只会让两处说法不一致。
 *
 * nodeIds 只列**当前还存在**的成员：跳过原因本身可能就是「成员已不存在」，
 * 把已经不存在的 id 交给界面，用户点「定位」只会落到一个空节点上。
 */
function findingForSkipped(
  skipped: SkippedStoryboardGroup,
  nodeById: ReadonlyMap<string, CanvasNode>,
  memberIds: readonly string[],
): DirectorFinding {
  const nodeIds: string[] = []
  for (const id of memberIds) {
    if (!nodeById.has(id) || nodeIds.includes(id)) continue
    nodeIds.push(id)
  }
  return {
    code: 'group_skipped',
    severity: 'warn',
    message: skipped.reason,
    nodeIds,
    groupId: skipped.groupId,
  }
}

/**
 * 单个镜头的六项检查（契约 §2 规则 2）。
 *
 * 逐项独立判断、互不短路：一个镜头同时缺提示词和缺统一设定是两件事，
 * 修提示词并不会顺手把统一设定写上，界面要能分别打勾。
 */
function findingsForShot(
  row: StoryboardTableRow,
  nodeById: ReadonlyMap<string, CanvasNode>,
  memberIds: readonly string[],
): DirectorFinding[] {
  const out: DirectorFinding[] = []
  const shotName = row.name

  if (row.imagePrompt.trim() === '') {
    out.push({
      code: 'missing_image_prompt',
      severity: 'blocker',
      message: `「${shotName}」的图片节点还没有提示词`,
      nodeIds: [row.imageNodeId],
      groupId: row.groupId,
    })
  }

  if (row.videoNodeId !== null && row.videoPrompt.trim() === '') {
    out.push({
      code: 'missing_video_motion',
      severity: 'blocker',
      message: `「${shotName}」的视频节点没有运动描述`,
      nodeIds: [row.videoNodeId],
      groupId: row.groupId,
    })
  }

  if (row.audioNodeId !== null && row.audioPrompt.trim() === '') {
    out.push({
      code: 'missing_audio_text',
      severity: 'warn',
      message: `「${shotName}」的配音节点还没有台词`,
      nodeIds: [row.audioNodeId],
      groupId: row.groupId,
    })
  }

  // 空提示词这里仍然会命中：它确实"不含统一设定段"。不特判是为了让规则保持一条直线，
  // 用户把提示词写出来之后重检，这条自然消失。
  if (!hasContextMark(row.imagePrompt)) {
    out.push({
      code: 'missing_context',
      severity: 'warn',
      message: `「${shotName}」的图片提示词缺少统一设定（${CONTEXT_MARK}）`,
      nodeIds: [row.imageNodeId],
      groupId: row.groupId,
    })
  }

  // 参考图：只比较**显式设置过** refAssetIds 的成员。字段缺省意味着"没挑过参考图"，
  // 把它按空集合参与比较，会让「一个节点没设、另一个设了」也报警，而那是正常配置。
  const compared: { id: string; key: string }[] = []
  for (const id of memberIds) {
    const node = nodeById.get(id)
    if (!node || node.data.refAssetIds === undefined) continue
    compared.push({ id, key: refsKey(node.data.refAssetIds) })
  }
  if (compared.length > 1) {
    const expected = compared[0].key
    if (compared.some((entry) => entry.key !== expected)) {
      out.push({
        code: 'refs_inconsistent',
        severity: 'warn',
        message: `「${shotName}」里 ${compared.length} 个节点的参考图不一致`,
        // 契约要求列出**所有参与比较**的节点，而不是只挑少数派：
        // 谁是"基准"取决于比较顺序，指出少数派会让用户以为那一个才是错的。
        nodeIds: compared.map((entry) => entry.id),
        groupId: row.groupId,
      })
    }
  }

  if (row.videoNodeId === null) {
    out.push({
      code: 'no_video_node',
      severity: 'warn',
      message: `「${shotName}」只有图片节点，没有视频节点`,
      // 镜头只有一个节点，定位就指它：没有视频不是某个节点写错了，而是这个镜头还缺一个节点
      nodeIds: [row.imageNodeId],
      groupId: row.groupId,
    })
  }

  return out
}

/**
 * 全画布体检。空画布返回全 0 与空数组，不抛错 —— 面板在新建项目上打开时就是这个状态。
 */
export function inspectCanvas(input: {
  nodes: readonly CanvasNode[]
  edges: readonly Edge[]
  groups: readonly CanvasGroup[]
}): DirectorReport {
  const { nodes, edges, groups } = input

  // deriveRows 的入参是可写数组；展开一份既满足类型，也保证调用方的数组一个字节都不会被动
  const model = deriveRows({ nodes: [...nodes], edges: [...edges], groups: [...groups] })
  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const groupById = new Map(groups.map((group) => [group.id, group]))

  const findings: DirectorFinding[] = []

  for (const skipped of model.skipped) {
    const memberIds = groupById.get(skipped.groupId)?.memberIds ?? []
    findings.push(findingForSkipped(skipped, nodeById, memberIds))
  }

  for (const row of model.rows) {
    const memberIds = groupById.get(row.groupId)?.memberIds ?? []
    findings.push(...findingsForShot(row, nodeById, memberIds))
  }

  // 连续性五条：只比对**相邻**镜头，且只在提示词里出现显式词标时才开口（见 continuity.ts）。
  // 走同一份 model.rows，所以"第几镜"与结构层完全一致，不会出现两处对镜头的顺序有分歧。
  findings.push(...continuityFindings(model.rows, nodeById))

  // 未成组图片：参与了某个**成功镜头**的图片才算"已归位"。
  // 被跳过的分组里的图片照样算未成组 —— 那个分组没构成镜头，这张图现在生成就是孤儿。
  const shotImageIds = new Set(model.rows.map((row) => row.imageNodeId))
  for (const node of nodes) {
    // character 是角色卡，本来就不成组（契约 §2 规则 3），不能算成"漏掉的镜头图"
    if (node.data.kind !== 'image' || shotImageIds.has(node.id)) continue
    findings.push({
      code: 'ungrouped_image',
      severity: 'warn',
      message: `「${node.data.title || node.id}」没有加入任何镜头分组`,
      nodeIds: [node.id],
      groupId: null,
    })
  }

  const sorted = sortFindings(findings)

  return {
    findings: sorted,
    summary: {
      shots: model.rows.length,
      skipped: model.skipped.length,
      blockers: sorted.filter((finding) => finding.severity === 'blocker').length,
      warnings: sorted.filter((finding) => finding.severity === 'warn').length,
      // 只数 kind 为 image 的节点：视频/音频/角色卡不进入"图片提示词"那几条检查
      images: nodes.filter((node) => node.data.kind === 'image').length,
    },
  }
}
