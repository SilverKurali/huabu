import { ReactFlowProvider } from '@xyflow/react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getTask, listOperators, operate, refreshBalances, refreshCredits } from '@/api/client'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { Canvas } from './Canvas'
import { Toolbar } from './Toolbar'
import { applyImageTransform } from './transform/applyTransform'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listOperators: vi.fn(),
  operate: vi.fn(), getTask: vi.fn(),
  refreshBalances: vi.fn(), refreshCredits: vi.fn(),
}))

vi.mock('./transform/applyTransform', async (original) => ({
  ...await original<typeof import('./transform/applyTransform')>(),
  applyImageTransform: vi.fn(),
}))

beforeEach(() => {
  vi.mocked(applyImageTransform).mockReset()
  vi.mocked(listOperators).mockReset().mockResolvedValue([
    { key: 'upscale', label: '高清', credit_rate: 10 },
    { key: 'angle', label: '多角度', credit_rate: 12 },
    { key: 'variation', label: '变体', credit_rate: 8 },
  ])
  vi.mocked(operate).mockReset().mockResolvedValue({ task_id: 'op-task', credit_cost: 10, credits_left: 90 })
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 77, freeCredits: 0, freeWallet: null })
  vi.mocked(refreshCredits).mockReset().mockResolvedValue(77)
  useCanvasStore.setState({
    nodes: [{
      id: 'image-1', type: 'image', position: { x: 0, y: 0 }, selected: true,
      data: { kind: 'image', title: '图', status: 'succeeded', assetId: 'asset-1' },
    }],
    edges: [], credits: 100,
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

/**
 * 付费算子现在点一下只开确认弹窗、不直接扣费（计划书 C5）：
 * 所以要跑一次真正的算子任务，必须再点一次弹窗里的确认钮。
 */
async function confirmOperator(button: HTMLElement) {
  fireEvent.click(button)
  const dialog = await screen.findByRole('dialog', { name: /运行付费算子/ })
  fireEvent.click(within(dialog).getByRole('button', { name: /并运行/ }))
  return dialog
}

async function mount() {
  render(
    <ReactFlowProvider>
      <Canvas />
      <Toolbar />
    </ReactFlowProvider>,
  )
  await waitFor(() => expect(document.querySelectorAll('.react-flow__node').length).toBe(1))
  return await screen.findByTitle(/高清/)
}

describe('算子任务的余额刷新', () => {
  it('算子成功结束后刷新真实余额', async () => {
    vi.mocked(getTask).mockReset().mockResolvedValue({
      id: 'op-task', status: 'succeeded', asset_id: 'asset-2', error_code: null,
      error_message: null, credit_cost: 10,
    })
    const button = await mount()
    await confirmOperator(button)
    await waitFor(() => expect(refreshBalances).toHaveBeenCalled())
    await waitFor(() => expect(useCanvasStore.getState().credits).toBe(77))
  })

  it('算子失败退款后同样刷新余额，不留旧数字', async () => {
    vi.mocked(getTask).mockReset().mockResolvedValue({
      id: 'op-task', status: 'failed', asset_id: null, error_code: 'provider_error',
      error_message: '模拟失败', credit_cost: 0,
    })
    const button = await mount()
    await confirmOperator(button)
    await waitFor(() => expect(refreshBalances).toHaveBeenCalled())
    await waitFor(() => expect(useCanvasStore.getState().credits).toBe(77))
  })
})

describe('付费算子的双钱包口径', () => {
  it('算子标注为付费算子并带固定积分', async () => {
    const button = await mount()
    expect(button).toBeEnabled()
    expect(button.getAttribute('title')).toContain('付费算子 10 积分')
  })

  it('付费欠款时算子置灰并给出欠款原因', async () => {
    useCanvasStore.setState({ credits: -15 })
    const button = await mount()
    expect(button).toBeDisabled()
    expect(button.getAttribute('title')).toContain('高清 · 付费算子 10 积分')
    expect(button.getAttribute('title')).toContain('付费欠 15 积分，充值后可继续')
  })

  it('免费额度为 0 不影响付费算子', async () => {
    useCanvasStore.setState({ credits: 50, freeCredits: 0 })
    const button = await mount()
    expect(button).toBeEnabled()
  })
})

describe('付费算子的钮面标价与轻确认', () => {
  it('三个算子都在钮面写价格，不再只藏在 title 里', async () => {
    await mount()
    expect(screen.getByTestId('operator-upscale')).toHaveTextContent('高清10')
    expect(screen.getByTestId('operator-angle')).toHaveTextContent('多角度12')
    expect(screen.getByTestId('operator-variation')).toHaveTextContent('变体8')
  })

  it('点一下只开确认弹窗，不发起算子请求、不扣费', async () => {
    // 确认之后真的会跑任务：先把 getTask 备好，免得 2s 轮询留到下个用例
    vi.mocked(getTask).mockReset().mockResolvedValue({
      id: 'op-task', status: 'succeeded', asset_id: 'asset-2', error_code: null,
      error_message: null, credit_cost: 10,
    })
    const button = await mount()
    fireEvent.click(button)

    const dialog = await screen.findByRole('dialog', { name: /运行付费算子「高清」/ })
    expect(dialog).toHaveAccessibleDescription(/扣除 10 积分/)
    expect(operate).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().credits).toBe(100)

    fireEvent.click(within(dialog).getByRole('button', { name: /扣除 10 积分并运行/ }))
    await waitFor(() => expect(operate).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(refreshBalances).toHaveBeenCalled())
  })

  it('取消确认就什么都不发生', async () => {
    const button = await mount()
    fireEvent.click(button)
    const dialog = await screen.findByRole('dialog', { name: /运行付费算子/ })
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))

    await waitFor(() => expect(screen.queryByRole('dialog', { name: /运行付费算子/ })).toBeNull())
    expect(operate).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().credits).toBe(100)
  })
})

