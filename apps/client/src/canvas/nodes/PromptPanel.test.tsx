import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Profiler, type ComponentProps, type ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { favoriteVoice, generate, getTask, listModels, refreshBalances, refreshCredits, type ModelDto, type TaskDto } from '@/api/client'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'
import { useRunner } from '../runnerStore'
import { PromptPanel } from './PromptPanel'
import { comboboxOptionValues, optionValues, selectOption, selectOptionByRole } from '@/test/selectHelpers'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  favoriteVoice: vi.fn(), generate: vi.fn(), getTask: vi.fn(), listModels: vi.fn(),
  refreshBalances: vi.fn(), refreshCredits: vi.fn(),
}))
const model = (id: string, cost: number, reference = true): ModelDto => ({
  id, provider: 'mock', display_name: id, kind: 'image', credit_rate: cost, supports_reference: reference,
})
const freeModel = (id: string, rate = 1): ModelDto => ({
  id, provider: 'mock', display_name: id, kind: 'image', credit_rate: 0,
  supports_reference: true, is_free: true, free_credit_rate: rate,
})
const target: CanvasNode = { id: 'image', position: { x: 0, y: 0 }, data: { kind: 'image', title: '图片', status: 'idle', prompt: '' } }
const source: CanvasNode = { id: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: '文案', status: 'succeeded', assetId: 'text-asset' } }
beforeEach(() => {
  vi.spyOn(window, 'alert').mockImplementation(() => {})
  vi.mocked(favoriteVoice).mockReset().mockResolvedValue({ voice_id: 'voice-a' })
  vi.mocked(generate).mockReset().mockResolvedValue({ task_id: 'task', credit_cost: 0, credits_left: 100 })
  vi.mocked(listModels).mockReset().mockResolvedValue([model('expensive', 100), model('free', 0)])
  vi.mocked(getTask).mockReset().mockResolvedValue({ id: 'task', status: 'succeeded', asset_id: 'asset-task', error_code: null, error_message: null, credit_cost: 0 })
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 42, freeCredits: 0, freeWallet: null })
  vi.mocked(refreshCredits).mockReset().mockResolvedValue(42)
  useCanvasStore.setState({ nodes: [source, target], edges: [{ id: 'e', source: 'text', target: 'image' }], canvasId: null, models: [], modelsLoaded: false, dirty: false })
  useRunner.getState().reset()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})
const button = () => screen.getByTitle('生成（Ctrl/Cmd + Enter）')

function NodePropsPromptPanel(props: ComponentProps<typeof PromptPanel>) {
  const data = useCanvasStore((state) => state.nodes.find((node) => node.id === props.nodeId)?.data) ?? props.data
  return <PromptPanel {...props} data={data} />
}

function renderPanel(element: ReactElement<ComponentProps<typeof PromptPanel>>) {
  return render(<NodePropsPromptPanel {...element.props} />)
}

describe('大画布面板订阅', () => {
  function seedRenderTest() {
    const current = { ...target, data: { ...target.data, modelId: 'free' } }
    useCanvasStore.setState({
      nodes: [source, current, { ...source, id: 'unrelated' }],
      edges: [{ id: 'e', source: 'text', target: 'image' }],
      models: [model('free', 0)],
      modelsLoaded: true,
      modelsFetchedAt: Date.now(),
    })
    return current
  }

  it('无关节点 position 变化不重渲染面板', async () => {
    const current = seedRenderTest()
    const onRender = vi.fn()
    render(
      <Profiler id="panel" onRender={onRender}>
        <PromptPanel nodeId="image" data={current.data} />
      </Profiler>,
    )
    await act(async () => {})
    const renders = onRender.mock.calls.length

    act(() => {
      useCanvasStore.setState({
        nodes: useCanvasStore.getState().nodes.map((node) =>
          node.id === 'unrelated' ? { ...node, position: { x: 800, y: 600 } } : node),
      })
    })

    expect(onRender).toHaveBeenCalledTimes(renders)
  })

  it('上游位置与布局变化不刷新，上游 data 变化仍刷新', async () => {
    const current = seedRenderTest()
    const onRender = vi.fn()
    render(
      <Profiler id="panel" onRender={onRender}>
        <PromptPanel nodeId="image" data={current.data} />
      </Profiler>,
    )
    await act(async () => {})
    expect(screen.getAllByText(/已连接.*文案.*已就绪/).length).toBeGreaterThan(0)
    const renders = onRender.mock.calls.length

    act(() => {
      useCanvasStore.setState({
        nodes: useCanvasStore.getState().nodes.map((node) =>
          node.id === 'text'
            ? { ...node, position: { x: 400, y: 300 }, selected: true, measured: { width: 350, height: 300 } }
            : node),
      })
    })
    expect(onRender).toHaveBeenCalledTimes(renders)

    act(() => {
      useCanvasStore.getState().updateNodeData('text', { title: '新文案' })
    })
    await waitFor(() => expect(screen.getAllByText(/已连接.*新文案.*已就绪/).length).toBeGreaterThan(0))
    expect(onRender.mock.calls.length).toBeGreaterThan(renders)
  })
})

