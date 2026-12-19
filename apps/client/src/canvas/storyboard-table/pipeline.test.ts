import type { Edge } from '@xyflow/react'
import { describe, expect, it } from 'vitest'

import type { CanvasGroup, CanvasNode } from '@/store/canvas'

import { planPipeline, STAGE_ORDER } from './pipeline'
import { deriveRows, type StoryboardTableModel } from './rows'

/**
 * 用例全部用**真实的 `deriveRows`** 造输入：手搓行对象容易和真实派生口径漂移
 * （比如以为 `videoNodeId` 可以是空串、或者忘记音频节点不需要连线），
 * 那就不是在测生产线，而是在测我自己的想象。
 */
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
): CanvasGroup => ({
  id,
  name: `镜头 ${id}`,
  x: position.x,
  y: position.y,
  w: 420,
  h: 440,
  memberIds,
})

/** 一个镜头的真实构成：必有 1 张图，视频/配音各自可选 */
interface ShotSpec {
  /** 镜头标识，用来拼节点 id */
  key: string
  /** 有值 = 图已生成 */
  imageAssetId?: string
  /** 给了才有视频节点；`assetId` 决定这一镜视频是否已生成 */
  video?: { assetId?: string }
  /** 给了才有配音节点；`assetId` 决定这一镜配音是否已生成 */
  audio?: { assetId?: string }
}

const assetPatch = (assetId: string | undefined): Partial<CanvasNode['data']> => (
  assetId === undefined
    ? {}
    : { assetId, status: assetId.length > 0 ? 'succeeded' : 'idle' }
)

function buildTable(specs: readonly ShotSpec[]): StoryboardTableModel {
  const nodes: CanvasNode[] = []
  const edges: Edge[] = []
  const groups: CanvasGroup[] = []

  specs.forEach((spec, index) => {
    const imageId = `img-${spec.key}`
    const members = [imageId]
    nodes.push(node(imageId, 'image', { prompt: spec.key, ...assetPatch(spec.imageAssetId) }))

    if (spec.video) {
      const videoId = `vid-${spec.key}`
      nodes.push(node(videoId, 'video', assetPatch(spec.video.assetId)))
      // 图片→视频的连线是 deriveRows 认镜头的必要条件
      edges.push(edge(imageId, videoId))
      members.push(videoId)
    }
    if (spec.audio) {
      const audioId = `aud-${spec.key}`
      nodes.push(node(audioId, 'audio', assetPatch(spec.audio.assetId)))
      members.push(audioId)
    }
    groups.push(group(`g-${spec.key}`, members, { x: 0, y: index * 10 }))
  })

  return deriveRows({ nodes, edges, groups })
}

const stageOf = (model: StoryboardTableModel, stage: 'image' | 'video' | 'audio') => {
  const found = planPipeline(model).stages.find((one) => one.stage === stage)
  if (!found) throw new Error(`阶段 ${stage} 不在进度里`)
  return found
}

describe('生产线：total 的口径', () => {
  it('图片按每一个镜头算，哪怕这一镜没有视频也没有配音', () => {
    const model = buildTable([{ key: 'a' }, { key: 'b' }, { key: 'c' }])

    expect(model.rows).toHaveLength(3)
    expect(stageOf(model, 'image').total).toBe(3)
    expect(stageOf(model, 'video').total).toBe(0)
    expect(stageOf(model, 'audio').total).toBe(0)
  })

  it('视频只算有视频节点的镜头，配音只算有配音节点的镜头', () => {
    const model = buildTable([
      { key: 'a', video: {}, audio: {} },
      { key: 'b', video: {} },
      // 只有图的镜头：本来就不欠视频、也不欠配音
      { key: 'c' },
    ])

    expect(stageOf(model, 'image').total).toBe(3)
    expect(stageOf(model, 'video').total).toBe(2)
    expect(stageOf(model, 'audio').total).toBe(1)
  })

  it('有镜头但没有视频节点时 video 是 0/0，且不算完成', () => {
    const model = buildTable([{ key: 'a' }, { key: 'b' }])
    const video = stageOf(model, 'video')

    expect(video.total).toBe(0)
    expect(video.done).toBe(0)
    // 关键：没有视频节点 ≠ 视频做完了，不能给绿色对勾
    expect(video.complete).toBe(false)
    expect(planPipeline(model).allComplete).toBe(false)
  })
})

