import { ReactFlowProvider, type NodeProps } from '@xyflow/react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getTask, listModels, refreshBalances, refreshCredits, type ModelDto } from '@/api/client'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import AudioNode from './AudioNode'
import ImageNode from './ImageNode'
import TextNode from './TextNode'
import VideoNode from './VideoNode'

/**
 * 第二批：图片/视频/文本节点的收起/展开策略。
 * 这里只用真实组件 + store；网络层按 PromptPanel 的既有方式 mock，
 * 不改变生成/轮询/计费语义，只验证展示层是否守规矩。
 */
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  generate: vi.fn(),
  getTask: vi.fn(),
  listModels: vi.fn(),
  refreshBalances: vi.fn(),
  refreshCredits: vi.fn(),
}))

const model = (id: string, kind: ModelDto['kind'] = 'image'): ModelDto => ({
  id,
  provider: 'mock',
  display_name: `模型 ${id}`,
  kind,
  credit_rate: 3,
  supports_reference: true,
  supports_image_input: true,
})

function node(id: string, patch: Partial<CanvasNode['data']> = {}, selected = false): CanvasNode {
  return {
    id,
    type: 'image',
    position: { x: 0, y: 0 },
    selected,
    data: { kind: 'image', title: id, status: 'idle', ...patch },
  }
}

function seed(nodes: CanvasNode[], edges: CanvasNode extends never ? never : { id: string; source: string; target: string }[] = []) {
  useCanvasStore.setState({ nodes, edges, models: [model('m1'), model('m2')], modelsLoaded: true })
}

function mount(ui: React.ReactNode) {
  return render(<ReactFlowProvider>{ui}</ReactFlowProvider>)
}

/** NodeProps 在测试里只有 id/data/selected 有意义，其余由 React Flow 注入 */
function NodePropsBridge({
  Component,
  id,
  data,
  selected,
}: {
  Component: React.ComponentType<NodeProps<CanvasNode>>
  id: string
  data: CanvasNode['data']
  selected: boolean
}) {
  const liveData = useCanvasStore((state) => state.nodes.find((node) => node.id === id)?.data) ?? data
  const props = { id, data: liveData, selected } as unknown as NodeProps<CanvasNode>
  return <Component {...props} />
}

function renderNode(
  Component: React.ComponentType<NodeProps<CanvasNode>>,
  id: string,
  data: CanvasNode['data'],
  selected = false,
) {
  return mount(<NodePropsBridge Component={Component} id={id} data={data} selected={selected} />)
}

beforeEach(() => {
  vi.mocked(listModels).mockReset().mockResolvedValue([model('m1'), model('m2')])
  vi.mocked(getTask).mockReset().mockResolvedValue({
    id: 'task-1', status: 'succeeded', asset_id: null, error_code: null, error_message: null, credit_cost: 0,
  })
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 30, freeCredits: 0, freeWallet: null })
  vi.mocked(refreshCredits).mockReset().mockResolvedValue(30)
  useCanvasStore.setState({ canvasId: null, dirty: false, models: [model('m1'), model('m2')], modelsLoaded: true })
})
afterEach(cleanup)

