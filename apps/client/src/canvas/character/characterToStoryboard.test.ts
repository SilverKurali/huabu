import { describe, expect, it } from 'vitest'

import type { CanvasNodeData } from '@huabu/shared'

import {
  characterBlocker,
  characterCandidates,
  characterToShotParams,
} from './characterToStoryboard'

const node = (id: string, kind: CanvasNodeData['kind'], patch: Partial<CanvasNodeData> = {}) => ({
  id,
  data: { kind, title: id, status: 'idle' as const, ...patch },
})

describe('characterToShotParams：角色卡 → 拆镜参数', () => {
  it('设定进 context、第一张参考图进 referenceAssetId', () => {
    const params = characterToShotParams({
      title: '小满',
      prompt: '黑长发，白衬衫，说话很轻',
      refAssetIds: ['ref-1', 'ref-2'],
    })
    expect(params).toEqual({
      name: '小满',
      context: '黑长发，白衬衫，说话很轻',
      referenceAssetId: 'ref-1',
    })
  })

  it('设定与参考图两边的空白都被去掉', () => {
    const params = characterToShotParams({
      title: '  小满  ',
      prompt: '  设定  ',
      refAssetIds: ['  ref-1  '],
    })
    expect(params.name).toBe('小满')
    expect(params.context).toBe('设定')
    expect(params.referenceAssetId).toBe('ref-1')
  })

  it('没有参考图时 referenceAssetId 是空串，不是 undefined', () => {
    // 空串是分镜层认的"无图模式"；undefined 会让下游多一处判空
    const params = characterToShotParams({ title: 'A', prompt: 'x' })
    expect(params.referenceAssetId).toBe('')
  })

  it('参考图数组里有空串时跳过，取第一张真实的', () => {
    const params = characterToShotParams({ title: 'A', prompt: 'x', refAssetIds: ['', '  ', 'ref-9'] })
    expect(params.referenceAssetId).toBe('ref-9')
  })

  it('不往 context 里塞【角色：X】标记：改角色时要能整体替换', () => {
    const params = characterToShotParams({ title: '小满', prompt: '设定' })
    expect(params.context).toBe('设定')
    expect(params.context).not.toContain('【角色')
  })
})

describe('characterCandidates：画布上的角色卡', () => {
  it('只挑 character 节点，其它类型不参与', () => {
    const list = characterCandidates([
      node('c1', 'character', { title: '小满' }),
      node('i1', 'image'),
      node('t1', 'text'),
      node('c2', 'character', { title: '老周' }),
    ])
    expect(list.map((item) => item.id)).toEqual(['c1', 'c2'])
  })

  it('没标题的角色用「未命名角色」占位，不留空选项', () => {
    const list = characterCandidates([node('c1', 'character', { title: '   ' })])
    expect(list[0].label).toBe('未命名角色')
  })

  it('顺序跟随画布节点顺序（不做二次排序）', () => {
    const list = characterCandidates([
      node('c2', 'character', { title: 'B' }),
      node('c1', 'character', { title: 'A' }),
    ])
    expect(list.map((item) => item.id)).toEqual(['c2', 'c1'])
  })
})

describe('characterBlocker：为什么带不上', () => {
  it('没名字时要求先填名字', () => {
    expect(characterBlocker({ name: '', context: '', referenceAssetId: '' })).toContain('名字')
  })

  it('设定与参考图都没有时说明带不上任何东西', () => {
    expect(characterBlocker({ name: '小满', context: '', referenceAssetId: '' })).toContain('带不上')
  })

  it('只有设定 / 只有参考图都能用（不拦）', () => {
    expect(characterBlocker({ name: '小满', context: '设定', referenceAssetId: '' })).toBe('')
    expect(characterBlocker({ name: '小满', context: '', referenceAssetId: 'r1' })).toBe('')
  })
})
