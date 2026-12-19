/**
 * 媒体节点（image/video/audio）「保存为节点」编排共用的上下文冻结/复核。
 *
 * 与宫格切分的 ``saveGridSplit.ts`` 同一套语义：打开窗口时冻结一次（绑定 + 导航 +
 * 身份 + 源节点快照），每个 await 之后现读现比，漂移了就不写图、不发新请求。
 * 这里把「源节点快照」泛化到任意 kind，供图片编辑（R82）/视频编辑与人声分离（R83）复用。
 */
import type { CanvasNodeData } from '@huabu/shared'

import { identitySignature, isLiveBinding } from '@/canvas/media-library/useLibraryPreview'
import { useProjectStore } from '@/project/store'
import { canvasBinding, useCanvasStore, type CanvasBinding, type CanvasNode } from '@/store/canvas'

export interface MediaSourceSnapshot {
  nodeId: string
  kind: string
  title: string
  assetId: string
  status: CanvasNodeData['status']
  taskId: string | null
}

export function readMediaSourceSnapshot(
  nodes: readonly CanvasNode[],
  nodeId: string,
  kind: string,
): MediaSourceSnapshot | null {
  const node = nodes.find((item) => item.id === nodeId)
  if (!node) return null
  const data = node.data
  if (data.kind !== kind) return null
  if (!data.assetId) return null
  return {
    nodeId: node.id,
    kind,
    title: data.title,
    assetId: data.assetId,
    status: data.status,
    taskId: data.taskId ? data.taskId : null,
  }
}

const SOURCE_FIELDS = ['nodeId', 'kind', 'title', 'assetId', 'status', 'taskId'] as const

function isSameSourceSnapshot(live: MediaSourceSnapshot | null, frozen: MediaSourceSnapshot): boolean {
  if (!live) return false
  return SOURCE_FIELDS.every((field) => live[field] === frozen[field])
}

export interface MediaNodeContext {
  binding: CanvasBinding
  navCanvasId: string
  identity: string
  source: MediaSourceSnapshot
}

export function readMediaNodeContext(nodeId: string, kind: string): MediaNodeContext | null {
  const state = useCanvasStore.getState()
  const source = readMediaSourceSnapshot(state.nodes, nodeId, kind)
  if (!source) return null
  const node = state.nodes.find((item) => item.id === nodeId)
  if (!node) return null
  if (node.data.status !== 'idle' && node.data.status !== 'succeeded') return null
  if (node.data.taskId) return null
  const binding = canvasBinding()
  if (!binding) return null
  const navCanvasId = useProjectStore.getState().canvasId
  if (!navCanvasId || navCanvasId !== binding.canvasId) return null
  return { binding, navCanvasId, identity: identitySignature(), source }
}

export function isMediaNodeContextLive(context: MediaNodeContext): boolean {
  if (identitySignature() !== context.identity) return false
  if (useProjectStore.getState().canvasId !== context.navCanvasId) return false
  if (!isLiveBinding(context.binding)) return false
  const live = readMediaSourceSnapshot(
    useCanvasStore.getState().nodes,
    context.source.nodeId,
    context.source.kind,
  )
  return isSameSourceSnapshot(live, context.source)
}
