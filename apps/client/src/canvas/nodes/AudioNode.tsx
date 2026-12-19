import type { NodeProps } from '@xyflow/react'

import { AudioSplitAction } from '@/canvas/audio-split/AudioSplitAction'
import { AudioSeparateAction } from '@/canvas/audio-separate/AudioSeparateAction'
import type { CanvasNode } from '@/store/canvas'
import { NodeBody } from './NodeBody'
import { NodeCard } from './NodeCard'
import { PromptPanel } from './PromptPanel'

export default function AudioNode({ id, data, selected }: NodeProps<CanvasNode>) {
  return (
    <NodeCard id={id} data={data} selected={selected} footer={<PromptPanel nodeId={id} data={data} />}>
      <NodeBody data={data} nodeId={id} />
      {/*
        R64：音频节点专属的「分割」入口（portal 弹窗）。
        把一段长音频按时间点切成多段，保存为多个音频节点。
      */}
      <AudioSplitAction nodeId={id} data={data} />
      {/*
        R83：音频节点专属的「人声分离」入口（portal 弹窗）。
        拆成人声/伴奏/音效，保存为多个音频节点。
      */}
      <AudioSeparateAction nodeId={id} data={data} />
    </NodeCard>
  )
}
