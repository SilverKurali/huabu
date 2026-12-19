import { describe, expect, it } from 'vitest'

import type { StoryboardTableRow } from './rows'
import { canRunShot, planShotRun } from './shotRun'

const row = (patch: Partial<StoryboardTableRow> = {}): StoryboardTableRow => ({
  groupId: 'g1',
  name: '镜头 01',
  order: 1,
  imageNodeId: 'img-1',
  videoNodeId: 'vid-1',
  imagePrompt: '画面',
  videoPrompt: '运动',
  imageStatus: 'idle',
  videoStatus: 'idle',
  audioNodeId: 'aud-1',
  audioPrompt: '台词',
  audioStatus: 'idle',
  ...patch,
})

const hasModel = () => true
const noModel = () => false

describe('planShotRun：该跑哪些节点', () => {
  it('三个通道都没产物时按 图 → 视频 → 配音 顺序提交', () => {
    const plan = planShotRun(row(), { hasModel })
    expect(plan.nodeIds).toEqual(['img-1', 'vid-1', 'aud-1'])
    expect(plan.message).toBe('')
    expect(canRunShot(plan)).toBe(true)
  })

  it('已经有产物的通道跳过，不重复扣费', () => {
    const plan = planShotRun(row({ imageAssetId: 'a-img' }), { hasModel })
    expect(plan.nodeIds).toEqual(['vid-1', 'aud-1'])
    expect(plan.done).toEqual(['image'])
  })

  it('没有视频节点的纯图片分镜：video 进 absent，不算 blocker', () => {
    const plan = planShotRun(row({ videoNodeId: null }), { hasModel })
    expect(plan.nodeIds).toEqual(['img-1', 'aud-1'])
    expect(plan.absent).toEqual(['video'])
    expect(plan.blockers).toEqual([])
  })

  it('没有配音节点时 audio 进 absent', () => {
    const plan = planShotRun(row({ audioNodeId: null }), { hasModel })
    expect(plan.absent).toEqual(['audio'])
  })
})

describe('planShotRun：跑不了时要说清为什么', () => {
  it('节点没选模型 → 该通道进 blockers，且不提交给运行器', () => {
    const plan = planShotRun(row(), { hasModel: noModel })
    expect(plan.nodeIds).toEqual([])
    expect(plan.blockers.map((item) => item.channel)).toEqual(['image', 'video', 'audio'])
    expect(plan.blockers[0].reason).toContain('还没选模型')
    expect(canRunShot(plan)).toBe(false)
  })

  it('只有配音没选模型时，图与视频照常提交', () => {
    const plan = planShotRun(row(), { hasModel: (id) => id !== 'aud-1' })
    expect(plan.nodeIds).toEqual(['img-1', 'vid-1'])
    expect(plan.blockers).toEqual([{ channel: 'audio', reason: '配音节点还没选模型' }])
    // 有能跑的就不算失败，message 留空
    expect(plan.message).toBe('')
  })

  it('这一镜正在忙时全部进 blockers，不重复提交', () => {
    const plan = planShotRun(row(), { hasModel, busy: true })
    expect(plan.nodeIds).toEqual([])
    expect(plan.blockers[0].reason).toContain('正在生成中')
  })

  it('一个都跑不了时 message 拼出全部原因，不是一句"不能跑"', () => {
    const plan = planShotRun(row(), { hasModel: noModel })
    expect(plan.message).toContain('图片节点还没选模型')
    expect(plan.message).toContain('视频节点还没选模型')
    expect(plan.message).toContain('配音节点还没选模型')
  })

  it('产物都齐了 → 说明"没有要跑的"，而不是报错', () => {
    const plan = planShotRun(
      row({ imageAssetId: 'a', videoAssetId: 'b', audioAssetId: 'c' }),
      { hasModel },
    )
    expect(plan.nodeIds).toEqual([])
    expect(plan.done).toEqual(['image', 'video', 'audio'])
    expect(plan.message).toContain('都齐了')
    expect(canRunShot(plan)).toBe(false)
  })

  it('既没有节点也没有产物（理论上不会出现）时也有可读文案', () => {
    const plan = planShotRun(
      row({ videoNodeId: null, audioNodeId: null, imageNodeId: '', imageAssetId: undefined }),
      { hasModel },
    )
    expect(plan.nodeIds).toEqual([])
    expect(plan.message).toBeTruthy()
  })
})

describe('planShotRun：纯函数', () => {
  it('不改入参', () => {
    const input = Object.freeze(row())
    const snapshot = JSON.stringify(input)
    planShotRun(input, { hasModel })
    expect(JSON.stringify(input)).toBe(snapshot)
  })
})
