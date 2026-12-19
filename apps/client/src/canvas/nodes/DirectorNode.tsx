import type { NodeProps } from '@xyflow/react'

import { DirectorPanel } from '@/canvas/director/DirectorPanel'
import type { CanvasNode } from '@/store/canvas'

import { NodeBody } from './NodeBody'
import { NodeCard } from './NodeCard'

/**
 * 导演台节点：与剧本节点、角色卡同一形态（NodeCard + NodeBody + 自己的面板）。
 *
 * 不启用 `creative` 收起态：导演台的主要内容就是那份体检报告，
 * 默认收起会让节点看起来是空的。
 */
export default function DirectorNode({ id, data, selected }: NodeProps<CanvasNode>) {
  return (
    <NodeCard
      id={id}
      data={data}
      selected={selected}
      footer={<DirectorPanel nodeId={id} data={data} />}
    >
      <NodeBody data={data} nodeId={id} />
    </NodeCard>
  )
}
