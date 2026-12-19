import type { Edge } from '@xyflow/react'
import { describe, expect, it } from 'vitest'

import { collectDownstreamIds } from './runner'

function edge(source: string, target: string, id = `${source}-${target}`): Edge {
  return { id, source, target }
}

describe('collectDownstreamIds', () => {
  it('按连线顺序收集全部传递下游，排除上游和无关节点并去重', () => {
    const edges = [
      edge('upstream', 'start'),
      edge('start', 'left'),
      edge('start', 'right'),
      edge('left', 'shared'),
      edge('right', 'shared'),
      edge('shared', 'last'),
      edge('start', 'left', 'duplicate-left'),
      edge('unrelated', 'other'),
    ]
    const original = [...edges]

    expect(collectDownstreamIds(edges, 'start')).toEqual([
      'start', 'left', 'right', 'shared', 'last',
    ])
    expect(collectDownstreamIds(edges, 'start')).toEqual([
      'start', 'left', 'right', 'shared', 'last',
    ])
    expect(edges).toEqual(original)
  })

  it('环与重复边不会导致死循环或重复 id', () => {
    const edges = [
      edge('a', 'b'),
      edge('b', 'c'),
      edge('c', 'a'),
      edge('b', 'd'),
      edge('a', 'b', 'duplicate-ab'),
    ]

    expect(collectDownstreamIds(edges, 'a')).toEqual(['a', 'b', 'c', 'd'])
  })

  it('孤立节点只返回起点，自环也不会重复', () => {
    expect(collectDownstreamIds([edge('other', 'node')], 'isolated')).toEqual(['isolated'])
    expect(collectDownstreamIds([edge('node', 'node')], 'node')).toEqual(['node'])
  })
})
