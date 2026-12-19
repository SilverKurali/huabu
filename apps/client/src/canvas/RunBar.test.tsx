import { readFileSync } from 'node:fs'

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, generate, type ModelDto } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { canvasBinding, useCanvasStore, type CanvasNode } from '@/store/canvas'
import { currentToken } from '@/store/identity'
import { PLACEHOLDER_PROMPTS } from '@/store/templates'

import { resetNodeFailures, setNodeFailure } from './nodeFailure'
import { useRunner, type RunMode } from './runnerStore'
import { RunBar } from './RunBar'
import { buildAudioBatchPlan, planAudioBatch } from './storyboard-table/audioBatch'
import { buildImageBatchPlan, planImageBatch } from './storyboard-table/imageBatch'
import { buildVideoBatchPlan, planVideoBatch } from './storyboard-table/videoBatch'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  generate: vi.fn(),
}))

const topBarCss = readFileSync('src/canvas/TopBar.css', 'utf8')
const initialFlushSave = useCanvasStore.getState().flushSave

function runnableNode(patch: Partial<CanvasNode['data']> = {}): CanvasNode {
  return {
    id: 'a', type: 'image', position: { x: 0, y: 0 },
    data: {
      kind: 'image', title: '主视觉', status: 'idle', modelId: 'mock-image', prompt: '制作内容',
      ...patch,
    },
  }
}

function seedRun(nodes: CanvasNode[], pairs: string[][] = []) {
  useCanvasStore.setState({
    nodes,
    edges: pairs.map(([source, target], index) => ({ id: `e${index}`, source, target })),
    groups: [], canvasId: null, dirty: false, models: [], credits: 100, freeCredits: 0,
    freeWallet: null, flushSave: initialFlushSave,
  })
}

function openFailureList(count = 1) {
  render(<RunBar />)
  fireEvent.click(screen.getByRole('button', { name: `${count} 个失败` }))
  const panel = screen.getByRole('dialog', { name: '失败项' })
  return panel.querySelector('.tb-failure-list')!
}

function setFailureState(failureItems: { reason: string; nodeId?: string }[], mode: RunMode = 'canvas') {
  useRunner.setState({
    running: false, mode, failed: failureItems.map((item) => item.reason), failureItems,
  })
}

async function runAndOpenFailureList() {
  await useRunner.getState().run()
  expect(generate).not.toHaveBeenCalled()
  return openFailureList()
}

const storyboardModels: ModelDto[] = [
  {
    id: 'image-model', uid: 'image-model', provider: 'mock', display_name: '图片模型', kind: 'image',
    credit_rate: 0, supports_reference: true,
  },
  {
    id: 'video-model', uid: 'video-model', provider: 'mock', display_name: '视频模型', kind: 'video',
    credit_rate: 0, supports_reference: true,
  },
  {
    id: 'audio-model', uid: 'audio-model', provider: 'mock', display_name: '配音模型', kind: 'audio',
    credit_rate: 0, supports_reference: false, voices: [{ id: 'voice-a', label: '测试音色' }],
  },
]

function storyboardNode(
  id: string,
  kind: CanvasNode['data']['kind'],
  title: string,
  patch: Partial<CanvasNode['data']> = {},
): CanvasNode {
  return {
    id, type: kind, position: { x: 0, y: 0 },
    data: { kind, title, status: 'idle', modelId: `${kind}-model`, prompt: '制作内容', ...patch },
  }
}

