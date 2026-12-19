import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

import { generate, getTask, refreshBalances, refreshCredits, saveCanvas, type ModelDto } from '@/api/client'
import type { StoryboardForm } from '@/canvas/storyboard/planner'
import { useTaskStore } from '@/task/store'
import { canvasBinding, useCanvasStore, type CanvasNode } from '@/store/canvas'
import { getNodeFailure, resetNodeFailures } from './nodeFailure'
import { useRunner } from './runnerStore'

vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: vi.fn(() => ({ server: 'http://test:8000', userId: 'user-a' })),
}))

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  generate: vi.fn(), getTask: vi.fn(), saveCanvas: vi.fn(),
  refreshBalances: vi.fn(), refreshCredits: vi.fn(),
}))

function node(id: string, kind: CanvasNode['data']['kind'], patch = {}): CanvasNode {
  return { id, type: kind, position: { x: 0, y: 0 },
    data: { kind, title: id, status: 'idle', modelId: `mock-${kind}`, prompt: '制作内容', ...patch } }
}
function setup(nodes: CanvasNode[], pairs: string[][]) {
  useCanvasStore.setState({ nodes, edges: pairs.map(([source, target], i) => ({ id: `e${i}`, source, target })),
    canvasId: null, groups: [], dirty: false, models: [], credits: 100 })
}
async function run() {
  const pending = useRunner.getState().run()
  await vi.runAllTimersAsync()
  await pending
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.mocked(generate).mockReset().mockImplementation(async (id) => ({ task_id: id, credits_left: 100, credit_cost: 0 }))
  vi.mocked(getTask).mockReset().mockImplementation(async (id) => ({ id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 0 }))
  useRunner.getState().reset()
  useTaskStore.setState({ notices: [], drawerOpen: false, activeId: null })
  resetNodeFailures()
  vi.mocked(saveCanvas).mockReset()
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 55, freeCredits: 0, freeWallet: null })
  vi.mocked(refreshCredits).mockReset().mockResolvedValue(55)
})
afterEach(() => { vi.useRealTimers() })