describe('单节点生成与批量运行的一致性', () => {
  it('已有上游文字时空提示词可生成，且默认选择免费模型', async () => {
    renderPanel(<PromptPanel nodeId="image" data={target.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'free'))
    expect(button()).toBeEnabled()
    fireEvent.click(button())
    await waitFor(() => expect(generate).toHaveBeenCalledWith('image', 'free', '', ['text-asset'], '1024x1024', undefined, 0))
    expect(screen.queryByText(/1 张图作为参考/)).not.toBeInTheDocument()
  })
  it('编辑提示词立即写入节点，运行全部能读到最新输入', async () => {
    renderPanel(<PromptPanel nodeId="image" data={target.data} />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '一只猫' } })
    expect(useCanvasStore.getState().nodes.find((n) => n.id === 'image')?.data.prompt).toBe('一只猫')
  })
  it('从保存的手动引用恢复，发送时不丢失', async () => {
    const saved = { ...target, data: { ...target.data, prompt: '画图', refAssetIds: ['picked-image'] } }
    useCanvasStore.setState({ nodes: [saved], edges: [] })
    renderPanel(<PromptPanel nodeId="image" data={saved.data} />)
    await waitFor(() => expect(button()).toBeEnabled())
    fireEvent.click(button())
    await waitFor(() => expect(vi.mocked(generate).mock.calls[0]?.[3]).toEqual(['picked-image']))
  })
  it('上游最近失败但有选中的历史产物时允许继续生成', async () => {
    useCanvasStore.setState({ nodes: [{ ...source, data: { ...source.data, status: 'failed' } }, { ...target, data: { ...target.data, prompt: '画图' } }] })
    renderPanel(<PromptPanel nodeId="image" data={{ ...target.data, prompt: '画图' }} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).not.toHaveAttribute('data-value', ''))
    expect(button()).toBeEnabled()
    expect(screen.queryByText(/上游失败/)).not.toBeInTheDocument()
  })
  it('有图片输入时默认只选择支持参考图的模型', async () => {
    vi.mocked(listModels).mockResolvedValue([model('unsupported', 0, false), model('supported', 1)])
    useCanvasStore.setState({ nodes: [{ ...source, data: { ...source.data, kind: 'image' } }, target] })
    renderPanel(<PromptPanel nodeId="image" data={target.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'supported'))
    expect(useCanvasStore.getState().nodes.find((n) => n.id === 'image')?.data.modelId).toBe('supported')
  })
  it('模型目录尚未返回时保留已保存的模型选择', async () => {
    let resolve!: (models: ModelDto[]) => void
    vi.mocked(listModels).mockReturnValue(new Promise((done) => { resolve = done }))
    const saved = { ...target, data: { ...target.data, modelId: 'expensive' } }
    useCanvasStore.setState({ nodes: [saved], edges: [] })
    renderPanel(<PromptPanel nodeId="image" data={saved.data} />)
    expect(useCanvasStore.getState().nodes[0].data.modelId).toBe('expensive')
    await act(async () => resolve([model('expensive', 100), model('free', 0)]))
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'expensive'))
  })
  it('手动参考图也会筛掉不支持图片输入的模型', async () => {
    vi.mocked(listModels).mockResolvedValue([model('unsupported', 0, false), model('supported', 1)])
    const saved = { ...target, data: { ...target.data, refAssetIds: ['manual-image'] } }
    useCanvasStore.setState({ nodes: [saved], edges: [] })
    renderPanel(<PromptPanel nodeId="image" data={saved.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'supported'))
  })
  it('模型目录加载完成后保留已保存的非默认音色', async () => {
    const audioModel: ModelDto = {
      id: 'mock-tts', provider: 'mock', display_name: '模拟配音', kind: 'audio',
      credit_rate: 2, supports_reference: false,
      voices: [{ id: 'voice-a', label: '音色A' }, { id: 'voice-b', label: '音色B' }],
    }
    vi.mocked(listModels).mockResolvedValue([audioModel])
    const saved: CanvasNode = {
      id: 'audio', position: { x: 0, y: 0 },
      data: { kind: 'audio', title: '配音', status: 'idle', prompt: '念一句', modelId: 'mock-tts', voice: 'voice-b' },
    }
    useCanvasStore.setState({ nodes: [saved], edges: [] })
    renderPanel(<PromptPanel nodeId="audio" data={saved.data} />)
    await waitFor(() => expect(screen.getByTitle('音色')).toHaveAttribute('data-value', 'voice-b'))
    expect(useCanvasStore.getState().nodes[0].data.voice).toBe('voice-b')
  })
  it('批量运行中不能再手动提交同一个节点（避免重复扣费）', async () => {
    useCanvasStore.setState({ nodes: [target], edges: [] })
    useRunner.setState({ running: true })
    renderPanel(<PromptPanel nodeId="image" data={target.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).not.toHaveAttribute('data-value', ''))
    expect(button()).toBeDisabled()
    fireEvent.click(button())
    expect(generate).not.toHaveBeenCalled()
  })
  it('任务完成后重新拉取余额（退款/补扣后顶栏不能停在旧数字）', async () => {
    vi.mocked(generate).mockResolvedValueOnce({ task_id: 'task', credit_cost: 10, credits_left: 100 })
    renderPanel(<PromptPanel nodeId="image" data={target.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).not.toHaveAttribute('data-value', ''))
    fireEvent.click(button())
    await waitFor(() => expect(useCanvasStore.getState().credits).toBe(42))
    expect(refreshBalances).toHaveBeenCalled()
  })
  it('余额刷新到 0 也要写回（不能被真值判断吞掉）', async () => {
    vi.mocked(refreshBalances).mockResolvedValue({ credits: 0, freeCredits: 0, freeWallet: null })
    vi.mocked(generate).mockResolvedValueOnce({ task_id: 'task', credit_cost: 5, credits_left: 5 })
    renderPanel(<PromptPanel nodeId="image" data={target.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).not.toHaveAttribute('data-value', ''))
    fireEvent.click(button())
    await waitFor(() => expect(useCanvasStore.getState().credits).toBe(0))
  })
  it('余额刷新拿不到值时保留生成返回的余额，结果照常成功', async () => {
    vi.mocked(refreshBalances).mockResolvedValue(null)
    vi.mocked(generate).mockResolvedValueOnce({ task_id: 'task', credit_cost: 0, credits_left: 7 })
    renderPanel(<PromptPanel nodeId="image" data={target.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).not.toHaveAttribute('data-value', ''))
    fireEvent.click(button())
    await waitFor(() => expect(getTask).toHaveBeenCalled())
    await waitFor(() =>
      expect(useCanvasStore.getState().nodes.find((n) => n.id === 'image')?.data.status).toBe('succeeded'),
    )
    expect(refreshBalances).toHaveBeenCalled()
    expect(useCanvasStore.getState().credits).toBe(7)
  })
  it('新任务被接受时清掉旧的结算警告', async () => {
    const stale = { ...target, data: { ...target.data, billingWarning: '上一轮的未收差额' } }
    useCanvasStore.setState({ nodes: [source, stale], edges: [{ id: 'e', source: 'text', target: 'image' }] })
    renderPanel(<PromptPanel nodeId="image" data={stale.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).not.toHaveAttribute('data-value', ''))
    fireEvent.click(button())
    await waitFor(() => expect(generate).toHaveBeenCalled())
    const data = useCanvasStore.getState().nodes.find((n) => n.id === 'image')?.data
    expect(data?.billingWarning).toBeUndefined()
  })
  it('成功但结算成欠款时显示警告，内容仍是成功', async () => {
    const warning = '本次按实际用量结算 9 积分（预扣 2），本次结算后余额 -7，欠 7 积分；充值后恢复生成。'
    vi.mocked(getTask).mockResolvedValue({
      id: 'task', status: 'succeeded', asset_id: 'asset-warn', error_code: null, error_message: null,
      credit_cost: 9,
      billing: {
        version: 1, mode: 'metered', settlement: 'charged_extra', prepaid: 2, actual: 9, charged: 9,
        uncollected: 0, refunded: 0, extra_charged: 7, input_tokens: 0, output_tokens: 8334, warning,
      },
    })
    renderPanel(<PromptPanel nodeId="image" data={target.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).not.toHaveAttribute('data-value', ''))
    fireEvent.click(button())
    await waitFor(() => expect(screen.getByText(warning)).toBeInTheDocument())
    const node = useCanvasStore.getState().nodes.find((n) => n.id === 'image')
    expect(node?.data.status).toBe('succeeded')
    expect(node?.data.billingWarning).toBe(warning)
  })
  it('刷新后从画布恢复结算警告（服务端只读字段）', async () => {
    const warning = '差额 7 积分暂未收取'
    useCanvasStore.getState().loadFromServer({
      canvas_id: 'c', name: 'c', version: 2, viewport: {}, edges: [],
      nodes: [{
        id: 'image', kind: 'image', title: '图片', x: 0, y: 0, status: 'succeeded',
        params: { prompt: '' }, asset_id: 'asset-warn',
        billing: {
          version: 1, mode: 'metered', settlement: 'uncollected', prepaid: 2, actual: 9, charged: 2,
          uncollected: 7, refunded: 0, extra_charged: 0, input_tokens: 0, output_tokens: 10, warning,
        },
      }],
    })
    const node = useCanvasStore.getState().nodes[0]
    renderPanel(<PromptPanel nodeId="image" data={node.data} />)
    expect(screen.getByText(warning)).toBeInTheDocument()
  })
  it('欠款时禁用生成并提示充值，充值后自动恢复', async () => {
    useCanvasStore.setState({ credits: -15 })
    renderPanel(<PromptPanel nodeId="image" data={target.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).not.toHaveAttribute('data-value', ''))
    expect(button()).toBeDisabled()
    expect(screen.getByText(/欠 15 积分/)).toBeInTheDocument()

    // 充值后余额刷新为正数：按钮恢复可用
    useCanvasStore.setState({ credits: 30 })
    await waitFor(() => expect(button()).toBeEnabled())
  })
  it('免费额度不足但付费够兜底：可提交并提示半价兜底（与服务端规则一致）', async () => {
    vi.mocked(listModels).mockResolvedValue([freeModel('free-quota')])
    const ready: CanvasNode = { ...target, data: { ...target.data, prompt: '画图' } }
    useCanvasStore.setState({ nodes: [ready], edges: [], credits: 500, freeCredits: 0 })
    renderPanel(<PromptPanel nodeId="image" data={ready.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'free-quota'))
    expect(button()).toBeEnabled()
    expect(screen.getByText(/半价兜底/)).toBeInTheDocument()
    expect(screen.queryByText(/付费欠/)).not.toBeInTheDocument()
  })
  it('免费额度不足且付费也不够兜底：禁用并说明兜底价', async () => {
    vi.mocked(listModels).mockResolvedValue([freeModel('free-quota')])
    useCanvasStore.setState({ nodes: [target], edges: [], credits: 0, freeCredits: 0 })
    renderPanel(<PromptPanel nodeId="image" data={target.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'free-quota'))
    expect(button()).toBeDisabled()
    expect(screen.getByText(/付费积分也不够兜底/)).toBeInTheDocument()
    expect(screen.getByText(/兜底需要 1/)).toBeInTheDocument()
  })
  it('付费欠款不拦免费模型', async () => {
    vi.mocked(listModels).mockResolvedValue([freeModel('free-quota')])
    const ready: CanvasNode = { ...target, data: { ...target.data, prompt: '画图' } }
    useCanvasStore.setState({ nodes: [ready], edges: [], credits: -50, freeCredits: 40 })
    renderPanel(<PromptPanel nodeId="image" data={ready.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'free-quota'))
    expect(button()).toBeEnabled()
    expect(screen.queryByText(/付费欠/)).not.toBeInTheDocument()
  })
  it('免费额度用完时：免费模型走兜底可提交，切付费模型提示消失（通道互不牵连）', async () => {
    vi.mocked(listModels).mockResolvedValue([freeModel('free-quota'), model('paid-1', 10)])
    const ready: CanvasNode = { ...target, data: { ...target.data, prompt: '画图' } }
    useCanvasStore.setState({ nodes: [ready], edges: [], credits: 100, freeCredits: 0 })
    renderPanel(<PromptPanel nodeId="image" data={ready.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'free-quota'))
    expect(button()).toBeEnabled()
    expect(screen.getByText(/半价兜底/)).toBeInTheDocument()
    selectOptionByRole('paid-1')
    await waitFor(() => expect(screen.queryByText(/半价兜底/)).not.toBeInTheDocument())
    expect(button()).toBeEnabled()
  })
  it('付费欠款禁用后，终态刷新把余额拉正即恢复', async () => {
    vi.mocked(listModels).mockResolvedValue([model('paid-1', 10)])
    vi.mocked(refreshBalances).mockResolvedValue({ credits: 30, freeCredits: 0, freeWallet: null })
    // 任务还没结束：先把面板卡在"欠款 + 有任务在跑"的状态里，等终态再刷新
    let finish!: (value: TaskDto) => void
    vi.mocked(getTask).mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const running: CanvasNode = {
      id: 'image', position: { x: 0, y: 0 },
      data: { ...target.data, prompt: '画图', modelId: 'paid-1', status: 'queued', taskId: 'task-1' },
    }
    useCanvasStore.setState({ nodes: [running], edges: [], credits: -15 })
    renderPanel(<PromptPanel nodeId="image" data={running.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'paid-1'))
    expect(button()).toBeDisabled()
    expect(screen.getByText(/付费欠 15 积分，充值后可继续/)).toBeInTheDocument()

    await act(async () => {
      finish({ id: 'task-1', status: 'succeeded', asset_id: 'asset-1', error_code: null, error_message: null, credit_cost: 0 })
    })
    await waitFor(() => expect(useCanvasStore.getState().credits).toBe(30))
    await waitFor(() => expect(button()).toBeEnabled())
    expect(screen.queryByText(/付费欠/)).not.toBeInTheDocument()
  })
  it('免费额度不足时，终态刷新拿到新额度后自动恢复', async () => {
    vi.mocked(listModels).mockResolvedValue([freeModel('free-quota')])
    vi.mocked(refreshBalances).mockResolvedValue({ credits: 0, freeCredits: 40, freeWallet: null })
    let finish!: (value: TaskDto) => void
    vi.mocked(getTask).mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const running: CanvasNode = {
      id: 'image', position: { x: 0, y: 0 },
      data: { ...target.data, prompt: '画图', modelId: 'free-quota', status: 'queued', taskId: 'task-1' },
    }
    useCanvasStore.setState({ nodes: [running], edges: [], credits: 0, freeCredits: 0 })
    renderPanel(<PromptPanel nodeId="image" data={running.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'free-quota'))
    expect(screen.getByText(/付费积分也不够兜底/)).toBeInTheDocument()
    expect(button()).toBeDisabled()

    await act(async () => {
      finish({ id: 'task-1', status: 'succeeded', asset_id: 'asset-1', error_code: null, error_message: null, credit_cost: 0 })
    })
    await waitFor(() => expect(useCanvasStore.getState().freeCredits).toBe(40))
    await waitFor(() => expect(button()).toBeEnabled())
    expect(screen.queryByText(/不够兜底/)).not.toBeInTheDocument()
  })
  it('刷新后带着运行中的任务恢复轮询，不重新提交', async () => {
    const running: CanvasNode = {
      id: 'image', position: { x: 0, y: 0 },
      data: { ...target.data, prompt: '画图', status: 'queued', taskId: 'task-1' },
    }
    useCanvasStore.setState({ nodes: [running], edges: [] })
    renderPanel(<PromptPanel nodeId="image" data={running.data} />)
    await waitFor(() => expect(useCanvasStore.getState().nodes[0].data.assetId).toBe('asset-task'))
    expect(useCanvasStore.getState().nodes[0].data.taskId).toBeUndefined()
    expect(useCanvasStore.getState().nodes[0].data.status).toBe('succeeded')
    expect(generate).not.toHaveBeenCalled()
  })
})