function seedStoryboard(mode: Exclude<RunMode, 'canvas'>) {
  localStorage.setItem('huabu_server', 'http://test:8000')
  localStorage.setItem('huabu_token', [
    btoa(JSON.stringify({ alg: 'none', typ: 'JWT' })),
    btoa(JSON.stringify({ sub: 'user-a' })).replace(/=+$/, ''),
    'sig',
  ].join('.'))
  const source = storyboardNode('source-image', 'image', '源图节点', {
    assetId: 'asset-image', status: 'succeeded',
  })
  const target = mode === 'images'
    ? storyboardNode('image-node', 'image', '图片节点标题')
    : mode === 'videos'
      ? storyboardNode('video-node', 'video', '视频节点标题')
      : storyboardNode('audio-node', 'audio', '配音节点标题', { voice: 'voice-a' })
  const nodes = mode === 'images' ? [target] : [source, target]
  useCanvasStore.setState({
    nodes,
    edges: mode === 'videos' ? [{ id: 'e1', source: source.id, target: target.id }] : [],
    groups: [{ id: 'g1', name: '分镜行标题', x: 0, y: 0, w: 420, h: 440, memberIds: nodes.map((node) => node.id) }],
    canvasId: 'canvas-storyboard', dirty: false, models: storyboardModels, credits: 100,
    freeCredits: 0, freeWallet: null, flushSave: vi.fn().mockResolvedValue(undefined),
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-storyboard', projectId: 'p' })
  return target.id
}

async function runStoryboardFailure(mode: Exclude<RunMode, 'canvas'>) {
  const targetId = seedStoryboard(mode)
  vi.mocked(generate).mockRejectedValue(new ApiError('bad_request', '提交被拒', 400))
  const state = useCanvasStore.getState()
  const context = {
    nodes: state.nodes, edges: state.edges, groups: state.groups, models: state.models,
    credits: state.credits, freeCredits: state.freeCredits,
  }
  const binding = canvasBinding()
  if (!binding) throw new Error('测试需要画布绑定')
  const shared = {
    context, binding, token: currentToken(), navigation: useProjectStore.getState().canvasId,
    freshModels: context.models,
    balances: { credits: context.credits, freeCredits: context.freeCredits },
  }

  if (mode === 'images') {
    const table = planImageBatch(context)
    const result = buildImageBatchPlan({ ...shared, items: table.items, ownedAssets: [] })
    if (!result.ok) throw new Error(result.message)
    await useRunner.getState().runStoryboardImages(result.plan)
    return { targetId, itemName: result.plan.items[0].name }
  }
  if (mode === 'videos') {
    const table = planVideoBatch(context)
    const result = buildVideoBatchPlan({
      ...shared, items: table.items, ownedAssets: [{ id: 'asset-image', kind: 'image' }],
    })
    if (!result.ok) throw new Error(result.message)
    await useRunner.getState().runStoryboardVideos(result.plan)
    return { targetId, itemName: result.plan.items[0].name }
  }
  const table = planAudioBatch(context)
  const result = buildAudioBatchPlan({ ...shared, items: table.items, ownedAssets: [] })
  if (!result.ok) throw new Error(result.message)
  await useRunner.getState().runStoryboardAudios(result.plan)
  return { targetId, itemName: result.plan.items[0].name }
}

/**
 * 运行条：整图运行与分镜批量出图共用同一条。
 *
 * 批量出图只允许**窄改文案**（进度从哪来、停止语义、结算提醒都不能变），
 * 并且"结果未确认"必须单独说，不能混进"失败"。
 */
beforeEach(() => {
  localStorage.clear()
  vi.mocked(generate).mockReset()
  useRunner.getState().reset()
  useRunner.setState({ failureItems: [] })
  resetNodeFailures()
  useCanvasStore.setState({
    nodes: [
      { id: 'a', type: 'image', position: { x: 0, y: 0 }, data: { kind: 'image', title: '主视觉', status: 'failed' } },
      { id: 'b', type: 'video', position: { x: 400, y: 0 }, data: { kind: 'video', title: '视频镜头', status: 'failed' } },
      { id: 'c', type: 'image', position: { x: 800, y: 0 }, data: { kind: 'image', title: '已成功', status: 'succeeded' } },
    ],
    edges: [],
    groups: [],
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('运行态焦点', () => {
  it('外部运行开始与结束都不抢弹窗输入焦点', () => {
    render(<><RunBar /><input aria-label="弹窗输入" /></>)
    const input = screen.getByLabelText('弹窗输入')
    act(() => input.focus())

    act(() => {
      useRunner.setState({ running: true, mode: 'canvas', total: 2, done: 0, current: '主视觉' })
    })
    expect(input).toHaveFocus()
    act(() => {
      useRunner.setState({ running: false })
    })
    expect(input).toHaveFocus()
  })

  it('从 RunBar 明确运行才聚焦停止，结束且焦点仍在停止时回到运行全部', () => {
    const run = vi.spyOn(useRunner.getState(), 'run').mockImplementation(async () => {
      useRunner.setState({ running: true, mode: 'canvas', total: 2, done: 0, current: '主视觉' })
    })
    render(<RunBar />)
    const runAll = screen.getByRole('button', { name: '运行全部' })

    fireEvent.click(runAll)
    expect(run).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: '停止后续' })).toHaveFocus()
    act(() => {
      useRunner.setState({ running: false })
    })
    expect(screen.getByRole('button', { name: '运行全部' })).toHaveFocus()
  })

  it('明确运行后用户进入弹窗输入，运行结束不抢回焦点', () => {
    vi.spyOn(useRunner.getState(), 'run').mockImplementation(async () => {
      useRunner.setState({ running: true, mode: 'canvas', total: 2, done: 0, current: '主视觉' })
    })
    render(<><RunBar /><input aria-label="弹窗输入" /></>)
    const input = screen.getByLabelText('弹窗输入')
    fireEvent.click(screen.getByRole('button', { name: '运行全部' }))
    expect(screen.getByRole('button', { name: '停止后续' })).toHaveFocus()

    act(() => input.focus())
    act(() => {
      useRunner.setState({ running: false })
    })
    expect(input).toHaveFocus()
  })
})

describe('批量出图的运行条文案', () => {
  it('整图运行时保持原文案与按钮', () => {
    useRunner.setState({
      running: true, mode: 'canvas', total: 4, done: 1, current: '图片节点',
    })
    render(<RunBar />)
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-label', '整条链路的运行进度')
    expect(screen.getByText('1/4 · 图片节点')).toBeInTheDocument()
    const stop = screen.getByRole('button', { name: '停止后续' })
    expect(stop).toBeInTheDocument()
    expect(stop).not.toHaveAttribute('title')
    fireEvent.focus(stop)
    // 服务端已支持取消未提交的任务，提示不能再写「服务端不支持取消」（审计 3-1）
    expect(screen.getByRole('tooltip')).toHaveTextContent('还没交给上游的任务会立即取消并退回预扣积分')
    expect(screen.getByRole('tooltip')).not.toHaveTextContent('服务端不支持取消')
  })

  it('批量出图时换成批量文案，停止后续语义不变', () => {
    useRunner.setState({
      running: true, mode: 'images', total: 3, done: 1, current: '镜头 #2',
    })
    const cancel = vi.spyOn(useRunner.getState(), 'cancel')
    render(<RunBar />)
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-label', '批量出图进度')
    expect(screen.getByText('批量出图 1/3 · 镜头 #2')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '停止后续' }))
    expect(cancel).toHaveBeenCalled()
    cancel.mockRestore()
  })

  it('批量生成视频时换成视频文案，停止后续语义同样不变', () => {
    useRunner.setState({
      running: true, mode: 'videos', total: 2, done: 1, current: '镜头 #1',
    })
    const cancel = vi.spyOn(useRunner.getState(), 'cancel')
    render(<RunBar />)
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-label', '批量视频进度')
    expect(screen.getByText('批量视频 1/2 · 镜头 #1')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '停止后续' }))
    expect(cancel).toHaveBeenCalled()
    cancel.mockRestore()
  })

  it('批量生成配音时换成配音文案，停止后续语义同样不变', () => {
    useRunner.setState({
      running: true, mode: 'audios', total: 2, done: 1, current: '镜头 #1',
    })
    const cancel = vi.spyOn(useRunner.getState(), 'cancel')
    render(<RunBar />)
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-label', '批量配音进度')
    expect(screen.getByText('批量配音 1/2 · 镜头 #1')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '停止后续' }))
    expect(cancel).toHaveBeenCalled()
    cancel.mockRestore()
  })

  it('结果未确认单独成一个入口，不冒充失败', () => {
    useRunner.setState({
      running: false,
      mode: 'images',
      pending: ['镜头 g-1：任务 task-1 还没返回结果（轮询超时），结果未确认；请刷新画布或到任务中心查看'],
      failed: [],
    })
    render(<RunBar />)
    expect(screen.getByRole('button', { name: '1 项结果待确认' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /个失败/ })).toBeNull()
  })

  it('汇总本轮进度与失败清单，仅重试失败节点并把焦点交给停止后续', async () => {
    useRunner.setState({
      running: false, mode: 'canvas', total: 3, done: 3,
      failed: ['主视觉：队列已满', '视频镜头：生成失败'],
      failureItems: [
        { reason: '主视觉：队列已满', nodeId: 'a' },
        { reason: '视频镜头：生成失败', nodeId: 'b' },
      ],
    })
    setNodeFailure('a', { code: 'video_queue_full' })
    const run = vi.spyOn(useRunner.getState(), 'run').mockImplementation(async () => {
      useRunner.setState({ running: true, total: 2, done: 0, current: '主视觉' })
    })
    render(<RunBar />)

    expect(screen.getByText('本轮 3/3')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '2 个失败' }))
    expect(screen.getByRole('dialog', { name: '失败项' })).toBeInTheDocument()
    expect(screen.getByText('主视觉')).toBeInTheDocument()
    expect(screen.getByText('视频镜头')).toBeInTheDocument()
    expect(screen.getByText(/上游繁忙/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '仅重试失败项（2）' }))
    expect(run).toHaveBeenCalledWith(['a', 'b'])
    expect(screen.queryByRole('dialog', { name: '失败项' })).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: '停止后续' })).toHaveFocus())
    act(() => {
      useRunner.setState({ running: false })
    })
    expect(screen.getByRole('button', { name: '运行全部' })).toHaveFocus()
  })

  it('待确认点击展开详情，单独清除后才重置并回到运行全部', () => {
    useRunner.setState({ running: false, mode: 'images', pending: ['任务 task-1 结果未确认'] })
    render(<RunBar />)
    const trigger = screen.getByRole('button', { name: '1 项结果待确认' })
    fireEvent.click(trigger)

    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('region', { name: '结果待确认详情' })).toHaveTextContent('任务 task-1 结果未确认')
    expect(useRunner.getState().pending).toEqual(['任务 task-1 结果未确认'])

    fireEvent.click(screen.getByRole('button', { name: '清除待确认' }))
    expect(useRunner.getState().pending).toEqual([])
    expect(useRunner.getState().mode).toBe('canvas')
    expect(screen.getByRole('button', { name: '运行全部' })).toHaveFocus()
  })

  it('提醒点击展开详情，不会把展开本身当成清除', () => {
    useRunner.setState({ running: false, mode: 'canvas', warnings: ['付费余额不足，已使用免费额度'] })
    render(<RunBar />)
    const trigger = screen.getByRole('button', { name: '1 项提醒' })
    fireEvent.click(trigger)

    expect(screen.getByRole('region', { name: '提醒详情' })).toHaveTextContent('付费余额不足，已使用免费额度')
    expect(useRunner.getState().warnings).toEqual(['付费余额不足，已使用免费额度'])
    fireEvent.click(screen.getByRole('button', { name: '清除提醒' }))
    expect(useRunner.getState().warnings).toEqual([])
    expect(screen.getByRole('button', { name: '运行全部' })).toHaveFocus()
  })
})

