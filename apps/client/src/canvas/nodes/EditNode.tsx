import type { NodeProps } from '@xyflow/react'

import type { CanvasNode } from '@/store/canvas'
import { NodeBody } from './NodeBody'
import { NodeCard } from './NodeCard'
import { PromptPanel } from './PromptPanel'

export default function EditNode({ id, data, selected }: NodeProps<CanvasNode>) {
  return (
    <NodeCard id={id} data={data} selected={selected} footer={<PromptPanel nodeId={id} data={data} />}>
      <NodeBody data={data} nodeId={id} />
    </NodeCard>
  )
}