describe('执行态以权威任务为准，不残留 busy', () => {
  const running = (patch: Partial<CanvasNode['data']> = {}): CanvasNode => ({
    ...target,
    data: { ...target.data, prompt: '画图', modelId: 'free', status: 'queued', taskId: 'task-ext', ...patch },
  })
  const ready = (): CanvasNode => ({
    ...target,
    data: { ...target.data, prompt: '画图', modelId: 'free', status: 'succeeded', assetId: 'asset-1' },
  })

  it('外部 runner 写 queued+taskId → 外部成功并清掉 id 后，模型与生成立即恢复可用', async () => {
    // 本地轮询永远拿不到终态（模拟 runner 抢先）
    vi.mocked(getTask).mockResolvedValue({ id: 'task-ext', status: 'running', asset_id: null, error_code: null, error_message: null, credit_cost: 0 } as never)
    useCanvasStore.setState({ nodes: [source, running()], edges: [{ id: 'e', source: 'text', target: 'image' }] })
    renderPanel(<PromptPanel nodeId="image" data={running().data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).not.toHaveAttribute('data-value', ''))
    expect(screen.getByRole('combobox', { name: '生成模型' })).toBeDisabled()
    expect(button()).toBeDisabled()

    // runner 拿到终态：写 succeeded 并清掉 taskId
    act(() => {
      useCanvasStore.setState({ nodes: [source, ready()] })
    })

    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toBeEnabled())
    expect(button()).toBeEnabled()
  })

  it('外部 runner 写 failed 并清掉 id 后同样恢复可用', async () => {
    vi.mocked(getTask).mockResolvedValue({ id: 'task-ext', status: 'running', asset_id: null, error_code: null, error_message: null, credit_cost: 0 } as never)
    useCanvasStore.setState({ nodes: [source, running()], edges: [{ id: 'e', source: 'text', target: 'image' }] })
    renderPanel(<PromptPanel nodeId="image" data={running().data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).not.toHaveAttribute('data-value', ''))

    act(() => {
      useCanvasStore.setState({
        nodes: [source, { ...target, data: { ...target.data, prompt: '画图', modelId: 'free', status: 'failed' } }],
      })
    })
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toBeEnabled())
    expect(button()).toBeEnabled()
  })

  it('手动提交期间仍然防重入：连点只发一次，完成后恢复可用', async () => {
    let release!: (value: unknown) => void
    vi.mocked(generate).mockImplementationOnce(() => new Promise((resolve) => { release = resolve }) as never)
    renderPanel(<PromptPanel nodeId="image" data={{ ...target.data, prompt: '画图' }} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).not.toHaveAttribute('data-value', ''))
    await waitFor(() => expect(button()).toBeEnabled())

    fireEvent.click(button())
    fireEvent.click(button())
    // send() 里有 await（flushSave → generate），连点的第二下已被 submitLock 挡住
    await waitFor(() => expect(generate).toHaveBeenCalledTimes(1))

    await act(async () => {
      release({ task_id: 'task-new', credit_cost: 0, credits_left: 100 })
    })

    // 本地轮询拿到终态后：模型下拉与生成按钮都恢复可用（不再被卡住）
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toBeEnabled())
    await waitFor(() => expect(button()).toBeEnabled())
    expect(useCanvasStore.getState().nodes.find((n) => n.id === 'image')?.data.taskId)
      .toBeUndefined()
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