describe('运行条计数：没跑的那几个要说出来', () => {
  it('画布上还有一个内容节点（剧本）时，显示「本轮 1/1 · 1 个没跑」', async () => {
    seedRun([
      runnableNode(),
      {
        id: 's', type: 'script', position: { x: 0, y: 200 },
        data: {
          kind: 'script', title: '玄幻修仙逆袭', status: 'idle',
          prompt: '【分集大纲】第 1 集｜宗门杂役遭欺凌',
        },
      },
    ])
    render(<RunBar />)
    fireEvent.click(screen.getByRole('button', { name: '运行全部' }))
    // 只跑了图片节点：1/1，同时必须说清还有一个没参与
    expect(await screen.findByText(/本轮 1\/1 · 1 个没跑/)).toBeTruthy()
  })

  it('没有跳过节点时不加后缀', async () => {
    seedRun([runnableNode()])
    render(<RunBar />)
    fireEvent.click(screen.getByRole('button', { name: '运行全部' }))
    expect(await screen.findByText('本轮 1/1')).toBeTruthy()
  })
})

describe('运行器级失败原因', () => {
  it('没有可重试节点时，禁用原因可通过外层焦点读取', async () => {
    seedRun([
      runnableNode(),
      { ...runnableNode({ kind: 'video', title: '视频镜头', modelId: 'mock-video' }), id: 'b', type: 'video' },
    ], [['a', 'b'], ['b', 'a']])
    await runAndOpenFailureList()
    const retry = screen.getByRole('button', { name: '仅重试失败项（0）' })

    expect(retry).toBeDisabled()
    fireEvent.focus(retry.parentElement!)
    expect(screen.getByRole('tooltip')).toHaveTextContent('没有可重试的失败节点')
  })

  it('循环连线没有失败节点时仍显示拓扑错误，且纯运行器失败不能重试', async () => {
    seedRun([
      runnableNode(),
      { ...runnableNode({ kind: 'video', title: '视频镜头', modelId: 'mock-video' }), id: 'b', type: 'video' },
    ], [['a', 'b'], ['b', 'a']])
    const reason = '画布存在循环连线，无法确定执行顺序'
    const list = await runAndOpenFailureList()
    expect(list).toHaveTextContent(reason)
    expect(useRunner.getState().failureItems).toEqual([{ reason }])
    expect(screen.getByRole('button', { name: '仅重试失败项（0）' })).toBeDisabled()
  })

  it('没有可执行节点时显示缺少模型或提示词的原因', async () => {
    seedRun([runnableNode({ modelId: undefined, prompt: '' })])
    const list = await runAndOpenFailureList()
    expect(list).toHaveTextContent('没有可执行的节点（需要先选模型并填写提示词）')
  })

  it('保存失败没有失败节点时仍显示真实保存错误', async () => {
    seedRun([runnableNode()])
    useCanvasStore.setState({
      canvasId: 'canvas-save', flushSave: vi.fn().mockRejectedValue(new Error('磁盘已满')),
    })
    const list = await runAndOpenFailureList()
    expect(list).toHaveTextContent('画布未保存，已停止运行：磁盘已满')
  })

  it('全部节点被占位说明拦截时显示跳过原因', async () => {
    seedRun([runnableNode({ title: '占位图', prompt: PLACEHOLDER_PROMPTS.sceneStyle })])
    const list = await runAndOpenFailureList()
    expect(list).toHaveTextContent(
      '已跳过「占位图」：这里还是模板的占位说明，点开节点改成你真正想要的内容再运行',
    )
  })

  it('节点失败与运行器失败同时出现时不重复节点错误', () => {
    seedRun([runnableNode({ status: 'failed' })])
    setNodeFailure('a', { code: 'video_queue_full' })
    setFailureState([
      { reason: '主视觉：队列已满', nodeId: 'a' },
      { reason: '画布未保存，已停止运行：磁盘已满' },
    ])
    render(<RunBar />)
    fireEvent.click(screen.getByRole('button', { name: '2 个失败' }))
    const panel = screen.getByRole('dialog', { name: '失败项' })
    const list = panel.querySelector('.tb-failure-list')!

    expect(list).toHaveTextContent('上游繁忙（排队已满）')
    expect(list).toHaveTextContent('画布未保存，已停止运行：磁盘已满')
    expect(list.children).toHaveLength(2)
  })
})