describe('真实批量执行器使用模拟生成 API', () => {
  it('把文本产物交给图片和配音，而不是只传图片', async () => {
    setup([node('t', 'text'), node('i', 'image'), node('a', 'audio')], [['t', 'i'], ['t', 'a']])
    await run()
    expect(vi.mocked(generate).mock.calls.map(([id, , , refs]) => [id, refs])).toEqual([
      ['t', []], ['i', ['asset-t']], ['a', ['asset-t']],
    ])
    expect(useRunner.getState().failed).toEqual([])
  })

  it('已有图片不需要重新生成就能作为视频参考', async () => {
    setup([node('i', 'image', { modelId: undefined, assetId: 'existing-image', status: 'succeeded' }), node('v', 'video')], [['i', 'v']])
    await run()
    expect(vi.mocked(generate).mock.calls.map(([id, , , refs]) => [id, refs])).toEqual([['v', ['existing-image']]])
  })

  it('只有上游输入也能执行下游；转写结果按文本继续传递', async () => {
    setup([node('a', 'audio'), node('s', 'transcribe', { prompt: '' }), node('t', 'text', { prompt: '' })], [['a', 's'], ['s', 't']])
    await run()
    expect(vi.mocked(generate).mock.calls.map(([id, , , refs]) => [id, refs])).toEqual([
      ['a', []], ['s', ['asset-a']], ['t', ['asset-s']],
    ])
  })

  it('上游重试失败仍保留选中的历史产物，下游可以继续', async () => {
    setup([node('t', 'text', { assetId: 'stale-text' }), node('a', 'audio'), node('i', 'image')], [['t', 'a']])
    vi.mocked(getTask).mockImplementation(async (id) => ({ id, status: id === 't' ? 'failed' : 'succeeded', asset_id: `asset-${id}`, error_message: '模拟失败', error_code: null, credit_cost: 0 }))
    await run()
    expect(vi.mocked(generate).mock.calls.map(([id]) => id)).toEqual(['t', 'i', 'a'])
    expect(vi.mocked(generate).mock.calls.find(([id]) => id === 'a')?.[3]).toEqual(['stale-text'])
    expect(useCanvasStore.getState().nodes.find((n) => n.id === 'a')?.data.status).toBe('succeeded')
  })

  it('转文字节点手动选的音频与批量运行共用', async () => {
    setup([node('s', 'transcribe', { prompt: '', refAssetIds: ['uploaded-audio'] })], [])
    await run()
    expect(vi.mocked(generate).mock.calls[0]?.[3]).toEqual(['uploaded-audio'])
  })

  it('保存失败时不提交任何生成请求，运行状态能恢复', async () => {
    setup([node('i', 'image')], [])
    useCanvasStore.setState({ canvasId: 'canvas', dirty: true })
    vi.mocked(saveCanvas).mockRejectedValueOnce(new Error('保存失败'))
    await run()
    expect(generate).not.toHaveBeenCalled()
    expect(useRunner.getState().running).toBe(false)
    expect(useRunner.getState().failed.length).toBeGreaterThan(0)
  })

  it('取消后不再提交下游，不把未执行节点计为已完成', async () => {
    setup([node('t', 'text'), node('a', 'audio')], [['t', 'a']])
    vi.mocked(getTask).mockImplementation(async (id) => {
      useRunner.getState().cancel()
      return { id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 0 }
    })
    await run()
    expect(vi.mocked(generate).mock.calls.map(([id]) => id)).toEqual(['t'])
    expect(useRunner.getState().done).toBe(1)
    expect(useRunner.getState().running).toBe(false)
  })
  it('手动任务正在运行时批量运行不能重复提交', async () => {
    setup([node('i', 'image', { status: 'running', taskId: 'manual-task' })], [])
    await run()
    expect(generate).not.toHaveBeenCalled()
    expect(useRunner.getState().failed.join()).toContain('生成')
  })
  it('节点派生译文，任务通知保留服务端原始失败原因', async () => {
    setup([node('i', 'image')], [])
    vi.mocked(getTask).mockResolvedValue({ id: 'i', status: 'failed', asset_id: null, error_code: 'mock_failure', error_message: 'rate limit exceeded', credit_cost: 0 })
    await run()
    expect(useRunner.getState().failed.join()).toContain('请求太频繁，稍等片刻再试')
    expect(getNodeFailure('i')?.reason).toBe('请求太频繁，稍等片刻再试')
    expect(getNodeFailure('i')?.kind).toBe('retry-later')
    expect(useTaskStore.getState().notices[0]?.errorMessage).toBe('rate limit exceeded')
  })
  it('欠款时不提交任何批量任务，提示充值', async () => {
    setup([node('i', 'image')], [])
    useCanvasStore.setState({ credits: -15 })
    await run()
    expect(generate).not.toHaveBeenCalled()
    expect(useRunner.getState().running).toBe(false)
    expect(useRunner.getState().failed.join()).toContain('欠 15 积分')
  })
  it('新一轮任务开始时清掉上一轮遗留的结算警告', async () => {
    setup([node('i', 'image', { billingWarning: '上一轮的未收差额' })], [])
    await run()
    const after_submit_clear = useCanvasStore.getState().nodes[0].data.billingWarning
    // 成功的任务不会带回旧警告：提交时清空，结束后以服务端结果为准（这里没有 warning）
    expect(after_submit_clear).toBeUndefined()
  })
  it('批量失败时清掉旧的结算警告', async () => {
    setup([node('i', 'image', { billingWarning: '上一轮的未收差额' })], [])
    vi.mocked(generate).mockRejectedValueOnce(new Error('提交失败'))
    await run()
    const data = useCanvasStore.getState().nodes[0].data
    expect(data.status).toBe('failed')
    expect(data.billingWarning).toBeUndefined()
    expect(useRunner.getState().failed).toHaveLength(1)
  })
  it('每个任务结束后重新拉取余额，并展示未收差额警告', async () => {
    setup([node('t', 'text'), node('a', 'audio')], [['t', 'a']])
    const warning = '本次按用量应扣 9 积分（预扣 2），差额 7 积分因余额不足暂未收取；生成结果已保留。'
    vi.mocked(getTask).mockImplementation(async (id) => ({
      id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null,
      credit_cost: 2,
      billing: {
        version: 1, mode: 'metered', settlement: 'uncollected', prepaid: 2, actual: 9,
        charged: 2, uncollected: 7, refunded: 0, extra_charged: 0,
        input_tokens: 0, output_tokens: 8334, warning,
      },
    }))
    await run()

    expect(refreshBalances).toHaveBeenCalledTimes(2)
    expect(useCanvasStore.getState().credits).toBe(55)
    const run_state = useRunner.getState()
    expect(run_state.failed).toEqual([])
    expect(run_state.warnings).toHaveLength(2)
    expect(run_state.warnings[0]).toContain('暂未收取')
    const first = useCanvasStore.getState().nodes.find((n) => n.id === 't')
    expect(first?.data.status).toBe('succeeded')
    expect(first?.data.billingWarning).toBe(warning)
  })
  it('提交时把任务 id 写回节点，刷新后还能恢复轮询', async () => {
    setup([node('i', 'image')], [])
    let seen: string | undefined
    vi.mocked(getTask).mockImplementation(async (id) => {
      seen = useCanvasStore.getState().nodes.find((n) => n.id === id)?.data.taskId
      return { id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 0 }
    })
    await run()
    expect(seen).toBe('i')
    expect(useCanvasStore.getState().nodes[0].data.taskId).toBeUndefined()
  })
  it('停止只停后续：当前任务等到终态记成功，不把仍在跑的节点标失败', async () => {
    setup([node('t', 'text'), node('a', 'audio')], [['t', 'a']])
    vi.mocked(getTask).mockImplementation(async (id) => {
      if (id === 't') useRunner.getState().cancel()
      return { id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 0 }
    })
    await run()
    expect(vi.mocked(generate).mock.calls.map(([id]) => id)).toEqual(['t'])
    expect(useCanvasStore.getState().nodes.find((n) => n.id === 't')?.data.status).toBe('succeeded')
    expect(useCanvasStore.getState().nodes.find((n) => n.id === 'a')?.data.status).toBe('idle')
    expect(useRunner.getState().failed).toEqual([])
  })
  it('保存期间同一张图重新装载：旧运行一个任务都不提交', async () => {
    setup([node('t', 'text')], [])
    useCanvasStore.setState({ canvasId: 'canvas-a' })
    let resolveSave!: (value: unknown) => void
    vi.mocked(saveCanvas).mockReturnValue(new Promise((res) => { resolveSave = res }) as never)

    const pending = useRunner.getState().run()
    await vi.advanceTimersByTimeAsync(0)
    // 保存还在飞的时候，同一张图被重新装载（canvasEpoch++，canvasId 没变）
    useCanvasStore.getState().loadFromServer({
      canvas_id: 'canvas-a', name: 'A', version: 5,
      viewport: {}, nodes: [], edges: [],
    } as never)
    resolveSave({ canvas_id: 'canvas-a', name: 'A', version: 5, viewport: {}, nodes: [], edges: [] })
    await vi.runAllTimersAsync()
    await pending

    expect(vi.mocked(generate)).not.toHaveBeenCalled()
    expect(useRunner.getState().running).toBe(false)
  })

  it('运行中切走画布后不再调度旧图的后续节点', async () => {
    setup([node('t', 'text'), node('a', 'audio')], [['t', 'a']])
    useCanvasStore.setState({ canvasId: 'canvas-a' })
    vi.mocked(saveCanvas).mockResolvedValue({ canvas_id: 'canvas-a', name: 'A', version: 2, viewport: {}, nodes: [], edges: [] })
    vi.mocked(getTask).mockImplementation(async (id) => {
      // 第一个任务在等的时候用户切到了另一块画布
      useCanvasStore.getState().loadFromServer({ canvas_id: 'canvas-b', name: 'B', version: 1,
        viewport: {}, nodes: [], edges: [] })
      return { id, status: 'succeeded', asset_id: `asset-${id}`, error_code: null, error_message: null, credit_cost: 0 }
    })
    await run()
    expect(vi.mocked(generate).mock.calls.map(([id]) => id)).toEqual(['t'])
    expect(useRunner.getState().running).toBe(false)
  })
})