describe('引导模板插入后的模型目录一致性（回归）', () => {
  it('插入前发出的旧目录晚返回，不会把节点上显式选择的新模型改掉', async () => {
    const stale = deferred<ModelDto[]>()
    vi.mocked(listModels).mockReset().mockImplementationOnce(() => stale.promise)
    const early = useCanvasStore.getState().loadModels()

    const fresh: ModelDto[] = [model('old', 5), model('new-uid', 100)]
    useCanvasStore.setState({ canvasId: 'canvas-guided', nodes: [], edges: [], models: [], modelsLoaded: false })
    const inserted = useCanvasStore.getState().insertGuided(
      {
        ok: true,
        blockers: [],
        nodes: [{ kind: 'image', title: '场景主图', prompt: '商品：咖啡机', modelId: 'new-uid', refAssetIds: ['asset-1'] }],
        links: [],
        prices: [],
      },
      { x: 0, y: 0 },
      fresh,
    )
    expect(inserted.ok).toBe(true)
    expect(useCanvasStore.getState().models.map((m) => m.id)).toEqual(['old', 'new-uid'])

    const node = useCanvasStore.getState().nodes[0]
    // PromptPanel 挂载时自己会刷新一次目录：这里是同一次真实请求的结果
    vi.mocked(listModels).mockResolvedValueOnce(fresh)
    renderPanel(<PromptPanel nodeId={node.id} data={node.data} />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'new-uid'))

    // 插入之前发出的那个请求现在才回来，而且是旧目录
    stale.resolve([model('old', 5)])
    await early

    expect(useCanvasStore.getState().models.map((m) => m.id)).toEqual(['old', 'new-uid'])
    expect(useCanvasStore.getState().nodes[0].data.modelId).toBe('new-uid')
    expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'new-uid')
  })
})