describe('失败归属审查回归', () => {
  it('整图节点失败在错误产生处记录稳定 nodeId', async () => {
    seedRun([runnableNode()])
    vi.mocked(generate).mockRejectedValue(new Error('提交失败'))
    await useRunner.getState().run()
    const list = openFailureList()

    expect(useRunner.getState().failureItems).toEqual([
      { reason: '主视觉：提交失败', nodeId: 'a' },
    ])
    expect(list.children).toHaveLength(1)
  })

  it.each([
    { mode: 'images' as const, label: '图片' },
    { mode: 'videos' as const, label: '视频' },
    { mode: 'audios' as const, label: '配音' },
  ])('$label 分镜行名与节点标题不同仍按 nodeId 只显示一次', async ({ mode }) => {
    const { targetId, itemName } = await runStoryboardFailure(mode)
    const list = openFailureList()

    expect(useRunner.getState().failed).toHaveLength(1)
    expect(list.children).toHaveLength(1)
    expect(list).toHaveTextContent('提交被拒')
    expect(useRunner.getState().failureItems).toEqual([
      { reason: `${itemName}：提交被拒`, nodeId: targetId },
    ])
  })

  it('失败后修改节点标题仍按 nodeId 归并同一条原因', () => {
    seedRun([runnableNode({ title: '新标题', status: 'failed' })])
    setNodeFailure('a', { message: '生成失败' })
    setFailureState([{ reason: '旧标题：生成失败', nodeId: 'a' }])
    const list = openFailureList()

    expect(list.children).toHaveLength(1)
    expect(list).toHaveTextContent('新标题')
    expect(list).toHaveTextContent('生成失败')
    expect(list).not.toHaveTextContent('旧标题：')
  })

  it('同名标题的不同原因不会互相过滤', () => {
    seedRun([runnableNode({ title: '同名', status: 'failed' })])
    setNodeFailure('a', { message: '节点原因' })
    setFailureState([
      { reason: '同名：节点原因', nodeId: 'a' },
      { reason: '同名：运行器原因' },
    ])
    const list = openFailureList(2)

    expect(list.children).toHaveLength(2)
    expect(list).toHaveTextContent('节点原因')
    expect(list).toHaveTextContent('同名：运行器原因')
  })

  it('同名节点缺少节点侧缓存时仍保留各自的真实原因', () => {
    seedRun([
      runnableNode({ title: '同名', status: 'failed' }),
      { ...runnableNode({ title: '同名', status: 'failed' }), id: 'b' },
    ])
    setNodeFailure('a', { message: '原因甲' })
    setFailureState([
      { reason: '同名：原因甲', nodeId: 'a' },
      { reason: '同名：原因乙', nodeId: 'b' },
    ])
    const list = openFailureList(2)

    expect(list.children).toHaveLength(2)
    expect(list).toHaveTextContent('原因甲')
    expect(list).toHaveTextContent('同名：原因乙')
  })

  it('多个占位原因逐条保留，计数与行数一致且不参与重试', async () => {
    seedRun([
      runnableNode({ title: '占位一', prompt: PLACEHOLDER_PROMPTS.sceneStyle }),
      {
        ...runnableNode({ title: '占位二', prompt: PLACEHOLDER_PROMPTS.videoMotion }),
        id: 'b',
      },
    ])
    await useRunner.getState().run()
    expect(generate).not.toHaveBeenCalled()
    const reasons = [
      '已跳过「占位一」：这里还是模板的占位说明，点开节点改成你真正想要的内容再运行',
      '已跳过「占位二」：这里还是模板的占位说明，点开节点改成你真正想要的内容再运行',
    ]
    const list = openFailureList(2)

    expect(list.children).toHaveLength(2)
    expect(list).toHaveTextContent(reasons[0])
    expect(list).toHaveTextContent(reasons[1])
    expect(useRunner.getState().failureItems).toEqual(reasons.map((reason) => ({ reason })))
    expect(screen.getByRole('button', { name: '仅重试失败项（0）' })).toBeDisabled()
  })

  it('混合失败重试只传本轮失败节点 ID，不带入旧失败或运行器项', () => {
    seedRun([
      runnableNode({ status: 'failed' }),
      { ...runnableNode({ title: '旧失败', status: 'failed' }), id: 'b' },
    ])
    setFailureState([
      { reason: '主视觉：本次失败', nodeId: 'a' },
      { reason: '画布未保存，已停止运行：磁盘已满' },
    ])
    const run = vi.spyOn(useRunner.getState(), 'run').mockResolvedValue()
    render(<RunBar />)
    fireEvent.click(screen.getByRole('button', { name: '2 个失败' }))
    fireEvent.click(screen.getByRole('button', { name: /仅重试失败项/ }))

    expect(run).toHaveBeenCalledWith(['a'])
  })

  it('长运行器错误有不裁切全文，note 不用 aria-label 重复正文', () => {
    seedRun([runnableNode()])
    const reason = `画布未保存，已停止运行：${'完整错误'.repeat(40)}`
    setFailureState([{ reason }])
    const list = openFailureList()
    const item = screen.getByRole('note')
    const text = item.querySelector<HTMLElement>('.tb-failure-reason')!

    expect(list.children).toHaveLength(1)
    expect(item).not.toHaveAttribute('aria-label')
    expect(item).toHaveTextContent(reason)
    expect(text.style.display).toBe('block')
    expect(text.style.overflow).toBe('visible')
    expect(text.style.webkitLineClamp).toBe('unset')
  })
})

