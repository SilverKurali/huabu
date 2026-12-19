import { StrictMode } from 'react'

import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getTask, listModels, refreshBalances, type TaskDto } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { PromptPanel } from './PromptPanel'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  generate: vi.fn(),
  getTask: vi.fn(),
  listModels: vi.fn(),
  refreshBalances: vi.fn(),
  refreshCredits: vi.fn(),
}))

/**
 * 轮询的上下文归属（R9 回归）。
 *
 * 真实缺陷：`pollTask` 的 cleanup 只 clearInterval，不置闭包里的 `stopped`；
 * 旧任务在飞的 `getTask` / `refreshBalances` 回来时照样写节点、写余额。
 * 切图（含同 nodeId）、重新装载同一张图、换 token、卸载之后，这些迟到写入
 * 会污染新图/新账号。这里用 deferred 的 getTask 精确复现。
 */

/** 带 sub 的假 JWT：`currentIdentity()` 靠 payload.sub 认出身份 */
const tokenFor = (sub: string, nonce = 'n1') => [
  btoa(JSON.stringify({ alg: 'none', typ: 'JWT' })),
  btoa(JSON.stringify({ sub })).replace(/=+$/, ''),
  `sig-${nonce}`,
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

const dto = {
  id: 'image',
  kind: 'image',
  title: '图片',
  x: 0,
  y: 0,
  status: 'queued',
  params: { prompt: '画图', model_id: 'm1' },
  task_id: 'old-task',
}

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

const live = () => useCanvasStore.getState().nodes[0]

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', tokenFor('user-a'))
  localStorage.setItem('huabu_server', 'http://test:8000')
  vi.mocked(getTask).mockReset()
  vi.mocked(listModels).mockReset().mockResolvedValue([])
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 42, freeCredits: 0, freeWallet: null })
})

afterEach(cleanup)

async function settle<T>(d: { promise: Promise<T>; resolve: (value: T) => void }, value: T) {
  await act(async () => {
    d.resolve(value)
    await d.promise
    // 让 tick 的后续 microtask（终态写入）跑完
    await Promise.resolve()
  })
}