describe('生产线：done 的口径', () => {
  it('一个产物都没有时 done 全为 0，next 落在图片', () => {
    const model = buildTable([{ key: 'a', video: {}, audio: {} }, { key: 'b', video: {} }])

    const plan = planPipeline(model)
    expect(plan.stages.map((one) => one.done)).toEqual([0, 0, 0])
    expect(plan.stages.map((one) => one.pending)).toEqual([2, 2, 1])
    expect(plan.next).toBe('image')
  })

  it('部分完成：各段各自记自己的产物，不相互顶替', () => {
    const model = buildTable([
      { key: 'a', imageAssetId: 'asset-a', video: { assetId: 'asset-va' }, audio: {} },
      { key: 'b', audio: { assetId: 'asset-ab' } },
    ])

    const plan = planPipeline(model)
    expect(plan.stages.map((one) => one.done)).toEqual([1, 1, 1])
    expect(stageOf(model, 'image')).toMatchObject({ total: 2, pending: 1, complete: false })
    // 视频只有 a 有节点，且已出片 → 1/1 完成；这不代表整条线完成
    expect(stageOf(model, 'video')).toMatchObject({ total: 1, pending: 0, complete: true })
    expect(stageOf(model, 'audio')).toMatchObject({ total: 2, pending: 1, complete: false })
    expect(plan.next).toBe('image')
  })

  it('全部完成：三段都 1/1 时 allComplete 为真且 next 为 null', () => {
    const model = buildTable([
      {
        key: 'a',
        imageAssetId: 'asset-a',
        video: { assetId: 'asset-va' },
        audio: { assetId: 'asset-aa' },
      },
      {
        key: 'b',
        imageAssetId: 'asset-b',
        video: { assetId: 'asset-vb' },
        audio: { assetId: 'asset-ab' },
      },
    ])

    const plan = planPipeline(model)
    expect(plan.stages.map((one) => one.stage)).toEqual([...STAGE_ORDER])
    expect(plan.stages.map((one) => one.complete)).toEqual([true, true, true])
    expect(plan.stages.map((one) => one.pending)).toEqual([0, 0, 0])
    expect(plan.allComplete).toBe(true)
    expect(plan.next).toBeNull()
    expect(plan.empty).toBe(false)
  })

  it('空串产物不算已完成（历史脏数据里出现过 assetId: ""）', () => {
    const model = buildTable([{ key: 'a', imageAssetId: '', video: { assetId: '' } }])

    expect(stageOf(model, 'image')).toMatchObject({ total: 1, done: 0, complete: false })
    expect(stageOf(model, 'video')).toMatchObject({ total: 1, done: 0, complete: false })
    expect(planPipeline(model).next).toBe('image')
  })
})

describe('生产线：next 指向下一步该点的按钮', () => {
  it('图片还欠着时 next 是 image（哪怕视频已经全出完）', () => {
    const model = buildTable([
      { key: 'a', video: { assetId: 'asset-va' }, audio: { assetId: 'asset-aa' } },
    ])

    expect(stageOf(model, 'image').pending).toBe(1)
    expect(planPipeline(model).next).toBe('image')
  })

  it('图片全做完、视频还欠着时 next 是 video', () => {
    const model = buildTable([{ key: 'a', imageAssetId: 'asset-a', video: {} }])

    expect(planPipeline(model).next).toBe('video')
  })

  it('图片与视频都做完、配音还欠着时 next 是 audio', () => {
    const model = buildTable([
      { key: 'a', imageAssetId: 'asset-a', video: { assetId: 'asset-va' }, audio: {} },
    ])

    expect(stageOf(model, 'image').complete).toBe(true)
    expect(stageOf(model, 'video').complete).toBe(true)
    expect(planPipeline(model).next).toBe('audio')
  })

  it('只有图的表：图片做完了也不指向视频（视频 0/0 不欠东西）', () => {
    const model = buildTable([{ key: 'a', imageAssetId: 'asset-a' }])

    expect(stageOf(model, 'image').complete).toBe(true)
    expect(planPipeline(model).next).toBeNull()
    // 但整条线不算完成：视频/配音 0/0 都是 false
    expect(planPipeline(model).allComplete).toBe(false)
  })
})