describe('失败清单键盘与焦点', () => {
  beforeEach(() => {
    useRunner.setState({
      running: false, mode: 'canvas', total: 2, done: 2,
      failed: ['主视觉：生成失败', '视频镜头：生成失败'],
      failureItems: [
        { reason: '主视觉：生成失败', nodeId: 'a' },
        { reason: '视频镜头：生成失败', nodeId: 'b' },
      ],
    })
  })

  it('Escape 关闭失败清单并归还失败按钮焦点', () => {
    render(<RunBar />)
    const trigger = screen.getByRole('button', { name: '2 个失败' })
    fireEvent.click(trigger)
    const firstItem = screen.getByRole('button', { name: /主视觉/ })
    firstItem.focus()

    fireEvent.keyDown(firstItem, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '失败项' })).toBeNull()
    expect(trigger).toHaveFocus()

    fireEvent.click(trigger)
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '失败项' })).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it('定位失败节点后归还失败按钮焦点', () => {
    render(<RunBar />)
    const trigger = screen.getByRole('button', { name: '2 个失败' })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: /主视觉/ }))

    expect(screen.queryByRole('dialog', { name: '失败项' })).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it('清除失败结果后回到运行全部', () => {
    render(<RunBar />)
    fireEvent.click(screen.getByRole('button', { name: '2 个失败' }))
    fireEvent.click(screen.getByRole('button', { name: '清除结果' }))

    expect(useRunner.getState().failed).toEqual([])
    expect(screen.getByRole('button', { name: '运行全部' })).toHaveFocus()
  })
})