describe('收起 / 展开策略', () => {
  it('未选中：只显示作品与摘要，参数表单不出现，但有可发现的编辑入口', async () => {
    seed([node('a', { prompt: '一只猫' })])
    renderNode(ImageNode, 'a', useCanvasStore.getState().nodes[0].data, false)

    expect(screen.queryByRole('textbox')).toBeNull()
    const summary = screen.getByTestId('node-summary')
    expect(summary).toHaveTextContent('图片')
    expect(screen.getByTestId('node-edit-toggle')).toHaveTextContent('编辑')
    expect(screen.getByTestId('node-card')).toHaveAttribute('data-expanded', 'false')
  })

  it('单选：自动展开当前参数区，不再重复展示收起态模型摘要', async () => {
    seed([node('a', { prompt: '一只猫', modelId: 'm1' }, true)])
    renderNode(ImageNode, 'a', useCanvasStore.getState().nodes[0].data, true)

    expect(screen.getByRole('textbox')).toBeInTheDocument()
    expect(screen.queryByTestId('node-summary')).toBeNull()
    expect(screen.queryByTestId('node-meta')).toBeNull()
    expect(screen.getByTestId('node-card')).toHaveAttribute('data-expanded', 'true')
  })

  it('多选：不自动展开，避免同时出现多个大表单', async () => {
    seed([node('a', { prompt: '一只猫' }, true), node('b', { prompt: '一只狗' }, true)])
    renderNode(ImageNode, 'a', useCanvasStore.getState().nodes[0].data, true)
    renderNode(ImageNode, 'b', useCanvasStore.getState().nodes[1].data, true)

    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getAllByTestId('node-summary')).toHaveLength(2)
  })

  it('视频与文本节点同样收起：摘要照实说模型与来源', async () => {
    seed([
      node('v', { kind: 'video', modelId: 'm1', prompt: '镜头推进' }, false),
      node('t', { kind: 'text', modelId: 'm2', prompt: '旁白文案', refAssetIds: ['ref-1'] }, false),
    ])
    const nodes = useCanvasStore.getState().nodes
    renderNode(VideoNode, 'v', nodes[0].data, false)
    renderNode(TextNode, 't', nodes[1].data, false)

    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByText('模型 m1')).toBeInTheDocument()
    expect(screen.getByText('模型 m2')).toBeInTheDocument()
    expect(screen.getByText('1 份来源')).toBeInTheDocument()
  })
})

describe('空节点与多选的边界', () => {
  it('空节点给出可发现的开始编辑动作与下一步提示，不摆一块空白', async () => {
    seed([node('a', { prompt: '' })])
    renderNode(ImageNode, 'a', useCanvasStore.getState().nodes[0].data, false)

    expect(screen.getByText(/还没有内容/)).toBeInTheDocument()
    expect(screen.getByText('点右上角「开始编辑」写提示词，或拖入素材')).toBeInTheDocument()
    // 唯一的编辑入口就写着「开始编辑」，不重复摆两个同名按钮
    const toggle = screen.getByTestId('node-edit-toggle')
    expect(toggle).toHaveTextContent('开始编辑')
    fireEvent.click(toggle)
    expect(await screen.findByRole('textbox')).toBeInTheDocument()
  })

  it('有产物但没有提示词：开关写「编辑」，不说「还没有内容」', () => {
    seed([node('a', { prompt: '', assetId: 'asset-1', status: 'succeeded' })])
    renderNode(ImageNode, 'a', useCanvasStore.getState().nodes[0].data, false)

    expect(screen.getByTestId('node-edit-toggle')).toHaveTextContent('编辑')
    expect(screen.getByTestId('node-edit-toggle')).not.toHaveTextContent('开始编辑')
    expect(screen.queryByText(/还没有内容/)).toBeNull()
  })

  it('没有提示词但有上游输入：同样算有内容，且来源计入摘要', () => {
    seed(
      [node('src', { kind: 'text', status: 'succeeded', title: '文案' }), node('a', { prompt: '' })],
      [{ id: 'e1', source: 'src', target: 'a' }],
    )
    const nodes = useCanvasStore.getState().nodes
    renderNode(ImageNode, 'a', nodes[1].data, false)

    expect(screen.getByTestId('node-edit-toggle')).toHaveTextContent('编辑')
    expect(screen.queryByText(/还没有内容/)).toBeNull()
    expect(screen.getByText('1 份来源')).toBeInTheDocument()
  })

  it('排队/生成中不算空节点：不放「还没有内容」', () => {
    seed([node('a', { prompt: '', status: 'running', taskId: 'task-9' })])
    renderNode(ImageNode, 'a', useCanvasStore.getState().nodes[0].data, false)

    expect(screen.getByTestId('node-edit-toggle')).toHaveTextContent('编辑')
    expect(screen.queryByText(/还没有内容/)).toBeNull()
  })

  it('手动打开的节点在进入多选后自动收起，只留摘要', async () => {
    seed([node('a', { prompt: '一只猫' }), node('b', { prompt: '一只狗' })])
    renderNode(ImageNode, 'a', useCanvasStore.getState().nodes[0].data, false)

    fireEvent.click(screen.getByTestId('node-edit-toggle'))
    expect(await screen.findByRole('textbox')).toBeInTheDocument()

    act(() => {
      useCanvasStore.setState({
        nodes: useCanvasStore.getState().nodes.map((n) => ({ ...n, selected: true })),
      })
    })

    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
    expect(screen.getByTestId('node-summary')).toBeInTheDocument()
  })
})

