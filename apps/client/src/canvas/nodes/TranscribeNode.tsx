import type { NodeProps } from '@xyflow/react'

import type { CanvasNode } from '@/store/canvas'
import { NodeBody } from './NodeBody'
import { NodeCard } from './NodeCard'
import { TranscribePanel } from './TranscribePanel'

export default function TranscribeNode({ id, data, selected }: NodeProps<CanvasNode>) {
  return (
    <NodeCard id={id} data={data} selected={selected} footer={<TranscribePanel nodeId={id} />}>
      <NodeBody data={data} nodeId={id} />
    </NodeCard>
  )
}