describe('本地变换错误', () => {
  it('通过 portal alert 保留真实错误，不再调用原生 alert', async () => {
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {})
    vi.mocked(applyImageTransform).mockResolvedValue({
      ok: false,
      message: '服务端原始错误：上传空间不足',
    })
    await mount()

    fireEvent.click(screen.getByRole('button', { name: '旋转' }))

    const dialog = await screen.findByRole('alertdialog', { name: '变换失败' })
    expect(dialog).toHaveAccessibleDescription('服务端原始错误：上传空间不足')
    expect(dialog.parentElement?.parentElement).toBe(document.body)
    expect(alert).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '旋转' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })
})

describe('可发现的粘贴按钮', () => {
  async function mountPaste() {
    render(
      <ReactFlowProvider>
        <Canvas />
        <Toolbar />
      </ReactFlowProvider>,
    )
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node').length).toBeGreaterThan(0))
    return screen.getByTestId('toolbar-paste')
  }

  it('剪贴板为空时禁用', async () => {
    useCanvasStore.setState({
      nodes: [{ id: 'a', type: 'text', position: { x: 0, y: 0 }, selected: true, data: { kind: 'text', title: 'a', status: 'idle' } }],
      edges: [], groups: [], clipboard: null, canvasId: 'canvas-1',
    })
    const button = await mountPaste()
    expect(button).toBeDisabled()
  })

  it('有剪贴板时可用：粘贴一次即整组节点+内部边+分组，并可一次撤销', async () => {
    useCanvasStore.setState({
      nodes: [
        { id: 'a', type: 'text', position: { x: 0, y: 0 }, selected: true, data: { kind: 'text', title: 'a', status: 'idle' } },
        { id: 'b', type: 'text', position: { x: 200, y: 0 }, data: { kind: 'text', title: 'b', status: 'idle' } },
      ],
      edges: [{ id: 'e1', source: 'a', target: 'b' }],
      groups: [{ id: 'g1', name: '分组 1', x: 0, y: 0, w: 400, h: 300, memberIds: ['a', 'b'] }],
      clipboard: null, canvasId: 'canvas-1',
    })
    const button = await mountPaste()
    expect(button).toBeDisabled()

    act(() => { useCanvasStore.getState().copySelection(['a', 'b']) })
    await waitFor(() => expect(screen.getByTestId('toolbar-paste')).toBeEnabled())

    fireEvent.click(screen.getByTestId('toolbar-paste'))
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(4))
    expect(useCanvasStore.getState().edges).toHaveLength(2)
    expect(useCanvasStore.getState().groups).toHaveLength(2)

    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().nodes).toHaveLength(2)
    expect(useCanvasStore.getState().edges).toHaveLength(1)
    expect(useCanvasStore.getState().groups).toHaveLength(1)
  })
})