describe('轮询只在同一个节点/同一个任务/同一个上下文里写回', () => {
  it('卸载之后旧任务返回成功：不写产物、不改状态、不刷新余额', async () => {
    seed()
    const d = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(d.promise as never)
    const view = render(<PromptPanel nodeId="image" data={node().data} />)
    await waitFor(() => expect(getTask).toHaveBeenCalledWith('old-task'))

    view.unmount()
    await settle(d, succeeded('late-asset'))

    expect(live().data.assetId).toBeUndefined()
    expect(live().data.taskId).toBe('old-task')
    expect(live().data.status).toBe('queued')
    expect(vi.mocked(refreshBalances)).not.toHaveBeenCalled()
  })

  it('切到另一张图（同 nodeId）后旧任务返回：零写入', async () => {
    seed()
    const d = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(d.promise as never)
    render(<PromptPanel nodeId="image" data={node().data} />)
    await waitFor(() => expect(getTask).toHaveBeenCalled())

    act(() => {
      useCanvasStore.setState({ canvasId: 'canvas-2' })
      useProjectStore.setState({ canvasId: 'canvas-2' })
    })
    await settle(d, succeeded('late-asset'))

    expect(live().data.assetId).toBeUndefined()
    expect(live().data.taskId).toBe('old-task')
    expect(vi.mocked(refreshBalances)).not.toHaveBeenCalled()
  })

  it('同一张图重新装载（canvasEpoch 变化）后旧任务返回：零写入', async () => {
    seed()
    const d = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(d.promise as never)
    render(<PromptPanel nodeId="image" data={node().data} />)
    await waitFor(() => expect(getTask).toHaveBeenCalled())

    act(() => {
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-1',
        name: '同一张图',
        version: 9,
        viewport: { x: 0, y: 0, zoom: 1 },
        nodes: [dto],
        edges: [],
        groups: [],
      } as never)
    })
    await settle(d, succeeded('late-asset'))

    expect(live().data.assetId).toBeUndefined()
    expect(live().data.taskId).toBe('old-task')
    expect(vi.mocked(refreshBalances)).not.toHaveBeenCalled()
  })

  it('同账号重新登录（换 token 原文）后旧任务返回：零写入', async () => {
    seed()
    const d = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(d.promise as never)
    render(<PromptPanel nodeId="image" data={node().data} />)
    await waitFor(() => expect(getTask).toHaveBeenCalled())

    // 同 subject、不同 token 原文：sessionKey 不变，只有原始 token 能区分
    localStorage.setItem('huabu_token', tokenFor('user-a', 'reissued'))
    await settle(d, succeeded('late-asset'))
    expect(live().data.assetId).toBeUndefined()
    expect(live().data.taskId).toBe('old-task')
    expect(vi.mocked(refreshBalances)).not.toHaveBeenCalled()
  })

  it('换到另一个账号（token 变了）后旧任务返回：零写入', async () => {
    seed()
    const d = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(d.promise as never)
    render(<PromptPanel nodeId="image" data={node().data} />)
    await waitFor(() => expect(getTask).toHaveBeenCalled())

    localStorage.setItem('huabu_token', tokenFor('user-b'))
    await settle(d, succeeded('late-asset-2'))
    expect(live().data.assetId).toBeUndefined()
    expect(vi.mocked(refreshBalances)).not.toHaveBeenCalled()
  })

  it('节点上的任务已换成别的任务时，旧任务结果不覆盖', async () => {
    seed()
    const d = deferred<TaskDto>()
    // 只有旧任务会返回；新任务的轮询一直挂着，不参与这次断言
    vi.mocked(getTask).mockImplementation(((id: string) => (
      id === 'old-task' ? d.promise : new Promise<TaskDto>(() => {})
    )) as never)
    render(<PromptPanel nodeId="image" data={node().data} />)
    await waitFor(() => expect(getTask).toHaveBeenCalled())

    act(() => {
      useCanvasStore.getState().updateNodeData('image', { taskId: 'newer-task' })
    })
    await settle(d, succeeded('late-asset'))

    expect(live().data.assetId).toBeUndefined()
    expect(live().data.taskId).toBe('newer-task')
  })

  it('终态后的余额刷新迟到（期间已切图）：不写余额，结果也不落地', async () => {
    seed()
    const task = deferred<TaskDto>()
    const balance = deferred<{ credits: number; freeCredits: number; freeWallet: null }>()
    vi.mocked(getTask).mockReturnValue(task.promise as never)
    vi.mocked(refreshBalances).mockReturnValue(balance.promise as never)
    render(<PromptPanel nodeId="image" data={node().data} />)
    await waitFor(() => expect(getTask).toHaveBeenCalled())

    // 终态在同图里落地：这是正常的一次成功
    await settle(task, succeeded('asset-ok'))
    expect(live().data.assetId).toBe('asset-ok')
    await waitFor(() => expect(refreshBalances).toHaveBeenCalled())

    // 余额请求还没回来就切走：迟到的余额不能写到新图上
    act(() => {
      useCanvasStore.setState({ canvasId: 'canvas-2', credits: 1, freeCredits: 7 })
      useProjectStore.setState({ canvasId: 'canvas-2' })
    })
    await act(async () => {
      balance.resolve({ credits: 999, freeCredits: 999, freeWallet: null })
      await balance.promise
      await Promise.resolve()
    })
    expect(useCanvasStore.getState().credits).toBe(1)
    expect(useCanvasStore.getState().freeCredits).toBe(7)
  })

  it('StrictMode 双挂载（setup→cleanup→setup）之后轮询照常完成', async () => {
    seed()
    vi.mocked(getTask).mockResolvedValue(succeeded('asset-ok'))
    render(
      <StrictMode>
        <PromptPanel nodeId="image" data={node().data} />
      </StrictMode>,
    )
    await waitFor(() => expect(live().data.assetId).toBe('asset-ok'))
    expect(live().data.taskId).toBeUndefined()
    expect(live().data.status).toBe('succeeded')
  })

  it('StrictMode 下旧实例的迟到结果仍然被挡掉（重新挂载不让旧请求复活）', async () => {
    seed()
    const d = deferred<TaskDto>()
    vi.mocked(getTask).mockReturnValue(d.promise as never)
    const view = render(
      <StrictMode>
        <PromptPanel nodeId="image" data={node().data} />
      </StrictMode>,
    )
    await waitFor(() => expect(getTask).toHaveBeenCalled())
    view.unmount()
    await settle(d, succeeded('late-asset'))
    expect(live().data.assetId).toBeUndefined()
    expect(vi.mocked(refreshBalances)).not.toHaveBeenCalled()
  })

  it('同一张图里更晚的回执余额先到：迟到的余额刷新不覆盖它', async () => {
    seed()
    const task = deferred<TaskDto>()
    const balance = deferred<{ credits: number; freeCredits: number; freeWallet: null }>()
    vi.mocked(getTask).mockReturnValue(task.promise as never)
    vi.mocked(refreshBalances).mockReturnValue(balance.promise as never)
    render(<PromptPanel nodeId="image" data={node().data} />)
    await waitFor(() => expect(getTask).toHaveBeenCalled())

    await settle(task, succeeded('asset-ok'))
    await waitFor(() => expect(refreshBalances).toHaveBeenCalled())

    // 同一张图、同一上下文里的另一笔回执（例如另一镜刚提交）把余额写成 94
    act(() => {
      useCanvasStore.getState().setBalances(94, 0)
    })

    // A 的 /me 现在才回来，带的是更早的 97：不能覆盖 94
    await act(async () => {
      balance.resolve({ credits: 97, freeCredits: 0, freeWallet: null })
      await balance.promise
      await Promise.resolve()
    })
    expect(useCanvasStore.getState().credits).toBe(94)
  })

  it('同一上下文里的正常终态照常写回（护栏不是把功能关掉）', async () => {
    seed()
    vi.mocked(getTask).mockResolvedValue(succeeded('asset-ok'))
    render(<PromptPanel nodeId="image" data={node().data} />)
    await waitFor(() => expect(live().data.assetId).toBe('asset-ok'))
    expect(live().data.taskId).toBeUndefined()
    expect(live().data.status).toBe('succeeded')
    await waitFor(() => expect(refreshBalances).toHaveBeenCalled())
  })
})
