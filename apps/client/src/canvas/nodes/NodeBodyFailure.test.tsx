import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CanvasNodeData } from '@huabu/shared'

import { useCanvasStore } from '@/store/canvas'

import { clearNodeFailure, resetNodeFailures, setNodeFailure } from '../nodeFailure'
import { useRunner } from '../runnerStore'
import { NodeBody } from './NodeBody'

vi.mock('@/api/useAsset', () => ({
  useAsset: (assetId?: string) => assetId ? { type: 'image', url: `blob:${assetId}` } : undefined,
}))

/**
 * 失败原因必须**在节点上**看得见：toast 三秒就没了，节点会一直在。
 *
 * 这里只渲染 `NodeBody`（不需要画布上下文）：它是失败态唯一的渲染出口，
 * 九个节点组件都只是把 `nodeId` 透进来。
 */
function data(patch: Partial<CanvasNodeData> = {}): CanvasNodeData {
  return { kind: 'image', title: '开场口播', ...patch } as CanvasNodeData
}

beforeEach(() => {
  resetNodeFailures()
  useRunner.getState().reset()
  useCanvasStore.setState({ edges: [] })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('NodeBody 失败态：原因 + 下一步', () => {
  it('有失败记录时渲染上游原因与动作，并且仍以「生成失败」开头', () => {
    setNodeFailure('n1', { code: 'video_queue_full', message: null })

    render(<NodeBody data={data({ status: 'failed' })} nodeId="n1" creative />)

    expect(screen.getByText('生成失败')).toBeTruthy()
    // 逐字：这条就是用户这次撞上的那行（`error_code='video_queue_full'`、message 为空）
    expect(screen.getByText('上游繁忙（排队已满），稍等几分钟再点一次生成即可')).toBeTruthy()
    expect(screen.getByText('等几分钟后再提交一次，不用改参数。')).toBeTruthy()
  })

  it('本机没有记录时给诚实的兜底，不编原因', () => {
    render(<NodeBody data={data({ status: 'failed' })} nodeId="n-unknown" creative />)

    expect(screen.getByText('生成失败')).toBeTruthy()
    expect(
      screen.getByText('上次失败的原因没有保存在本机，可在「任务中心」按时间找到这条任务'),
    ).toBeTruthy()
  })

  it('不传 nodeId 时与改动前完全一致：只有「生成失败」四个字', () => {
    setNodeFailure('n1', { code: 'video_queue_full' })

    render(<NodeBody data={data({ status: 'failed' })} creative />)

    expect(screen.getByText('生成失败')).toBeTruthy()
    expect(screen.queryByText('上游繁忙（排队已满），稍等几分钟再点一次生成即可')).toBeNull()
    expect(screen.queryByText(/上次失败的原因没有保存在本机/)).toBeNull()
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
  })

  it('失败但有历史产物时显示当前版本、保留最近失败提示和两种重试，切换版本会更新预览', () => {
    const run = vi.spyOn(useRunner.getState(), 'run').mockResolvedValue()
    useCanvasStore.setState({
      edges: [
        { id: 'e1', source: 'n1', target: 'n2' },
        { id: 'e2', source: 'n2', target: 'n3' },
      ],
    })
    const versions = [{ assetId: 'asset-v1' }, { assetId: 'asset-v2' }]
    const { rerender } = render(
      <NodeBody
        data={data({ status: 'failed', assetId: 'asset-v1', resultVersions: versions })}
        nodeId="n1"
        creative
      />,
    )

    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:asset-v1')
    expect(screen.getByText('最近生成失败，当前显示历史版本')).toBeInTheDocument()
    expect(screen.queryByText('生成失败')).not.toBeInTheDocument()

    rerender(
      <NodeBody
        data={data({ status: 'failed', assetId: 'asset-v2', resultVersions: versions })}
        nodeId="n1"
        creative
      />,
    )
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:asset-v2')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(run).toHaveBeenNthCalledWith(1, ['n1'])
    const downstream = screen.getByRole('button', { name: '含下游' })
    expect(downstream.parentElement?.style.flex).toBe('0 0 auto')
    fireEvent.click(downstream)
    expect(run).toHaveBeenNthCalledWith(2, ['n1', 'n2', 'n3'])
  })

  it('节点不是失败态时不显示失败块（成功节点上挂着旧理由比没有理由更糟）', () => {
    setNodeFailure('n1', { code: 'video_queue_full' })

    render(<NodeBody data={data({ status: 'succeeded' })} nodeId="n1" creative />)

    expect(screen.queryByText('生成失败')).toBeNull()
    expect(screen.queryByText('上游繁忙（排队已满），稍等几分钟再点一次生成即可')).toBeNull()
  })

  it('清掉记录后立刻不再显示（订阅生效，不需要节点重挂）', () => {
    setNodeFailure('n1', { code: 'video_queue_full' })
    const { rerender } = render(<NodeBody data={data({ status: 'failed' })} nodeId="n1" creative />)
    expect(screen.getByText('上游繁忙（排队已满），稍等几分钟再点一次生成即可')).toBeTruthy()

    act(() => clearNodeFailure('n1'))
    rerender(<NodeBody data={data({ status: 'failed' })} nodeId="n1" creative />)

    expect(screen.queryByText('上游繁忙（排队已满），稍等几分钟再点一次生成即可')).toBeNull()
    expect(
      screen.getByText('上次失败的原因没有保存在本机，可在「任务中心」按时间找到这条任务'),
    ).toBeTruthy()
  })

  it('失败块的盒子高度锁定 150px（与今天一致），不会把卡片撑高', () => {
    setNodeFailure('n1', { code: 'video_queue_full' })
    const { container } = render(<NodeBody data={data({ status: 'failed' })} nodeId="n1" creative />)

    const box = container.firstElementChild as HTMLElement
    expect(box.style.height).toBe('150px')
    // 不许用 minHeight 让内容决定高度（卡片一变高，连线/分组框/用户记住的位置全跟着动）
    expect(box.style.minHeight).toBe('')
    expect(box.style.overflow).toBe('hidden')
  })

  it('没有下游时只显示单节点重试，按钮不参与画布拖拽/平移', () => {
    const run = vi.spyOn(useRunner.getState(), 'run').mockResolvedValue()
    render(<NodeBody data={data({ status: 'failed' })} nodeId="n1" creative />)

    const retry = screen.getByRole('button', { name: '重试' })
    expect(retry).toHaveClass('nodrag', 'nopan')
    expect(screen.queryByRole('button', { name: '含下游' })).toBeNull()
    fireEvent.click(retry)

    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(['n1'])
  })

  it('含下游只提交起点和传递下游，不带入上游、无关节点或重复 id', () => {
    const run = vi.spyOn(useRunner.getState(), 'run').mockResolvedValue()
    useCanvasStore.setState({
      edges: [
        { id: 'e0', source: 'upstream', target: 'n1' },
        { id: 'e1', source: 'n1', target: 'n2' },
        { id: 'e2', source: 'n1', target: 'n3' },
        { id: 'e3', source: 'n2', target: 'n4' },
        { id: 'e4', source: 'n3', target: 'n4' },
        { id: 'e5', source: 'unrelated', target: 'other' },
      ],
    })
    render(<NodeBody data={data({ status: 'failed' })} nodeId="n1" creative />)

    const downstream = screen.getByRole('button', { name: '含下游' })
    expect(downstream).toHaveClass('nodrag', 'nopan')
    fireEvent.click(downstream)

    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(['n1', 'n2', 'n3', 'n4'])
  })

  it('runner 全局运行中或节点仍有 taskId 时禁用两个重试入口，不会重复提交', () => {
    const run = vi.spyOn(useRunner.getState(), 'run').mockResolvedValue()
    useCanvasStore.setState({ edges: [{ id: 'e1', source: 'n1', target: 'n2' }] })
    useRunner.setState({ running: true })
    const { rerender } = render(<NodeBody data={data({ status: 'failed' })} nodeId="n1" creative />)
    expect(screen.getByRole('button', { name: '重试' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '含下游' })).toBeDisabled()

    act(() => useRunner.setState({ running: false }))
    rerender(<NodeBody data={data({ status: 'failed', taskId: 'task-active' })} nodeId="n1" creative />)
    const retry = screen.getByRole('button', { name: '重试' })
    const downstream = screen.getByRole('button', { name: '含下游' })
    expect(retry).toBeDisabled()
    expect(downstream).toBeDisabled()
    fireEvent.click(retry)
    fireEvent.click(downstream)
    expect(run).not.toHaveBeenCalled()
  })

  it('长原因用 line-clamp 吃掉，不换行到撑高盒子', () => {
    // 用**认不出**的长串：能认出的会被翻成一句短人话，测不到截断
    setNodeFailure('n1', { message: `奇怪的错误 ${'详情'.repeat(80)}` })
    const { container } = render(<NodeBody data={data({ status: 'failed' })} nodeId="n1" creative />)

    const box = container.firstElementChild as HTMLElement
    const reason = box.children[1] as HTMLElement
    // -webkit-line-clamp 只能通过 style 读（jsdom 不解析简写）
    expect(reason.style.webkitLineClamp).toBe('3')
    expect(reason.style.overflow).toBe('hidden')
    // 全文仍在 title 里，鼠标悬停可读
    expect(reason.getAttribute('title')).toContain('奇怪的错误')
  })
})