/**
 * R20 拼合入口：入口只对「2–9 张有产物的图片」出现。
 *
 * 多选这条是重点：Toolbar 用 `selectedNodes[0]` 决定要不要画整行，所以必须真的验一次
 * 「多选时整行还在、按钮也出来了」——只验单选等于没验到接线。传入的选中顺序也刻意
 * 与画布位置不同，弹窗里的拼合顺序不该受它影响（那是弹窗测试的题目）。
 */
describe('拼合图片入口', () => {
  function node(
    id: string,
    kind: CanvasNode['data']['kind'],
    x: number,
    assetId?: string,
  ): CanvasNode {
    return {
      id,
      type: kind,
      position: { x, y: 0 },
      selected: true,
      data: { kind, title: id, status: 'succeeded', assetId },
    }
  }

  async function mountWith(nodes: CanvasNode[]) {
    useCanvasStore.setState({ nodes, edges: [], credits: 100 })
    render(
      <ReactFlowProvider>
        <Canvas />
        <Toolbar />
      </ReactFlowProvider>,
    )
    await waitFor(() => expect(
      document.querySelectorAll('.react-flow__node').length,
    ).toBe(nodes.length))
  }

  it('多选 2 张有产物的图片：整行工具栏在，入口也在', async () => {
    await mountWith([
      node('image-2', 'image', 400, 'asset-2'),
      node('image-1', 'image', 0, 'asset-1'),
    ])
    const action = await screen.findByTestId('contact-sheet-action')
    expect(action).toHaveTextContent('联系表 2')
    // 整行主体确实渲染了：不是"只有单选才画工具栏"的那种接线
    expect(screen.getByTitle(/高清 · 付费算子/)).toBeInTheDocument()
  })

  it('只选 1 张图片：不出现入口（一张不叫拼合）', async () => {
    await mountWith([node('image-1', 'image', 0, 'asset-1')])
    expect(screen.queryByTestId('contact-sheet-action')).toBeNull()
  })

  it('选 2 个有产物的视频节点：不出现入口（拼合只吃图片）', async () => {
    await mountWith([
      node('video-1', 'video', 0, 'asset-v1'),
      node('video-2', 'video', 400, 'asset-v2'),
    ])
    expect(screen.queryByTestId('contact-sheet-action')).toBeNull()
  })
})

describe('服务端单源算子报价同步', () => {
  it('服务端返回动态价格时，工具栏按钮与确认弹窗同步展示最新报价', async () => {
    vi.mocked(listOperators).mockReset().mockResolvedValue([
      { key: 'upscale', label: '高清', credit_rate: 25 },
      { key: 'angle', label: '多角度', credit_rate: 30 },
      { key: 'variation', label: '变体', credit_rate: 15 },
    ])
    const button = await mount()

    await waitFor(() => {
      expect(button.getAttribute('title')).toContain('付费算子 25 积分')
    })
    expect(screen.getByTestId('operator-upscale')).toHaveTextContent('高清25')

    fireEvent.click(button)
    const dialog = await screen.findByRole('dialog', { name: /运行付费算子「高清」/ })
    expect(dialog).toHaveAccessibleDescription(/扣除 25 积分/)
    expect(within(dialog).getByRole('button', { name: /扣除 25 积分并运行/ })).toBeInTheDocument()
  })

  it('listOperators 请求失败时平滑兜底展示默认报价（10/12/8）', async () => {
    vi.mocked(listOperators).mockReset().mockRejectedValue(new Error('network error'))
    const button = await mount()

    await waitFor(() => expect(listOperators).toHaveBeenCalledTimes(1))
    expect(button.getAttribute('title')).toContain('付费算子 10 积分')
    expect(screen.getByTestId('operator-upscale')).toHaveTextContent('高清10')
    expect(screen.getByTestId('operator-angle')).toHaveTextContent('多角度12')
    expect(screen.getByTestId('operator-variation')).toHaveTextContent('变体8')
  })
})
