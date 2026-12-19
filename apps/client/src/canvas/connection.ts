import type { NodeKind } from '@huabu/shared'
import type { Edge } from '@xyflow/react'
import type { CanvasNode } from '@/store/canvas'

/**
 * 连线规则 = 数据能否流动。
 *
 * 上游产物按类型进入下游：
 *   文字  → 拼进下游提示词（图片/视频），或直接作为配音内容（音频）
 *   图片  → 作为参考图（图生图 / 视频首帧），或作为多模态输入（文本节点看图写文案）
 *   音频  → 作为语音识别的输入
 *
 * 所以音频不能被图片节点接（图片模型读不了音频），
 * 但图片必须能接进文本节点——否则"看图写文案"这条路根本连不上。
 *
 * 角色卡的产物是图片（定妆照），所以它在两条方向上都要和 image 同权：
 * 能接进图片/视频/文本（当参考图、首帧、读图），也接受文字设定与参考图。
 */
const ALLOWED: Record<NodeKind, NodeKind[]> = {
  text: ['image', 'video', 'audio', 'text', 'character'],
  image: ['image', 'video', 'text', 'character'],
  video: [],
  audio: ['transcribe'],
  // 转文字的输出是文本，可以接给文本节点继续加工，也能直接配音
  transcribe: ['text', 'image', 'video', 'audio'],
  edit: [],
  script: [],
  director: [],
  // 定妆照 = 图片，可当参考图 / 读图
  character: ['image', 'video', 'text'],
}

/** 手动连接和 Agent 共用；不能只校验节点类型。 */
export function connectionError(
  connection: { source: string; target: string }, nodes: CanvasNode[], edges: Edge[],
): string | null {
  const source = nodes.find((n) => n.id === connection.source)
  const target = nodes.find((n) => n.id === connection.target)
  if (!source || !target) return '连接的节点已不存在'
  if (source.id === target.id) return '节点不能连接自己'
  if (!isValidConnection(source.data.kind, target.data.kind)) return '这两种节点不能传递数据，请选择匹配的输入'
  if (edges.some((e) => e.source === source.id && e.target === target.id)) return '这两个节点已经连接'
  const pending = [target.id]
  const seen = new Set<string>()
  while (pending.length) {
    const id = pending.pop()!
    if (id === source.id) return '不能形成循环连接：下游不能再接回上游'
    if (seen.has(id)) continue
    seen.add(id)
    for (const edge of edges) if (edge.source === id) pending.push(edge.target)
  }
  return null
}

export function inputLabel(sourceKind: NodeKind, targetKind: NodeKind): string {
  // 角色卡的产物就是图片：接到文本节点是"读图"，接到图片/视频节点是参考图
  if (sourceKind === 'character') return targetKind === 'text' ? '读图' : '角色参考图'
  if (sourceKind === 'image') return targetKind === 'text' ? '读图' : '参考图'
  if (sourceKind === 'audio') return '待转写音频'
  return targetKind === 'audio' ? '配音正文' : '文本内容'
}

export function isValidConnection(sourceKind: NodeKind, targetKind: NodeKind): boolean {
  return (ALLOWED[sourceKind] ?? []).includes(targetKind)
}
