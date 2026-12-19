/**
 * 面板真的接管了轮询权（`task/taskPollLease.ts` 的**接线**测试）。
 *
 * 接管权本身有单测（`task/taskPollLease.test.ts`），但对账能不能让位，取决于
 * **面板有没有真的去接管**。这条接线断掉时症状很隐蔽：功能全都正常，只是对账
 * 偶尔抢在面板前面写回终态，于是余额停在旧数字、结算警告丢掉 —— 单测都是绿的。
 */

import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getTask, listModels, refreshBalances, type TaskDto } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'
import { claimTaskPoll, isTaskPolled, resetTaskPollLeases } from '@/task/taskPollLease'

import { PromptPanel } from './PromptPanel'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  generate: vi.fn(),
  getTask: vi.fn(),
  listModels: vi.fn(),
  refreshBalances: vi.fn(),
  refreshCredits: vi.fn(),
}))

const tokenFor = (sub: string) => [
  btoa(JSON.stringify({ alg: 'none', typ: 'JWT' })),
  btoa(JSON.stringify({ sub })).replace(/=+$/, ''),
  'sig-lease',
].join('.')

const node = (patch: Partial<CanvasNode['data']> = {}): CanvasNode => ({
  id: 'image',
  type: 'image',
  position: { x: 0, y: 0 },
  data: {
    kind: 'image',
    title: '图片',
    status: 'queued',
    taskId: 'old-task',
    prompt: '画图',
    modelId: 'm1',
    ...patch,
  },
})

function seed(patch: Partial<CanvasNode['data']> = {}) {
  useCanvasStore.setState({
    nodes: [node(patch)],
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
    viewport: { x: 0, y: 0, zoom: 1 },
    models: [],
    modelsLoaded: false,
    dirty: false,
    credits: 100,
    freeCredits: 0,
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'p' })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

const succeeded = (assetId: string): TaskDto => ({
  id: 'old-task',
  status: 'succeeded',
  asset_id: assetId,
  error_code: null,
  error_message: null,
  credit_cost: 3,
})

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', tokenFor('user-a'))
  localStorage.setItem('huabu_server', 'http://test:8000')
  resetTaskPollLeases()
  vi.mocked(getTask).mockReset()
  vi.mocked(listModels).mockReset().mockResolvedValue([])
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 42, freeCredits: 0, freeWallet: null })
})

afterEach(cleanup)

describe('面板轮询期间持有接管权，卸载/终态后交还', () => {
  it('挂载即接管；卸载即交还（对账随后能接手）', async () => {
    seed()
    vi.mocked(getTask).mockReturnValue(deferred<TaskDto>().promise as never)

    const view = render(<PromptPanel nodeId="image" data={node().data} />)
    await waitFor(() => expect(getTask).toHaveBeenCalledWith('old-task'))
    expect(isTaskPolled('old-task')).toBe(true)

    view.unmount()
    expect(isTaskPolled('old-task')).toBe(false)
  })

  it('拿到终态后交还接管权（任务已经没人需要轮询了）', async () => {
    seed()
    const d = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(d.promise as never)

    render(<PromptPanel nodeId="image" data={node().data} />)
    await waitFor(() => expect(getTask).toHaveBeenCalled())
    expect(isTaskPolled('old-task')).toBe(true)

    await act(async () => {
      d.resolve(succeeded('asset-1'))
      await d.promise
      await Promise.resolve()
    })
    expect(isTaskPolled('old-task')).toBe(false)
  })

  it('已有别人接管时不重复轮询（同一个任务只有一个轮询者）', async () => {
    seed()
    vi.mocked(getTask).mockReturnValue(deferred<TaskDto>().promise as never)
    // 模拟"对账已经接管了这个任务"
    claimTaskPoll('old-task')

    render(<PromptPanel nodeId="image" data={node().data} />)
    await act(async () => { await Promise.resolve() })

    expect(getTask).not.toHaveBeenCalled()
  })
})