describe('键盘进入编辑与退出', () => {
  it('卡片获得焦点后 Enter 展开并聚焦输入，Esc 收起且焦点回到卡片', async () => {
    seed([node('a', { prompt: '一只猫' })])
    renderNode(ImageNode, 'a', useCanvasStore.getState().nodes[0].data, false)

    const card = screen.getByTestId('node-card')
    card.focus()
    fireEvent.keyDown(card, { key: 'Enter' })

    const textarea = await screen.findByRole('textbox')
    await waitFor(() => expect(document.activeElement).toBe(textarea))

    fireEvent.keyDown(textarea, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
    expect(document.activeElement).toBe(card)
    expect(screen.getByTestId('node-card')).toHaveAttribute('data-expanded', 'false')
  })

  it('编辑后切走再回来，本地草稿与节点内容都还在', async () => {
    seed([node('a', { prompt: '' })])
    renderNode(ImageNode, 'a', useCanvasStore.getState().nodes[0].data, false)

    fireEvent.click(screen.getByTestId('node-edit-toggle'))
    const textarea = await screen.findByRole('textbox')
    fireEvent.change(textarea, { target: { value: '写在半路的草稿' } })

    fireEvent.keyDown(textarea, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())

    fireEvent.click(screen.getByTestId('node-edit-toggle'))
    const again = await screen.findByRole('textbox') as HTMLTextAreaElement
    expect(again.value).toBe('写在半路的草稿')
    expect(useCanvasStore.getState().nodes[0].data.prompt).toBe('写在半路的草稿')
  })

  it('AudioNode 未授权类型保持旧行为：参数区常驻，不出现收起摘要', () => {
    seed([node('au', { kind: 'audio', title: '配音' }, false)])
    renderNode(AudioNode, 'au', useCanvasStore.getState().nodes[0].data, false)

    expect(screen.getByRole('textbox')).toBeInTheDocument()
    expect(screen.queryByTestId('node-summary')).toBeNull()
  })
})

describe('自动收起时焦点不会留在隐藏区域', () => {
  function Harness({ id, data }: { id: string; data: CanvasNode['data'] }) {
    const [selected, setSelected] = useState(true)
    return (
      <>
        <button type="button" onClick={() => setSelected(false)}>取消选中</button>
        <ImageNode {...({ id, data, selected } as unknown as NodeProps<CanvasNode>)} />
      </>
    )
  }

  it('外部取消选中导致自动收起时，焦点从输入回到卡片', async () => {
    seed([node('a', { prompt: '一只猫' }, true)])
    const data = useCanvasStore.getState().nodes[0].data
    mount(<Harness id="a" data={data} />)

    const textarea = await screen.findByRole('textbox')
    textarea.focus()
    expect(document.activeElement).toBe(textarea)

    fireEvent.click(screen.getByRole('button', { name: '取消选中' }))
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
    expect(document.activeElement).toBe(screen.getByTestId('node-card'))
    expect(screen.getByTestId('node-panel-form')).not.toBeVisible()
  })

  it('进入多选自动收起时同样把焦点带回卡片', async () => {
    seed([node('a', { prompt: '一只猫' }), node('b', { prompt: '一只狗' })])
    renderNode(ImageNode, 'a', useCanvasStore.getState().nodes[0].data, false)

    fireEvent.click(screen.getByTestId('node-edit-toggle'))
    const textarea = await screen.findByRole('textbox')
    textarea.focus()

    act(() => {
      useCanvasStore.setState({
        nodes: useCanvasStore.getState().nodes.map((n) => ({ ...n, selected: true })),
      })
    })

    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
    expect(document.activeElement).toBe(screen.getByTestId('node-card'))
  })

  it('开关用 aria-controls 指向稳定的参数区容器', () => {
    seed([node('a', { prompt: '一只猫' })])
    renderNode(ImageNode, 'a', useCanvasStore.getState().nodes[0].data, false)

    const toggle = screen.getByTestId('node-edit-toggle')
    const panelId = toggle.getAttribute('aria-controls')
    expect(panelId).toBe('node-params-a')
    expect(document.getElementById(panelId as string)).not.toBeNull()
  })
})

describe('收起时仍然如实反馈状态', () => {
  it('收起不影响在跑任务的轮询与回填，并说明仍在进行', async () => {
    seed([node('a', { status: 'running', taskId: 'task-1', prompt: '一只猫' })])
    renderNode(ImageNode, 'a', useCanvasStore.getState().nodes[0].data, false)

    // 收起态立刻说明：任务在跑，收起不会丢结果 —— 必须是"看得见"，不是只存在于 DOM
    const notices = screen.getByTestId('node-panel-notices')
    expect(notices).toBeVisible()
    expect(notices).toHaveTextContent('收起参数不影响结果回填')
    // 表单本体是隐藏的，不会把整块参数挤在作品下面
    expect(screen.getByTestId('node-panel-form')).not.toBeVisible()

    await waitFor(() =>
      expect(useCanvasStore.getState().nodes[0].data.status).toBe('succeeded'),
    )
    expect(getTask).toHaveBeenCalledWith('task-1')
    expect(useCanvasStore.getState().nodes[0].data.taskId).toBeUndefined()
  })

  it('失败原因在收起态照常可见（不编造，只用服务端给的原因）', async () => {
    vi.mocked(getTask).mockResolvedValue({
      id: 'task-1', status: 'failed', asset_id: null,
      error_code: 'upstream_timeout', error_message: '上游超时，请稍后重试', credit_cost: 0,
    })
    seed([node('a', { status: 'running', taskId: 'task-1', prompt: '一只猫' })])
    renderNode(ImageNode, 'a', useCanvasStore.getState().nodes[0].data, false)

    const notices = screen.getByTestId('node-panel-notices')
    await waitFor(() => expect(notices).toHaveTextContent('上游超时，请稍后重试'))
    // 失败原因在收起态必须真实可见（上一版把它藏在 hidden 容器里，属于缺陷）
    expect(within(notices).getByText('上游超时，请稍后重试')).toBeVisible()
    expect(notices).toBeVisible()
    expect(screen.getByTestId('node-card')).toHaveAttribute('data-expanded', 'false')
  })

  it('结算提醒与上游来源在收起态照常显示', async () => {
    seed(
      [
        node('src', { kind: 'text', status: 'succeeded', assetId: undefined, title: '文案' }),
        node('a', { prompt: '一只猫', billingWarning: '本次实际消耗高于预扣，差额未收取' }, false),
      ],
      [{ id: 'e1', source: 'src', target: 'a' }],
    )
    const nodes = useCanvasStore.getState().nodes
    renderNode(ImageNode, 'a', nodes[1].data, false)

    const notices = screen.getByTestId('node-panel-notices')
    expect(within(notices).getByText('本次实际消耗高于预扣，差额未收取')).toBeVisible()
    expect(notices).toBeVisible()
    // 上游还没有产物时，连接说明必须如实写"等待/还没有结果"，不能装作已就绪
    expect(notices).toBeVisible()
    expect(notices.textContent).toMatch(/还没有结果|等待/)
  })
})
