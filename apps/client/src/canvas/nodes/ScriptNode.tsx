import type { NodeProps } from '@xyflow/react'

import type { CanvasNode } from '@/store/canvas'
import { ScriptPanel } from '../script/ScriptPanel'
import { NodeBody } from './NodeBody'
import { NodeCard } from './NodeCard'

export default function ScriptNode({ id, data, selected }: NodeProps<CanvasNode>) {
  return (
    <NodeCard
      id={id}
      data={data}
      selected={selected}
      footer={<ScriptPanel nodeId={id} data={data} />}
    >
      <NodeBody data={data} nodeId={id} />
    </NodeCard>
  )
}