/** 文本模型：kind 是 text，能力字段按需覆盖 */
const textModel = (
  id: string,
  cost: number,
  extra: Partial<ModelDto> = {},
): ModelDto => ({
  id, provider: 'mock', display_name: id, kind: 'text', credit_rate: cost,
  supports_reference: false, supports_image_input: false, ...extra,
})

const selectValues = (): string[] =>
  comboboxOptionValues()

describe('script 节点按通道借用 text 模型', () => {
  const scriptNode = (extra: Partial<CanvasNode['data']> = {}): CanvasNode => ({
    id: 'script',
    position: { x: 0, y: 0 },
    data: { kind: 'script', title: '剧本', status: 'idle', prompt: '', ...extra },
  })

  it('模型列表只有 text 模型，默认选中其中便宜的', async () => {
    vi.mocked(listModels).mockResolvedValue([
      textModel('txt-expensive', 9), textModel('txt-cheap', 1), model('img-1', 0),
    ])
    const node = scriptNode()
    useCanvasStore.setState({ nodes: [node], edges: [] })
    renderPanel(<PromptPanel nodeId="script" data={node.data} />)

    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'txt-cheap'))
    expect(selectValues()).toEqual(['txt-cheap', 'txt-expensive'])
    // 默认选择必须写回节点：批量运行靠它知道该用哪个模型
    expect(useCanvasStore.getState().nodes[0].data.modelId).toBe('txt-cheap')
  })

  it('有图片输入时按 text 通道筛「支持读图」，而不是按 script 品类', async () => {
    vi.mocked(listModels).mockResolvedValue([
      textModel('txt-blind', 0),
      textModel('txt-vision', 5, { supports_image_input: true }),
    ])
    const node = scriptNode({ refAssetIds: ['manual-image'] })
    useCanvasStore.setState({ nodes: [node], edges: [] })
    renderPanel(<PromptPanel nodeId="script" data={node.data} />)

    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'txt-vision'))
    expect(selectValues()).toEqual(['txt-vision'])
  })

  it('image 节点行为不变：仍然只看到图片模型', async () => {
    vi.mocked(listModels).mockResolvedValue([textModel('txt-1', 0), model('img-1', 3)])
    useCanvasStore.setState({ nodes: [target], edges: [] })
    renderPanel(<PromptPanel nodeId="image" data={target.data} />)

    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'img-1'))
    expect(selectValues()).toEqual(['img-1'])
  })
})

