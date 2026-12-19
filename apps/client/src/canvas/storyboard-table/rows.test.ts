import type { Edge } from '@xyflow/react'
import { describe, expect, it } from 'vitest'

import type { CanvasGroup, CanvasNode } from '@/store/canvas'

import { audioStatusLabel, deriveRows, isRowBusy, nodeStatusLabel } from './rows'

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
  position = { x: 0, y: 0 },
): CanvasNode => ({
  id,
  type: kind,
  position,
  data: { kind, title: id, status: 'idle', ...patch },
})

const edge = (source: string, target: string): Edge => ({
  id: `edge-${source}-${target}`,
  source,
  target,
})

const group = (
  id: string,
  memberIds: string[],
  position = { x: 0, y: 0 },
  name = `镜头 ${id}`,
): CanvasGroup => ({
  id,
  name,
  x: position.x,
  y: position.y,
  w: 420,
  h: 440,
  memberIds,
})

describe('分镜表派生：明确 1 图（可选 1 视频）的分组', () => {
  it('图片组派生一行，图片→视频连线让它带上视频节点', () => {
    const nodes = [node('img', 'image', { prompt: '统一设定：雨夜\n镜头内容：她停下' }), node('vid', 'video', { prompt: '推进' })]
    const edges = [edge('img', 'vid')]
    const groups = [group('g1', ['img', 'vid'], { x: 10, y: 20 })]

    const model = deriveRows({ nodes, edges, groups })

    expect(model.skipped).toEqual([])
    expect(model.rows).toHaveLength(1)
    const row = model.rows[0]
    expect(row.groupId).toBe('g1')
    expect(row.name).toBe('镜头 g1')
    expect(row.imageNodeId).toBe('img')
    expect(row.videoNodeId).toBe('vid')
    // 图片提示词是完整已保存内容：统一设定与镜头内容都在，一字不差
    expect(row.imagePrompt).toBe('统一设定：雨夜\n镜头内容：她停下')
    expect(row.videoPrompt).toBe('推进')
  })

  it('只有图片节点的分组也派生（这是"仅图片"分镜模式）', () => {
    const model = deriveRows({
      nodes: [node('img', 'image')],
      edges: [],
      groups: [group('g1', ['img'])],
    })
    expect(model.rows).toHaveLength(1)
    expect(model.rows[0].videoNodeId).toBeNull()
    expect(model.rows[0].videoPrompt).toBe('')
  })

  it('按分组 y、x、id 稳定排序；排序不改画布内容', () => {
    const nodes = ['a', 'b', 'c', 'd'].map((id) => node(`img-${id}`, 'image', { prompt: id }))
    const groups = [
      group('g-c', ['img-c'], { x: 900, y: 100 }),
      group('g-b', ['img-b'], { x: 100, y: 300 }),
      group('g-a2', ['img-a2'], { x: 500, y: 100 }),
      group('g-a1', ['img-a1'], { x: 100, y: 100 }),
    ]
    nodes.push(node('img-a1', 'image'), node('img-a2', 'image'))
    const snapshot = JSON.stringify({ nodes, groups })

    const model = deriveRows({ nodes, edges: [], groups })
    expect(model.rows.map((row) => row.groupId)).toEqual(['g-a1', 'g-a2', 'g-c', 'g-b'])
    // 序号跟着排序走，但画布本身一分不动
    expect(model.rows.map((row) => row.order)).toEqual([1, 2, 3, 4])
    expect(JSON.stringify({ nodes, groups })).toBe(snapshot)
  })
})

