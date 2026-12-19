/**
 * 节点面板失败理由的两端（写 / 清）。
 *
 * 为什么单独一个文件：`PromptPanel.test.tsx` 里有用例调过 `loadFromServer`，会装上
 * store 的看门狗；同一个文件里后续用例只要出现 `queued + taskId` 的节点，看门狗就
 * 同步 `scanNow` 抢先对账并写回 —— 于是"删掉面板里那行 `setNodeFailure`/`clearNodeFailure`
 * 用例照样绿"（实测：删掉后整文件仍 41 passed）。模块级状态跨用例共享，独立 describe
 * 拦不住，只有独立**文件**拦得住。
 *
 * 本文件一次都不调用 `loadFromServer`，因此写回者只有面板自己。
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { generate, getTask, listModels, refreshBalances, refreshCredits, type ModelDto, type TaskDto } from '@/api/client'
import { getNodeFailure, resetNodeFailures, setNodeFailure } from '@/canvas/nodeFailure'
import { useRunner } from '@/canvas/runnerStore'
import { useTaskStore } from '@/task/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { PromptPanel } from './PromptPanel'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  generate: vi.fn(), getTask: vi.fn(), listModels: vi.fn(),
  refreshBalances: vi.fn(), refreshCredits: vi.fn(),
}))

const freeModel: ModelDto = {
  id: 'free', provider: 'mock', display_name: 'free', kind: 'image', credit_rate: 0,
  supports_reference: true, is_free: true, free_credit_rate: 1,
} as ModelDto

const target: CanvasNode = {
  id: 'image', position: { x: 0, y: 0 },
  data: { kind: 'image', title: '图片', status: 'idle', prompt: '画图', modelId: 'free' },
}

const button = () => screen.getByTitle('生成（Ctrl/Cmd + Enter）')

beforeEach(() => {
  resetNodeFailures()
  vi.mocked(generate).mockReset().mockResolvedValue({ task_id: 'task-new', credit_cost: 0, credits_left: 100 })
  vi.mocked(listModels).mockReset().mockResolvedValue([freeModel])
  vi.mocked(getTask).mockReset().mockResolvedValue({
    id: 'task-new', status: 'running', asset_id: null, error_code: null, error_message: null, credit_cost: 0,
  })
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 100, freeCredits: 10, freeWallet: null })
  vi.mocked(refreshCredits).mockReset().mockResolvedValue(100)
  useCanvasStore.setState({
    nodes: [target], edges: [], canvasId: null, models: [], modelsLoaded: false, dirty: false,
    credits: 100, freeCredits: 10, freeWallet: null,
  })
  useRunner.getState().reset()
  useTaskStore.setState({ notices: [], drawerOpen: false, activeId: null })
})
afterEach(cleanup)

describe('节点面板：失败理由的清理', () => {
  it('重新提交时把上一次的失败原因清掉（健康节点上不许挂着旧理由）', async () => {
    setNodeFailure('image', { code: 'video_queue_full' })
    expect(getNodeFailure('image')).toBeDefined()

    render(<PromptPanel nodeId="image" data={target.data} />)
    await waitFor(() => expect(button()).toBeEnabled())
    fireEvent.click(button())

    await waitFor(() => expect(vi.mocked(generate)).toHaveBeenCalled())
    await waitFor(() => expect(getNodeFailure('image')).toBeUndefined())
  })

  it('任务失败时把上游原话写到节点上（toast 会消失，节点上的理由要一直在）', async () => {
    let finish!: (value: TaskDto) => void
    vi.mocked(getTask).mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const running: CanvasNode = {
      id: 'image', position: { x: 0, y: 0 },
      data: { ...target.data, status: 'queued', taskId: 'task-fail' },
    }
    useCanvasStore.setState({ nodes: [running], edges: [], credits: 100, freeCredits: 10, freeWallet: null })
    useTaskStore.setState({
      notices: [{
        id: 'task-fail', nodeId: 'image', nodeTitle: '图片', modelId: 'free', status: 'running', createdAt: 1,
      }],
      drawerOpen: false,
      activeId: null,
    })

    render(<PromptPanel nodeId="image" data={running.data} />)
    await waitFor(() => expect(vi.mocked(getTask)).toHaveBeenCalled())

    await act(async () => {
      finish({
        id: 'task-fail', status: 'failed', asset_id: null,
        // 容器码（服务端把认不出的供应商码降级成 provider_error）才让 message 细化：
        // 具体码（如 content_rejected）是我们自己写的结论，不会被供应商长句改写
        error_code: 'provider_error', error_message: 'rate limit exceeded', credit_cost: 0,
      })
    })

    await waitFor(() => expect(getNodeFailure('image')?.reason).toBe('请求太频繁，稍等片刻再试'))
    expect(getNodeFailure('image')?.kind).toBe('retry-later')
    expect(useTaskStore.getState().notices[0]?.errorMessage).toBe('rate limit exceeded')
  })
})