describe('character 节点按通道借用 image 模型', () => {
  const characterNode = (extra: Partial<CanvasNode['data']> = {}): CanvasNode => ({
    id: 'character',
    position: { x: 0, y: 0 },
    data: { kind: 'character', title: '林夏', status: 'idle', prompt: '', ...extra },
  })

  it('character 节点能看到 image 模型（并选中其中便宜的）', async () => {
    vi.mocked(listModels).mockResolvedValue([
      textModel('txt-1', 0), model('img-pricey', 9), model('img-cheap', 1),
    ])
    const node = characterNode()
    useCanvasStore.setState({ nodes: [node], edges: [] })
    renderPanel(<PromptPanel nodeId="character" data={node.data} />)

    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'img-cheap'))
    // text 模型不该出现在角色卡的可选列表里：通道是 image，不是 character 本身
    expect(selectValues()).toEqual(['img-cheap', 'img-pricey'])
    expect(useCanvasStore.getState().nodes[0].data.modelId).toBe('img-cheap')
  })

  it('上游角色卡的定妆照算图片输入，默认只选支持参考图的模型', async () => {
    vi.mocked(listModels).mockResolvedValue([model('img-no-ref', 0, false), model('img-ref', 5)])
    const upstream: CanvasNode = {
      id: 'up', position: { x: 0, y: 0 },
      data: { kind: 'character', title: '林夏', status: 'succeeded', assetId: 'character-asset' },
    }
    const node = characterNode()
    useCanvasStore.setState({
      nodes: [upstream, node],
      edges: [{ id: 'e', source: 'up', target: 'character' }],
    })
    renderPanel(<PromptPanel nodeId="character" data={node.data} />)

    await waitFor(() => expect(screen.getByRole('combobox', { name: '生成模型' })).toHaveAttribute('data-value', 'img-ref'))
    expect(selectValues()).toEqual(['img-ref'])
  })

  it('角色卡（image 通道）也有比例/分辨率下拉，不再只有静态文案', async () => {
    const node = characterNode()
    useCanvasStore.setState({ nodes: [node], edges: [] })
    renderPanel(<PromptPanel nodeId="character" data={node.data} />)

    expect(screen.getByTestId('gen-ratio')).toBeInTheDocument()
    expect(screen.getByTestId('gen-resolution')).toBeInTheDocument()
    // 视频时长控件不该出现在 image 通道上
    expect(screen.queryByTestId('gen-duration')).not.toBeInTheDocument()
    // 挂载后目录请求会落地并写回默认模型，收尾等它一下，别留 act 警告
    await act(async () => {})
  })
})