describe('歧义分组一律跳过并说明原因', () => {
  const one = (parts: { nodes?: CanvasNode[]; edges?: Edge[]; groups?: CanvasGroup[] }) =>
    deriveRows({ nodes: parts.nodes ?? [node('img', 'image')], edges: parts.edges ?? [], groups: parts.groups ?? [] })

  it('组内图片与视频之间没有连线', () => {
    const model = one({
      nodes: [node('img', 'image'), node('vid', 'video')],
      groups: [group('g1', ['img', 'vid'])],
    })
    expect(model.rows).toEqual([])
    expect(model.skipped).toHaveLength(1)
    expect(model.skipped[0].groupId).toBe('g1')
    expect(model.skipped[0].reason).toContain('连线')
  })

  it('组内有两个图片节点', () => {
    const model = one({
      nodes: [node('img1', 'image'), node('img2', 'image')],
      groups: [group('g1', ['img1', 'img2'])],
    })
    expect(model.rows).toEqual([])
    expect(model.skipped[0].reason).toContain('图片节点')
  })

  it('组内有两个视频节点', () => {
    const model = one({
      nodes: [node('img', 'image'), node('v1', 'video'), node('v2', 'video')],
      edges: [edge('img', 'v1')],
      groups: [group('g1', ['img', 'v1', 'v2'])],
    })
    expect(model.skipped[0].reason).toContain('视频节点')
  })

  it('组内没有图片节点（只有视频）', () => {
    const model = one({ nodes: [node('v1', 'video')], groups: [group('g1', ['v1'])] })
    expect(model.skipped[0].reason).toContain('图片节点')
  })

  it('组内混入文本/音频等非镜头节点', () => {
    const model = one({
      nodes: [node('img', 'image'), node('txt', 'text')],
      groups: [group('g1', ['img', 'txt'])],
    })
    expect(model.skipped[0].reason).toContain('非图片')
  })

  it('分组成员已被删除', () => {
    const model = one({
      nodes: [node('img', 'image')],
      groups: [group('g1', ['img', 'gone'])],
    })
    expect(model.skipped[0].reason).toContain('不存在')
  })

  it('分组成员重复登记', () => {
    const model = one({ nodes: [node('img', 'image')], groups: [group('g1', ['img', 'img'])] })
    expect(model.skipped[0].reason).toContain('重复')
  })

  it('旧分组没有成员列表：不猜节点', () => {
    const model = one({ nodes: [node('img', 'image')], groups: [group('g1', [])] })
    expect(model.skipped[0].reason).toContain('成员')
  })

  it('同一节点被两个分组认领：两个分组都跳过并互相点名', () => {
    const model = deriveRows({
      nodes: [node('img', 'image')],
      edges: [],
      groups: [group('g1', ['img'], { x: 0, y: 0 }, '镜头甲'), group('g2', ['img'], { x: 0, y: 100 }, '镜头乙')],
    })
    expect(model.rows).toEqual([])
    expect(model.skipped.map((item) => item.groupId).sort()).toEqual(['g1', 'g2'])
    const g1 = model.skipped.find((item) => item.groupId === 'g1')
    expect(g1?.reason).toContain('镜头乙')
  })
})

describe('真实状态标签', () => {
  it('idle 且有素材＝已导入，idle 无素材＝未生成', () => {
    expect(nodeStatusLabel('idle', true)).toBe('已导入')
    expect(nodeStatusLabel('idle', false)).toBe('未生成')
  })

  it('执行中的状态即使有旧素材也不伪装成成功', () => {
    expect(nodeStatusLabel('queued', true)).toBe('排队中')
    expect(nodeStatusLabel('running', true)).toBe('生成中')
    expect(nodeStatusLabel('failed', true)).toBe('生成失败')
  })

  it('succeeded 但没有产物时如实说「无产物」，不谎称已生成', () => {
    expect(nodeStatusLabel('succeeded', true)).toBe('已生成')
    expect(nodeStatusLabel('succeeded', false)).toBe('无产物')
  })

  it('有任务或排队/生成中的行算忙碌（保存必须拒绝）', () => {
    const base = {
      groupId: 'g', name: '镜头', order: 1, imageNodeId: 'img', videoNodeId: null,
      imagePrompt: '', videoPrompt: '', imageStatus: 'idle' as const, videoStatus: null,
    }
    expect(isRowBusy({ ...base })).toBe(false)
    expect(isRowBusy({ ...base, imageTaskId: 'task-1' })).toBe(true)
    expect(isRowBusy({ ...base, imageStatus: 'queued' })).toBe(true)
    expect(isRowBusy({ ...base, videoStatus: 'running' })).toBe(true)
    expect(isRowBusy({ ...base, imageStatus: 'succeeded' })).toBe(false)
  })
})

