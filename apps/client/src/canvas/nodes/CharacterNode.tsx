import type { NodeProps } from '@xyflow/react'

import { CharacterPanel } from '@/canvas/character/CharacterPanel'
import type { CanvasNode } from '@/store/canvas'

import { NodeBody } from './NodeBody'
import { NodeCard } from './NodeCard'

/**
 * 角色卡节点：与剧本节点同一个形态（NodeCard + NodeBody + 自己的面板）。
 *
 * 不启用 `creative`（参数区收起/展开那套）：角色卡的面板本身就是主内容
 * （角色名、设定正文、参考图、音色），默认收起会让节点看起来是空的，
 * 而角色卡的主要用途恰恰是"没有产物也能先写设定"。
 */
export default function CharacterNode({ id, data, selected }: NodeProps<CanvasNode>) {
  return (
    <NodeCard
      id={id}
      data={data}
      selected={selected}
      footer={<CharacterPanel nodeId={id} data={data} />}
    >
      <NodeBody data={data} nodeId={id} />
    </NodeCard>
  )
}