// ---------- R90：生成参数（比例/分辨率/时长）下拉 ----------

const videoModel = (id: string, extra: Partial<ModelDto> = {}): ModelDto => ({
  id, provider: 'mock', display_name: id, kind: 'video', credit_rate: 10,
  supports_reference: false, ...extra,
})

const videoNode = (extra: Partial<CanvasNode['data']> = {}): CanvasNode => ({
  id: 'video',
  position: { x: 0, y: 0 },
  data: { kind: 'video', title: '视频', status: 'idle', prompt: '镜头', ...extra },
})

describe('R90 生成参数下拉', () => {
  it('视频节点有三个下拉，选项来自模型的 supported_params', async () => {
    vi.mocked(listModels).mockResolvedValue([
      videoModel('clip-master', {
        supported_params: {
          ratios: ['16:9', '9:16'],
          resolutions: [720, 1080],
          durations: [4, 8, 12],
        },
      }),
    ])
    useCanvasStore.setState({ nodes: [videoNode()], edges: [] })
    renderPanel(<PromptPanel nodeId="video" data={videoNode().data} />)

    await waitFor(() => expect(screen.getByTestId('gen-ratio')).toHaveAttribute('data-value', '16:9'))
    expect(screen.getByTestId('gen-resolution')).toHaveAttribute('data-value', '720')
    expect(screen.getByTestId('gen-duration')).toHaveAttribute('data-value', '4')
    expect(optionValues('gen-ratio')).toEqual(['16:9', '9:16'])
    expect(optionValues('gen-resolution')).toEqual(['720', '1080'])
    expect(optionValues('gen-duration')).toEqual(['4', '8', '12'])
  })

  it('模型没声明 supported_params 时用通用兜底档，仍能出图', async () => {
    vi.mocked(listModels).mockResolvedValue([videoModel('mystery-video')])
    useCanvasStore.setState({ nodes: [videoNode()], edges: [] })
    renderPanel(<PromptPanel nodeId="video" data={videoNode().data} />)

    await waitFor(() => expect(screen.getByTestId('gen-ratio')).toHaveAttribute('data-value', '16:9'))
    expect(screen.getByTestId('gen-duration')).toHaveAttribute('data-value', '5')
  })

  it('比例/分辨率/时长换算成 size 与 duration 传给 generate（高度约定 + 偶数对齐）', async () => {
    vi.mocked(listModels).mockResolvedValue([
      videoModel('clip-master', {
        supported_params: { ratios: ['16:9', '9:16'], resolutions: [720], durations: [10] },
      }),
    ])
    useCanvasStore.setState({ nodes: [videoNode()], edges: [] })
    renderPanel(<PromptPanel nodeId="video" data={videoNode().data} />)

    await waitFor(() => expect(screen.getByTestId('gen-ratio')).toHaveAttribute('data-value', '16:9'))
    // 换成竖屏：9:16 + 720 → 高 720、宽 405 → 偶数对齐 406x720
    selectOption('gen-ratio', '9:16')
    // 分辨率/时长没动过：发送时用展示中的默认档，但**不写回节点**（没交互就不落快照）
    fireEvent.click(button())
    await waitFor(() =>
      expect(generate).toHaveBeenCalledWith('video', 'clip-master', '镜头', [], '406x720', undefined, 10),
    )
    // 用户动过的参数写回节点数据：刷新/批量运行不丢
    const saved = useCanvasStore.getState().nodes.find((n) => n.id === 'video')?.data
    expect(saved?.ratio).toBe('9:16')
    expect(saved?.resolution).toBeUndefined()
    expect(saved?.duration).toBeUndefined()
  })

  it('图片模型：默认档来自声明，发送时长用长边约定换算 size', async () => {
    vi.mocked(listModels).mockResolvedValue([
      model('wide-only', 5, true),
      {
        ...model('square-only', 1, true),
        supported_params: { ratios: ['1:1', '4:3'], resolutions: [1024, 1536], durations: [] },
      },
    ])
    const withPrompt = { ...target, data: { ...target.data, prompt: '画' } }
    useCanvasStore.setState({ nodes: [withPrompt], edges: [] })
    renderPanel(<PromptPanel nodeId="image" data={withPrompt.data} />)

    // 默认选便宜的 square-only，档位就是它声明的第一档
    await waitFor(() => expect(screen.getByTestId('gen-ratio')).toHaveAttribute('data-value', '1:1'))
    expect(screen.getByTestId('gen-resolution')).toHaveAttribute('data-value', '1024')
    // 图片通道没有时长下拉
    expect(screen.queryByTestId('gen-duration')).not.toBeInTheDocument()
    // 4:3 + 1536（长边）→ 宽 1536 高 1152（8 对齐）
    selectOption('gen-ratio', '4:3')
    selectOption('gen-resolution', '1536')
    fireEvent.click(button())
    await waitFor(() =>
      expect(generate).toHaveBeenCalledWith('image', 'square-only', '画', [], '1536x1152', undefined, 0),
    )
  })
})