describe('分镜表派生：可选 1 个配音节点', () => {
  const dubbing = (patch: Partial<CanvasNode['data']> = {}, position = { x: 0, y: 0 }) =>
    node('aud', 'audio', { prompt: '雨停之前，你先别走。', modelId: 'aud-a', voice: 'v-calm', ...patch }, position)

  it('仅图片 + 配音也能派生，台词/模型/音色/状态全部来自那个 audio 节点', () => {
    const model = deriveRows({
      nodes: [
        node('img', 'image', { prompt: '镜头：她回头' }),
        dubbing({ assetId: 'asset-aud', status: 'succeeded' }, { x: 500, y: 0 }),
      ],
      edges: [],
      groups: [group('g1', ['img', 'aud'])],
    })

    expect(model.skipped).toEqual([])
    expect(model.rows).toHaveLength(1)
    const row = model.rows[0]
    expect(row.imageNodeId).toBe('img')
    expect(row.videoNodeId).toBeNull()
    expect(row.audioNodeId).toBe('aud')
    expect(row.audioPrompt).toBe('雨停之前，你先别走。')
    expect(row.audioModelId).toBe('aud-a')
    expect(row.audioVoice).toBe('v-calm')
    expect(row.audioStatus).toBe('succeeded')
    expect(row.audioAssetId).toBe('asset-aud')
  })

  it('图片 + 视频 + 配音是最完整的镜头形态，仍然只算一行', () => {
    const model = deriveRows({
      nodes: [node('img', 'image'), node('vid', 'video'), dubbing()],
      edges: [edge('img', 'vid')],
      groups: [group('g1', ['img', 'vid', 'aud'])],
    })
    expect(model.skipped).toEqual([])
    expect(model.rows).toHaveLength(1)
    expect(model.rows[0]).toMatchObject({ imageNodeId: 'img', videoNodeId: 'vid', audioNodeId: 'aud' })
  })

  it('没有配音节点时 audio 字段为空，旧镜头完全兼容', () => {
    const model = deriveRows({
      nodes: [node('img', 'image')],
      edges: [],
      groups: [group('g1', ['img'])],
    })
    expect(model.rows[0]).toMatchObject({ audioNodeId: null, audioPrompt: '', audioStatus: null })
    expect(model.rows[0].audioAssetId).toBeUndefined()
    expect(model.rows[0].audioModelId).toBeUndefined()
  })

  it('组内有两个音频节点：整组跳过，不猜哪个是这一镜的配音', () => {
    const model = deriveRows({
      nodes: [node('img', 'image'), node('a1', 'audio'), node('a2', 'audio')],
      edges: [],
      groups: [group('g1', ['img', 'a1', 'a2'])],
    })
    expect(model.rows).toEqual([])
    expect(model.skipped).toHaveLength(1)
    expect(model.skipped[0].reason).toContain('音频节点')
  })

  it('文本等其它类型混进组里仍然跳过（不因为支持配音就放宽）', () => {
    const model = deriveRows({
      nodes: [node('img', 'image'), node('txt', 'text'), dubbing()],
      edges: [],
      groups: [group('g1', ['img', 'txt', 'aud'])],
    })
    expect(model.rows).toEqual([])
    expect(model.skipped[0].reason).toContain('非图片')
  })

  it('配音节点被另一个分组也认领时，两个分组都跳过', () => {
    const model = deriveRows({
      nodes: [node('img', 'image'), dubbing()],
      edges: [],
      groups: [group('g1', ['img', 'aud'], { x: 0, y: 0 }), group('g2', ['aud'], { x: 0, y: 100 })],
    })
    expect(model.rows).toEqual([])
    expect(model.skipped.map((item) => item.groupId).sort()).toEqual(['g1', 'g2'])
  })

  it('配音在生成中：整行算忙碌（添加与保存都必须拒绝）', () => {
    const model = deriveRows({
      nodes: [node('img', 'image'), dubbing({ status: 'running', taskId: 'task-aud' })],
      edges: [],
      groups: [group('g1', ['img', 'aud'])],
    })
    expect(isRowBusy(model.rows[0])).toBe(true)
  })
})

describe('配音状态文案：旧产物只称「已有音频」', () => {
  it('idle + 有产物＝已有音频，不谎称已完成', () => {
    expect(audioStatusLabel('idle', true)).toBe('已有音频')
    expect(audioStatusLabel('idle', false)).toBe('未生成')
  })

  it('排队/生成/失败保留真实状态', () => {
    expect(audioStatusLabel('queued', true)).toBe('排队中')
    expect(audioStatusLabel('running', true)).toBe('生成中')
    expect(audioStatusLabel('failed', true)).toBe('生成失败')
  })

  it('succeeded 且有产物才是已生成，没有产物如实说「无产物」', () => {
    expect(audioStatusLabel('succeeded', true)).toBe('已生成')
    expect(audioStatusLabel('succeeded', false)).toBe('无产物')
  })
})
