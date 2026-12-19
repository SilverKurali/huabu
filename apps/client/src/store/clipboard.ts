import type { CanvasEdgeDto, CanvasGroupDto, CanvasNodeDto } from '@/api/client'
import { nodeDataToDto } from '@/api/client'
import type { Edge } from '@xyflow/react'

import type { CanvasGroup, CanvasNode } from './canvas'
import { type GraphDraft, remapGraph } from './graphCodec'

/**
 * 画布剪贴板。
 *
 * 只收"选区 + 两端都在选区的边 + 完整的分组"，执行态一律清掉：
 * 复制出来的是可编辑的新流程，不是"正在执行的任务"，粘贴绝不能凭空造出成功。
 */
export const CLIP_SCHEMA = 'huabu.clip/1'

export interface ClipPayload {
  schema: typeof CLIP_SCHEMA
  nodes: CanvasNodeDto[]
  edges: CanvasEdgeDto[]
  groups: CanvasGroupDto[]
}

export function buildClipboard(input: {
  nodes: CanvasNode[]
  edges: Edge[]
  groups: CanvasGroup[]
  selectedIds: string[]
}): ClipPayload | null {
  const selected = new Set(input.selectedIds.filter((id) => input.nodes.some((node) => node.id === id)))
  if (selected.size === 0) return null

  const nodes: CanvasNodeDto[] = input.nodes
    .filter((node) => selected.has(node.id))
    .map((node) => {
      const dto = nodeDataToDto(node.id, node.position, node.data)
      // 清执行态：taskId 不进 dto；状态按"有没有产物"复位
      return { ...dto, status: dto.asset_id ? 'succeeded' : 'idle' }
    })

  // 只复制选区内部的边：跨选区的边连着没被复制走的节点，带过去就是悬空线
  const edges: CanvasEdgeDto[] = input.edges
    .filter((edge) => selected.has(edge.source) && selected.has(edge.target))
    .map((edge) => ({ id: edge.id, source: edge.source, target: edge.target }))

  // 分组只在"整组成员都被选中"时复制，保证粘出来的是一模一样的完整组
  const groups: CanvasGroupDto[] = input.groups
    .filter((group) => group.memberIds.length > 0 && group.memberIds.every((id) => selected.has(id)))
    .map((group) => ({
      id: group.id, name: group.name, x: group.x, y: group.y, w: group.w, h: group.h,
      member_ids: group.memberIds.filter((id) => selected.has(id)),
    }))

  return { schema: CLIP_SCHEMA, nodes, edges, groups }
}

export function isClipPayload(value: unknown): value is ClipPayload {
  if (!value || typeof value !== 'object') return false
  const payload = value as Record<string, unknown>
  return payload.schema === CLIP_SCHEMA && Array.isArray(payload.nodes)
}

/** 粘贴：全部 id 重映射（节点/边/分组/成员），坐标累积偏移 */
export function pasteGraph(
  payload: ClipPayload,
  options: { newId: (kind: string) => string; offset: { x: number; y: number } },
): { graph: GraphDraft; idMap: Record<string, string> } {
  return remapGraph(
    { nodes: payload.nodes, edges: payload.edges, groups: payload.groups },
    options,
  )
}