describe('生产线：空模型', () => {
  it('表里一个镜头都没有：三段全 0、complete 全 false、next 为 null', () => {
    const model = deriveRows({ nodes: [], edges: [], groups: [] })
    const plan = planPipeline(model)

    expect(model.rows).toHaveLength(0)
    expect(plan.empty).toBe(true)
    expect(plan.stages.map((one) => one.stage)).toEqual([...STAGE_ORDER])
    expect(plan.stages.map((one) => [one.total, one.done, one.pending])).toEqual([
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ])
    expect(plan.stages.map((one) => one.complete)).toEqual([false, false, false])
    expect(plan.next).toBeNull()
    expect(plan.allComplete).toBe(false)
  })

  it('全部分组都被跳过时同样是空表', () => {
    // 组里图片+视频却没有连线 → deriveRows 整组跳过，rows 为空
    const nodes = [node('img-x', 'image'), node('vid-x', 'video')]
    const model = deriveRows({ nodes, edges: [], groups: [group('g-x', ['img-x', 'vid-x'])] })

    expect(model.rows).toEqual([])
    expect(model.skipped).toHaveLength(1)
    const plan = planPipeline(model)
    expect(plan.empty).toBe(true)
    expect(plan.allComplete).toBe(false)
  })
})

describe('生产线：脏数据不会算出负数', () => {
  it('产物比节点还多（assetId 残留）时 pending 夹到 0，且不算完成', () => {
    const base = buildTable([
      { key: 'a', imageAssetId: 'asset-a' },
      { key: 'b', imageAssetId: 'asset-b' },
    ])
    // 运行时可能出现：配音节点被删了，但旧 assetId 还留在表里（回读/导入的历史数据）。
    // 行内容仍由 deriveRows 派生，只把这一处脏字段叠上去。
    const dirty: StoryboardTableModel = {
      ...base,
      rows: base.rows.map((row) => (
        row.order === 1 ? { ...row, audioAssetId: 'stale-audio' } : row
      )),
    }

    const audio = stageOf(dirty, 'audio')
    expect(audio.total).toBe(0)
    expect(audio.done).toBe(1)
    // done - total = -1，必须是 0 而不是 -1（否则界面会显示 "-1 待做"）
    expect(audio.pending).toBe(0)
    expect(audio.pending).toBeGreaterThanOrEqual(0)
    expect(audio.complete).toBe(false)
    expect(planPipeline(dirty).allComplete).toBe(false)
  })
})

describe('生产线：纯函数', () => {
  const deepFreeze = <T,>(value: T): T => {
    if (value !== null && typeof value === 'object') {
      Object.freeze(value)
      for (const key of Object.keys(value as Record<string, unknown>)) {
        deepFreeze((value as Record<string, unknown>)[key])
      }
    }
    return value
  }

  it('冻结入参后照样能算，且入参一个字段都不改', () => {
    const model = buildTable([
      { key: 'a', imageAssetId: 'asset-a', video: { assetId: 'asset-va' }, audio: {} },
      { key: 'b', video: {} },
    ])
    const before = JSON.stringify(model)
    const frozen = deepFreeze(model)

    // 严格模式下任何写入冻结对象都会抛 TypeError，这里不抛就说明没写
    const plan = planPipeline(frozen)

    expect(JSON.stringify(model)).toBe(before)
    expect(plan.stages.map((one) => one.pending)).toEqual([1, 1, 1])
  })

  it('同样的输入永远得到同样的输出，两次调用互不影响', () => {
    const model = buildTable([{ key: 'a', imageAssetId: 'asset-a', video: {}, audio: {} }])

    const first = planPipeline(model)
    const second = planPipeline(model)
    const untouched = second.stages[0].pending

    expect(second).toEqual(first)
    // 返回的 `stages` 是新建数组，改它不该影响下一次派生（否则等于偷偷存了状态）
    first.stages[0].pending = untouched + 99
    expect(planPipeline(model).stages[0].pending).toBe(untouched)
    expect(second.stages[0].pending).toBe(untouched)
  })
})
