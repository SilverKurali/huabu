import type { CanvasNodeData } from '@huabu/shared'
import type { Edge } from '@xyflow/react'
import type { CanvasNode } from '@/store/canvas'
import { inputLabel, isValidConnection } from './connection'
import { sourceFailureHint } from './nodeFailure'

export interface NodeInput {
  sourceId: string
  title: string
  label: string
  assetId?: string
  error?: string
}

type InputNode = { id: string; data: CanvasNodeData }

/** 只交付就绪的素材；未就绪的连线必须明确阻塞，不能悄悄丢弃。 */
export function collectInputs(nodeId: string, nodes: CanvasNode[], edges: Edge[]) {
  const incoming = edges.filter((edge) => edge.target === nodeId)
  return collectFromSources(
    nodes.find((node) => node.id === nodeId),
    incoming.map((edge) => nodes.find((node) => node.id === edge.source)),
    incoming,
  )
}

/** 面板只持有自身 data 与按入边顺序排列的直接上游 data，无需订阅整棵节点树。 */
export function collectInputsFromData(
  nodeId: string,
  data: CanvasNodeData,
  upstreamData: readonly (CanvasNodeData | undefined)[],
  edges: Edge[],
) {
  const incoming = edges.filter((edge) => edge.target === nodeId)
  return collectFromSources(
    { id: nodeId, data },
    incoming.map((edge, index) => {
      const sourceData = upstreamData[index]
      return sourceData ? { id: edge.source, data: sourceData } : undefined
    }),
    incoming,
  )
}

function collectFromSources(
  node: InputNode | undefined,
  sources: readonly (InputNode | undefined)[],
  incoming: Edge[],
) {
  const manual = node?.data.refAssetIds ?? []

  // 转文字节点只吃一份音频：手动选的音频是「替换」而不是「追加」。
  // 界面上显示的是 B，就只提交 B；上游音频（此时界面已不显示）不再参与，
  // 也不能因为它失败/未生成而阻塞这次替换。
  if (node?.data.kind === 'transcribe' && manual.length > 0) {
    return { referenceIds: [manual[0]], connections: [] as NodeInput[], errors: [] as string[] }
  }

  const connections: NodeInput[] = []
  const errors: string[] = []
  const refs = new Set<string>()
  for (const [index, edge] of incoming.entries()) {
    const source = sources[index]
    let error: string | undefined
    if (!node || !source) error = '连接的节点已不存在'
    else if (!isValidConnection(source.data.kind, node.data.kind)) error = '此连接尚不支持传递数据'
    else if (source.data.status === 'running' || source.data.status === 'queued') error = '等待上游生成完成'
    // 最近一次失败不清掉旧产物；有选中的历史版本时，下游仍明确使用它。
    else if (!source.data.assetId && source.data.status === 'failed') error = sourceFailureHint(source.id)
    else if (!source.data.assetId) error = '上游还没有结果，请先运行上游或点击“运行全部”'
    const title = source?.data.title || edge.source
    connections.push({ sourceId: edge.source, title,
      label: source && node ? inputLabel(source.data.kind, node.data.kind) : '输入',
      assetId: error ? undefined : source?.data.assetId, error })
    if (error) errors.push(`${title}：${error}`)
    else if (source?.data.assetId) refs.add(source.data.assetId)
  }
  for (const ref of manual) refs.add(ref)
  if (refs.size > 3) errors.push('最多使用 3 份输入素材，请减少连线或手动引用')
  return { referenceIds: [...refs], connections, errors }
}