describe('附件与提示词的分歧提示（常驻，不靠 toast）', () => {
  const docNode: CanvasNode = {
    id: 'doc',
    position: { x: 0, y: 0 },
    data: { kind: 'text', title: '文本（导入文档）', status: 'succeeded', assetId: 'doc-asset', prompt: '前 4000 字' },
  }

  it('文本节点带附件时，编辑处常驻说明"全文在附件、这里只改提示词"', async () => {
    useCanvasStore.setState({ nodes: [docNode], edges: [], canvasId: null, models: [], modelsLoaded: false, dirty: false })
    renderPanel(<PromptPanel nodeId="doc" data={docNode.data} />)
    const hint = screen.getByTestId('prompt-attachment-hint')
    expect(hint.textContent).toContain('全文在附件')
    expect(hint.textContent).toContain('只改提示词')
  })

  it('没有附件的文本节点不显示这条提示（别把常态说成异常）', async () => {
    const plain: CanvasNode = { ...docNode, data: { kind: 'text', title: '文案', status: 'idle' } }
    useCanvasStore.setState({ nodes: [plain], edges: [], canvasId: null, models: [], modelsLoaded: false, dirty: false })
    renderPanel(<PromptPanel nodeId="doc" data={plain.data} />)
    expect(screen.queryByTestId('prompt-attachment-hint')).not.toBeInTheDocument()
  })

  it('媒体节点有 assetId 是"生成结果"不是"附件"，同样不显示', async () => {
    const media: CanvasNode = { ...docNode, data: { kind: 'image', title: '图片', status: 'succeeded', assetId: 'img-asset' } }
    useCanvasStore.setState({ nodes: [media], edges: [], canvasId: null, models: [], modelsLoaded: false, dirty: false })
    renderPanel(<PromptPanel nodeId="doc" data={media.data} />)
    expect(screen.queryByTestId('prompt-attachment-hint')).not.toBeInTheDocument()
  })
})

describe('音色收藏反馈', () => {
  it('失败与成功都保留原文，连续回执只更新一个提示且不丢草稿', async () => {
    const audioModel: ModelDto = {
      id: 'mock-tts', provider: 'mock', display_name: '模拟配音', kind: 'audio',
      credit_rate: 2, supports_reference: false,
      voices: [{ id: 'voice-a', label: '音色A' }],
    }
    const audioNode: CanvasNode = {
      id: 'audio', position: { x: 0, y: 0 },
      data: { kind: 'audio', title: '配音', status: 'idle', prompt: '保留这段草稿', modelId: 'mock-tts', voice: 'voice-a' },
    }
    let rejectFirst!: (reason?: unknown) => void
    let resolveSecond!: (value: { voice_id: string }) => void
    vi.mocked(listModels).mockResolvedValue([audioModel])
    vi.mocked(favoriteVoice)
      .mockImplementationOnce(() => new Promise<{ voice_id: string }>((_, reject) => { rejectFirst = reject }))
      .mockImplementationOnce(() => new Promise<{ voice_id: string }>((resolve) => { resolveSecond = resolve }))
    useCanvasStore.setState({ nodes: [audioNode], edges: [] })
    renderPanel(<PromptPanel nodeId="audio" data={audioNode.data} />)
    const favoriteButton = await screen.findByRole('button', { name: '收藏音色' })
    fireEvent.click(favoriteButton)
    fireEvent.click(favoriteButton)
    expect(favoriteVoice).toHaveBeenCalledTimes(2)

    await act(async () => {
      rejectFirst(new Error('收藏接口原文'))
      await Promise.resolve()
    })
    const dialog = await screen.findByRole('alertdialog', { name: '收藏音色' })
    expect(dialog).toHaveAccessibleDescription('收藏失败')

    await act(async () => {
      resolveSecond({ voice_id: 'voice-a' })
      await Promise.resolve()
    })
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1)
    expect(screen.getByRole('alertdialog', { name: '收藏音色' })).toHaveAccessibleDescription('已收藏音色，可在「音色库」查看')
    expect(screen.getByRole('textbox', { name: '节点提示词：配音' })).toHaveValue('保留这段草稿')
    expect(window.alert).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(favoriteVoice).toHaveBeenCalledTimes(2)
    expect(favoriteVoice).toHaveBeenNthCalledWith(1, 'voice-a', '音色A')
    expect(favoriteVoice).toHaveBeenNthCalledWith(2, 'voice-a', '音色A')
    expect(generate).not.toHaveBeenCalled()
  })
})