describe('混合批量的按通道判定', () => {
  const freeImage: ModelDto = {
    id: 'mock-image', provider: 'mock', display_name: '免费图片', kind: 'image',
    credit_rate: 0, is_free: true, free_credit_rate: 1, supports_reference: false,
  }
  const paidAudio: ModelDto = {
    id: 'mock-audio', provider: 'mock', display_name: '付费配音', kind: 'audio',
    credit_rate: 5, is_free: false, supports_reference: false,
  }
  function mixed(credits: number, freeCredits: number) {
    setup([node('i', 'image'), node('a', 'audio')], [])
    useCanvasStore.setState({ credits, freeCredits, models: [freeImage, paidAudio] })
    // 服务端回执带的是两个钱包当前的真实余额（与本次走哪个通道无关）
    vi.mocked(generate).mockImplementation(async (id) => {
      const now = useCanvasStore.getState()
      return { task_id: id, credits_left: now.credits, free_credits_left: now.freeCredits, credit_cost: 0 }
    })
  }

  it('付费欠款只拦付费节点，免费节点照常提交', async () => {
    // 免费节点结算后的刷新不会把付费欠款洗掉
    vi.mocked(refreshBalances).mockResolvedValue({ credits: -15, freeCredits: 40, freeWallet: null })
    mixed(-15, 40)
    await run()
    expect(vi.mocked(generate).mock.calls.map(([id]) => id)).toEqual(['i'])
    const failed = useRunner.getState().failed
    expect(failed).toHaveLength(1)
    // 失败项带上节点标题与付费通道的原因
    expect(failed[0]).toContain('a')
    expect(failed[0]).toContain('付费欠 15 积分，充值后可继续')
    expect(useCanvasStore.getState().nodes.find((n) => n.id === 'i')?.data.status).toBe('succeeded')
    expect(useCanvasStore.getState().nodes.find((n) => n.id === 'a')?.data.status).toBe('failed')
  })

  it('免费额度不足但付费够兜底：两个节点都提交，免费节点带兜底提示（服务端同规则）', async () => {
    vi.mocked(refreshBalances).mockResolvedValue({ credits: 100, freeCredits: 0, freeWallet: null })
    mixed(100, 0)
    await run()
    expect(vi.mocked(generate).mock.calls.map(([id]) => id)).toEqual(['i', 'a'])
    // 免费节点的兜底说明进警告区，不是失败
    const warnings = useRunner.getState().warnings
    expect(warnings.some((w) => w.includes('i') && w.includes('半价兜底'))).toBe(true)
    expect(useRunner.getState().failed).toHaveLength(0)
  })

  it('免费额度不足且付费也扣不动兜底：免费节点拦截，付费节点照常提交', async () => {
    vi.mocked(refreshBalances).mockResolvedValue({ credits: 0, freeCredits: 0, freeWallet: null })
    mixed(0, 0)
    await run()
    expect(vi.mocked(generate).mock.calls.map(([id]) => id)).toEqual(['a'])
    const failed = useRunner.getState().failed
    expect(failed).toHaveLength(1)
    expect(failed[0]).toContain('i')
    expect(failed[0]).toContain('免费额度已用完，付费积分也不够兜底')
  })
})

