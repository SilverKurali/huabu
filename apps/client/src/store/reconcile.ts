import type { CanvasNodeData } from '@huabu/shared'
import type { Node } from '@xyflow/react'

/**
 * 编辑内容与执行态的合并。
 *
 * 服务端永远是任务/产物/结算的权威：撤销、恢复草稿、导入这些"回到过去"的动作
 * 只能改编辑字段（位置、标题、提示词、模型、音色、引用），绝不能把
 * taskId / status / assetId / resultVersions / 结算警告改回旧值 —— 否则会出现
 * "已扣款的成功产物被撤销成运行中"或"失败任务被还原成成功"。
 */
export type GraphNode = Node<CanvasNodeData>

function isLive(status: CanvasNodeData['status']): boolean {
  return status === 'queued' || status === 'running'
}

/** 单个节点的执行态合并：编辑字段用编辑器侧，执行字段用服务端侧 */
export function mergeExecutionFields(
  editor: CanvasNodeData,
  authority: CanvasNodeData | undefined,
): CanvasNodeData {
  if (!authority) {
    // 服务端没有这个节点（离线新建）：执行态一律重置，不能凭空冒出一个"运行中"
    return {
      ...editor,
      status: isLive(editor.status) ? 'idle' : editor.status,
      taskId: undefined,
    }
  }

  const authorityLive = Boolean(authority.taskId) || isLive(authority.status)
  const authorityHasResult = authority.status === 'succeeded' || authority.status === 'failed'
    || Boolean(authority.assetId || authority.resultVersions?.length)

  if (authorityLive || authorityHasResult) {
    return {
      ...editor,
      status: authority.status,
      taskId: authority.taskId,
      assetId: authority.assetId,
      resultVersions: authority.resultVersions,
      billingWarning: authority.billingWarning,
    }
  }

  // 服务端空闲且没有产物：草稿里合法的已拥有产物引用保留，但假执行态不复活
  return {
    ...editor,
    status: isLive(editor.status) ? 'idle' : editor.status,
    taskId: undefined,
  }
}

/**
 * 整图合并：节点集合与位置以编辑器为准，执行态逐个回落到服务端权威。
 * 服务端有而编辑器没有的节点不保留 —— 用户明确选了这份编辑内容。
 */
export function reconcileNodes(editorNodes: GraphNode[], authorityNodes: GraphNode[]): GraphNode[] {
  const authority = new Map(authorityNodes.map((node) => [node.id, node]))
  return editorNodes.map((node) => ({
    ...node,
    data: mergeExecutionFields(node.data, authority.get(node.id)?.data),
  }))
}