describe('顶栏窄屏结构', () => {
  it('账户组、运行组和失败动作允许换行，不用隐藏按钮换取单行', () => {
    // 账户组不参与收缩（0 0 auto）：这一组是「账户 / 资源 / 工作台」，
    // 有金额有导航，被压到文字截断就等于把入口弄丢了；顶栏的收缩额度全给
    // 文档组（1 1 180px）与执行组（0 1 auto），账户组只在自身宽度不够时
    // 靠 flex-wrap 换到第二行。
    expect(topBarCss).toMatch(/\.tb-group--account\s*\{[^}]*flex:\s*0 0 auto/s)
    expect(topBarCss).toMatch(/\.tb-group--account\s*\{[^}]*flex-wrap:\s*wrap/s)
    expect(topBarCss).toMatch(/\.tb-group--run\s*\{[^}]*flex-wrap:\s*wrap/s)
    expect(topBarCss).toMatch(/\.tb-run\s*\{[^}]*flex-wrap:\s*wrap/s)
    expect(topBarCss).toMatch(/\.tb-run-actions\s*\{[^}]*flex-wrap:\s*wrap/s)
    expect(topBarCss).toMatch(/\.tb-failure-actions\s*\{[^}]*flex-wrap:\s*wrap/s)
  })

  it('失败面板计入边框与内边距，窄屏锚定顶栏两侧且长文本可断行', () => {
    expect(topBarCss).toMatch(/\.tb-failure-panel\s*\{[^}]*box-sizing:\s*border-box/s)
    expect(topBarCss).toMatch(/\.tb-failure-panel\s*\{[^}]*max-width:\s*calc\(100vw - (?:32px|var\(--space-8, 32px\))\)/s)
    expect(topBarCss).toMatch(/\.tb-failure-reason\s*\{[^}]*overflow-wrap:\s*anywhere/s)
    expect(topBarCss).toMatch(/@media \(max-width: 600px\)[\s\S]*\.tb-failures[^{]*\{[^}]*position:\s*static/s)
    expect(topBarCss).toMatch(/@media \(max-width: 600px\)[\s\S]*\.tb-failure-panel[^{]*\{[^}]*left:\s*16px/s)
    expect(topBarCss).toMatch(/@media \(max-width: 600px\)[\s\S]*\.tb-failure-panel[^{]*\{[^}]*right:\s*16px/s)
  })
})

describe('运行器级停止原因不再沉默', () => {
  it('批次提前结束：原因直接可见，且不算作失败', () => {
    useRunner.setState({
      running: false,
      mode: 'images',
      total: 5,
      done: 1,
      stopped: '有镜头结果未确认，后续镜头未提交',
      failed: [],
      failureItems: [],
    })
    render(<RunBar />)

    expect(screen.getByRole('button', { name: '本轮提前结束' })).toBeInTheDocument()
    // 默认展开：只有一句话的原因，收起来等于没说
    expect(screen.getByRole('region', { name: '提前结束原因' }))
      .toHaveTextContent('有镜头结果未确认，后续镜头未提交')
    // 停止不是失败：不能冒充「N 个失败」，也不能把重试按钮变成可点
    expect(screen.queryByRole('button', { name: /个失败/ })).toBeNull()
  })

  it('清除提前结束提示后回到正常态，焦点交回「运行全部」', () => {
    useRunner.setState({
      running: false,
      mode: 'canvas',
      total: 2,
      done: 1,
      stopped: '已停止：后续节点未提交，已经在跑的任务会继续到结束',
    })
    render(<RunBar />)

    fireEvent.click(screen.getByRole('button', { name: '清除提前结束提示' }))
    expect(useRunner.getState().stopped).toBe('')
    expect(screen.queryByRole('button', { name: '本轮提前结束' })).toBeNull()
    expect(screen.getByRole('button', { name: '运行全部' })).toHaveFocus()
  })
})
