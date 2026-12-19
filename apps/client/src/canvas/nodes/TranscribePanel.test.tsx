import { cleanup, fireEvent, render, screen, waitFor, act } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generate, getTask } from '@/api/client'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { getNodeFailure, resetNodeFailures } from '../nodeFailure'
import { TranscribePanel } from './TranscribePanel'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  generate: vi.fn(), getTask: vi.fn(),
}))

const model = {
  uid: 'uid-asr', id: 'mock-transcribe', provider: 'mock', display_name: '模拟转写',
  kind: 'transcribe', credit_rate: 1, supports_reference: false,
}

/** 上游音频节点已经失败：手动换上的音频必须顶替它，而不是继续被阻塞 */
const upstreamAudio: CanvasNode = {
  id: 'audio', position: { x: 0, y: 0 },
  data: { kind: 'audio', title: '上游音频', status: 'failed', assetId: 'audio-A' },
}
const transcribe = (patch: Partial<CanvasNode['data']> = {}): CanvasNode => ({
  id: 'transcribe', position: { x: 0, y: 0 },
  data: { kind: 'transcribe', title: '转写', status: 'idle', modelId: 'uid-asr', prompt: '', ...patch },
})

beforeEach(() => {
  resetNodeFailures()
  vi.mocked(generate).mockReset().mockResolvedValue({ task_id: 'task-new', credit_cost: 1, credits_left: 100 })
  vi.mocked(getTask).mockReset().mockResolvedValue({ id: 'task-9', status: 'succeeded', asset_id: 'asset-9', error_code: null, error_message: null, credit_cost: 1 })
  useCanvasStore.setState({
    nodes: [upstreamAudio, transcribe({ refAssetIds: ['audio-B'] })],
    edges: [{ id: 'e', source: 'audio', target: 'transcribe' }],
    models: [model], modelsLoaded: true, canvasId: null, dirty: false,
  })
})
afterEach(cleanup)

describe('转文字节点的替换语义与轮询恢复', () => {
  it('手动换上的音频替换上游，只提交一份且不被上游失败阻塞', async () => {
    // 提交后任务处于运行中：节点应记住 task_id 供刷新恢复
    vi.mocked(getTask).mockResolvedValue({ id: 'task-new', status: 'running', asset_id: null, error_code: null, error_message: null, credit_cost: 1 })
    render(<TranscribePanel nodeId="transcribe" />)
    const button = screen.getByLabelText('识别语音')
    expect(button).toBeEnabled()
    expect(screen.queryByText(/上游失败/)).not.toBeInTheDocument()
    fireEvent.click(button)
    await waitFor(() => expect(generate).toHaveBeenCalledWith('transcribe', 'uid-asr', '', ['audio-B']))
    const submitted = useCanvasStore.getState().nodes.find((n) => n.id === 'transcribe')?.data
    expect(submitted?.taskId).toBe('task-new')
    expect(submitted?.status).toBe('queued')
  })

  it('刷新后带着运行中的任务恢复轮询，不重复提交', async () => {
    useCanvasStore.setState({ nodes: [transcribe({ status: 'queued', taskId: 'task-9', refAssetIds: ['audio-B'] })] })
    render(<TranscribePanel nodeId="transcribe" />)
    await waitFor(() => expect(useCanvasStore.getState().nodes[0].data.assetId).toBe('asset-9'))
    expect(useCanvasStore.getState().nodes[0].data.taskId).toBeUndefined()
    expect(useCanvasStore.getState().nodes[0].data.status).toBe('succeeded')
    expect(generate).not.toHaveBeenCalled()
  })

  it('已有任务在跑时按钮不可点，避免重复扣费', () => {
    useCanvasStore.setState({ nodes: [transcribe({ status: 'running', taskId: 'task-9', refAssetIds: ['audio-B'] })] })
    render(<TranscribePanel nodeId="transcribe" />)
    expect(screen.getByLabelText('识别语音')).toBeDisabled()
  })
})

describe('转写面板的执行态同样以权威任务为准', () => {
  const runningNode = {
    id: 'tr', position: { x: 0, y: 0 },
    data: { kind: 'transcribe' as const, title: '转文字', status: 'queued' as const, taskId: 'task-ext', refAssetIds: ['audio-1'] },
  }
  const doneNode = {
    id: 'tr', position: { x: 0, y: 0 },
    data: { kind: 'transcribe' as const, title: '转文字', status: 'succeeded' as const, assetId: 'text-1', refAssetIds: ['audio-1'] },
  }

  it('外部 runner 写 queued+taskId，随后成功并清掉 id：模型与开始按钮恢复可用', async () => {
    // 本地轮询永远拿不到终态（runner 抢先）
    vi.mocked(getTask).mockResolvedValue({ id: 'task-ext', status: 'running', asset_id: null, error_code: null, error_message: null, credit_cost: 0 } as never)
    useCanvasStore.setState({
      nodes: [runningNode], edges: [],
      // 有可用音频模型，才能验证"模型下拉从 disabled 恢复成可用"
      models: [{
        uid: 'uid-asr', id: 'uid-asr', provider: 'mock', display_name: '转写',
        kind: 'transcribe', credit_rate: 1, supports_reference: true,
      }],
      modelsLoaded: true, credits: 100, freeCredits: 0, freeWallet: null,
    })
    render(<TranscribePanel nodeId="tr" />)
    await waitFor(() => expect(screen.getByRole('combobox')).toBeDisabled())

    act(() => {
      useCanvasStore.setState({ nodes: [doneNode] })
    })

    await waitFor(() => expect(screen.getByRole('combobox')).toBeEnabled())
  })
})

describe('转写失败：原因留在节点上', () => {
  it('任务失败后节点上写着上游原话', async () => {
    useCanvasStore.setState({
      nodes: [transcribe({ status: 'queued', taskId: 'task-bad', refAssetIds: ['audio-B'] })],
      edges: [],
    })
    vi.mocked(getTask).mockResolvedValue({
      id: 'task-bad', status: 'failed', asset_id: null,
      error_code: 'asr_failed', error_message: '音频里没有人声', credit_cost: 1,
    })
    render(<TranscribePanel nodeId="transcribe" />)

    await waitFor(() => expect(getNodeFailure('transcribe')?.reason).toBe('音频里没有人声'))
  })

  it('成功结束后清掉旧的失败原因', async () => {
    useCanvasStore.setState({
      nodes: [transcribe({ status: 'queued', taskId: 'task-9', refAssetIds: ['audio-B'] })],
      edges: [],
    })
    render(<TranscribePanel nodeId="transcribe" />)

    await waitFor(() => expect(useCanvasStore.getState().nodes[0].data.status).toBe('succeeded'))
    expect(getNodeFailure('transcribe')).toBeUndefined()
  })
})
