import type { NodeProps } from '@xyflow/react'

import type { CanvasNode } from '@/store/canvas'
import { NodeBody } from './NodeBody'
import { NodeCard } from './NodeCard'
import { PromptPanel } from './PromptPanel'

export default function TextNode({ id, data, selected }: NodeProps<CanvasNode>) {
  return (
    <NodeCard
      id={id}
      data={data}
      selected={selected}
      creative
      renderFooter={(open) => <PromptPanel nodeId={id} data={data} collapsed={!open} />}
    >
      <NodeBody data={data} nodeId={id} creative />
    </NodeCard>
  )
}