describe('R4 回归：真实分镜产物的参考引用', () => {
  const REF = '3f7c5a10-2b4d-4f8e-9a1c-5d6e7f8a9b0c'

  it('两个 image 各带同一个角色 id；两个 video 只接自己的 image 产物', async () => {
    const models: ModelDto[] = [
      { id: 'mock-image', uid: 'uid-img', provider: 'p', display_name: '图片', kind: 'image', credit_rate: 0, supports_reference: true },
      { id: 'mock-video', uid: 'uid-vid', provider: 'p', display_name: '视频', kind: 'video', credit_rate: 0, supports_reference: true },
    ]
    useCanvasStore.setState({
      nodes: [], edges: [], groups: [], canvasId: 'canvas-r4', dirty: false,
      models: [], modelsLoaded: false, credits: 100, canUndo: false, canRedo: false,
    })
    const bind = canvasBinding()
    expect(bind).not.toBeNull()

    // 用真实的 planner + store 插入产物，而不是手搓节点参数
    const form: StoryboardForm = {
      script: '', context: '', mode: 'image-video',
      imageModelId: 'uid-img', videoModelId: 'uid-vid',
      referenceAssetId: REF,
      shots: [
        { id: 's1', title: '', prompt: '第一镜', motion: '' },
        { id: 's2', title: '', prompt: '第二镜', motion: '' },
      ],
    }
    const inserted = useCanvasStore.getState().insertStoryboard(
      form, { x: 0, y: 0 }, models, bind!, [{ id: REF, kind: 'image' }],
    )
    expect(inserted.ok).toBe(true)
    const [img1, vid1, img2, vid2] = useCanvasStore.getState().nodes
    expect(img1.data.kind).toBe('image')
    expect(vid2.data.kind).toBe('video')

    // 插入把画布标脏：运行前会强制保存一次，保存失败会直接停下不提交
    vi.mocked(saveCanvas).mockReset().mockResolvedValue({
      canvas_id: 'canvas-r4', name: '画布', version: 2, viewport: {}, nodes: [], edges: [],
    } as never)
    await run()

    // 调度顺序由 topoOrder 决定（同层按插入序），这里按节点核对实际发出的参数
    const calls = vi.mocked(generate).mock.calls.map(([id, modelId, , refs]) => ({ id, modelId, refs }))
    const byNode = new Map(calls.map((call) => [call.id, call]))
    expect(calls).toHaveLength(4)
    expect(useRunner.getState().failed).toEqual([])

    // 两个 image 都真实发送同一个角色 id（不是把名字拼进 prompt 冒充参考）
    expect(byNode.get(img1.id)).toEqual({ id: img1.id, modelId: 'uid-img', refs: [REF] })
    expect(byNode.get(img2.id)).toEqual({ id: img2.id, modelId: 'uid-img', refs: [REF] })
    // 两个 video 只接各自 image 的产物，永远不直接收到共用角色图
    expect(byNode.get(vid1.id)).toEqual({ id: vid1.id, modelId: 'uid-vid', refs: [`asset-${img1.id}`] })
    expect(byNode.get(vid2.id)).toEqual({ id: vid2.id, modelId: 'uid-vid', refs: [`asset-${img2.id}`] })
    for (const videoId of [vid1.id, vid2.id]) {
      expect(byNode.get(videoId)?.refs).not.toContain(REF)
    }
    // 产物写回节点，后续保存/刷新仍带着同一份引用
    const after = useCanvasStore.getState().nodes
    expect(after.find((node) => node.id === img1.id)?.data.refAssetIds).toEqual([REF])
    expect(after.find((node) => node.id === vid1.id)?.data.refAssetIds).toBeUndefined()
  })
})
