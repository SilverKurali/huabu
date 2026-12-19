import { modelChannel, type NodeKind } from '@huabu/shared'

import type { CanvasEdgeDto, CanvasNodeDto, CaseWorkflow } from '@/api/client'
import type { GraphDraft } from '@/store/graphCodec'

/**
 * 案例工作流 → 一张可插入的画布图。
 *
 * 案例库原先只能插一个提示词节点；有工作流的案例（官方流程，将来还有用户自己发布的）
 * 可以整条放进画布。这里只做纯计算，不碰 store，便于单独断言：
 * `buildWorkflowGraph` 的输出必须能被 `insertGraph` 直接吃下。
 *
 * 两条硬约束：
 * 1. **模型不写死**：案例只记录节点品类（text/image/video…），具体模型由调用方按当前
 *    画布目录挑（`modelFor`）。作者那套模型在别人的后台里多半不存在。
 * 2. **层级布局按连线算**：左到右分层（第 0 层是起点，第 N 层是最长路径的深度），
 *    同层纵向铺开。不按数组下标排——工作流里节点顺序是"作者录入顺序"，
 *    照下标排会让下游节点跑到上游左边去。
 */

/** 层间距：与模板链（`store/templates.ts` 的 GAP_X=420）接近，但流程节点常带提示词，留得紧一点更像一张图 */
export const WORKFLOW_GAP_X = 360
/** 同层行距：够放下一个收起态节点卡（含标题行）而不重叠 */
export const WORKFLOW_GAP_Y = 200

export interface WorkflowContext {
  origin: { x: number; y: number }
  /** 生成节点 id（每种品类一个前缀，照抄画布既有的 `<kind>-<uuid>` 约定） */
  newId: (kind: string) => string
  /** 按节点品类挑一个当前目录里真实存在的模型 id；挑不到就是 undefined */
  modelFor: (kind: string) => string | undefined
}

/**
 * 计算每个节点的层级（最长路径深度）。
 *
 * 环在工作流里是非法数据，但这里是"用户可能看到的脏数据"的最后一道防线：
 * 用「最多松弛 N 次」的方式收敛，环里的节点停在某一层而不是死循环。
 */
export function workflowLevels(workflow: CaseWorkflow): number[] {
  const count = workflow.nodes.length
  const levels = new Array<number>(count).fill(0)
  for (let round = 0; round < count; round += 1) {
    let changed = false
    for (const [source, target] of workflow.edges) {
      if (source < 0 || target < 0 || source >= count || target >= count) continue
      const candidate = levels[source] + 1
      if (candidate > levels[target] && candidate < count) {
        levels[target] = candidate
        changed = true
      }
    }
    if (!changed) break
  }
  return levels
}

/** 这条流程需要哪些品类、而当前模型目录里一个都没有（用来在插入前说人话拦住） */
export function missingWorkflowKinds(
  workflow: CaseWorkflow,
  modelFor: (kind: string) => string | undefined,
): string[] {
  const missing: string[] = []
  for (const node of workflow.nodes) {
    if (!modelFor(node.kind) && !missing.includes(node.kind)) missing.push(node.kind)
  }
  return missing
}

/** 每个品类的生成通道（文字/剧本/导演走 text，角色卡走 image…），与模型目录的 kind 对齐 */
export function channelOf(kind: string): NodeKind {
  return modelChannel(kind as NodeKind) as NodeKind
}

export function buildWorkflowGraph(
  workflow: CaseWorkflow,
  ctx: WorkflowContext,
): { graph: GraphDraft; missing: string[] } {
  const levels = workflowLevels(workflow)
  const rows = new Map<number, number>()
  const ids: string[] = []

  const nodes: CanvasNodeDto[] = workflow.nodes.map((node, index) => {
    const level = levels[index] ?? 0
    const row = rows.get(level) ?? 0
    rows.set(level, row + 1)
    const id = ctx.newId(node.kind)
    ids.push(id)
    return {
      id,
      kind: node.kind as NodeKind,
      title: node.title,
      x: ctx.origin.x + level * WORKFLOW_GAP_X,
      y: ctx.origin.y + row * WORKFLOW_GAP_Y,
      status: 'idle',
      params: { prompt: node.prompt, model_id: ctx.modelFor(node.kind) },
      asset_id: null,
    }
  })

  const edges: CanvasEdgeDto[] = []
  for (const [source, target] of workflow.edges) {
    if (!ids[source] || !ids[target]) continue
    edges.push({ id: `edge-${ids[source]}-${ids[target]}`, source: ids[source], target: ids[target] })
  }

  return {
    graph: { nodes, edges, groups: [] },
    missing: missingWorkflowKinds(workflow, ctx.modelFor),
  }
}

/** 节点品类的中文名（只用于一句概括，不在别处复用） */
const KIND_LABEL: Record<string, string> = {
  text: '文本',
  image: '图片',
  video: '视频',
  audio: '音频',
  transcribe: '转文字',
  script: '剧本',
  director: '导演台',
  character: '角色卡',
}

/**
 * 一句话概括这条流程的形状，例如「文本 → 图片 ×3 → 视频 ×3」。
 *
 * 按**层级**而不是录入顺序分组，所以读起来就是数据从左到右的样子；
 * 同层多个节点合并成「图片 ×3」，避免把 7 个节点写成 7 个词。
 */
export function workflowKindSummary(workflow: CaseWorkflow): string {
  const levels = workflowLevels(workflow)
  const perLevel = new Map<number, Map<string, number>>()
  workflow.nodes.forEach((node, index) => {
    const level = levels[index] ?? 0
    const counts = perLevel.get(level) ?? new Map<string, number>()
    counts.set(node.kind, (counts.get(node.kind) ?? 0) + 1)
    perLevel.set(level, counts)
  })
  return Array.from(perLevel.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, counts]) =>
      Array.from(counts.entries())
        .map(([kind, count]) => {
          const label = KIND_LABEL[kind] ?? kind
          return count > 1 ? `${label} ×${count}` : label
        })
        .join(' + '),
    )
    .join(' → ')
}

/** 收起态节点卡的近似尺寸：只用来算"整块居中"的包围盒，不参与布局本身 */
const NODE_BOX_W = 300
const NODE_BOX_H = 240

/**
 * 把整条流程的包围盒对准视口中心，返回布局用的 origin。
 *
 * 为什么不是"第一个节点放中心"：三列流程横跨 720px，从中心往右铺会顶到右侧面板
 * 甚至溢出屏幕（案例库窗口本身还压在画布上）。这里按层数与同层最多节点数算出
 * 包围盒，再把左上角退到中心左侧，插完一眼能看到整条链。
 */
export function centerWorkflowOrigin(
  workflow: CaseWorkflow,
  center: { x: number; y: number },
): { x: number; y: number } {
  const levels = workflowLevels(workflow)
  const perLevel = new Map<number, number>()
  for (const level of levels) perLevel.set(level, (perLevel.get(level) ?? 0) + 1)
  const columns = Math.max(1, perLevel.size)
  const rows = Math.max(1, ...perLevel.values())
  const width = (columns - 1) * WORKFLOW_GAP_X + NODE_BOX_W
  const height = (rows - 1) * WORKFLOW_GAP_Y + NODE_BOX_H
  return { x: Math.round(center.x - width / 2), y: Math.round(center.y - height / 2) }
}
