import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  generate,
  getTask,
  listModels,
  refreshBalances,
  refreshCredits,
  saveCanvas,
  type ModelDto,
} from '@/api/client'
import { PromptPanel } from '@/canvas/nodes/PromptPanel'
import { useRunner } from '@/canvas/runnerStore'
import { useProjectStore } from '@/project/store'
import { canvasBinding, useCanvasStore, type CanvasGroup, type CanvasNode } from '@/store/canvas'

/**
 * 分镜配音 + 真实 PromptPanel 的回归。
 *
 * 配音节点一旦挂到画布上，PromptPanel 会立刻跑两条"补默认值"的 effect（模型/音色）。
 * 如果它们在插入后才发现默认值不合法，一次"添加配音"就会被拆成两三条撤销记录 ——
 * 用户按一次撤销只退掉自动补的值，节点还在（看起来像撤销失效）。
 *
 * 所以这里故意**挂真实 PromptPanel** 并用订阅 store 的宿主渲染：撤销/重做真的会
 * 卸载/重挂面板，只碰裸 store 的单测看不到这些。
 *
 * 特别注意：面板挂载时还会真的再发一次 `loadModels()`（添加**之后**的后发请求，
 * R7 的 `modelsRequestSeq++` 挡不住它），所以 `listModels` 必须真实 mock 成一份目录、
 * 让它跑完整条路径 —— 不能 stub 掉 `loadModels` 来回避。第二个用例用延迟 Promise
 * 证明这次后发请求确实发生在添加之后，且同一份目录回来时一个字段都不写、一条历史都不加。
 *
 * 已知边界（继承 PromptPanel 的普通目录刷新语义，本轮不扩大面板/缓存行为）：
 * 如果后台恰好在"本次复核的目录"与"面板挂载时的目录"之间删掉了这个模型/音色，
 * 面板会按自己的默认值规则改写节点的 model/voice，并因此多出一条历史 —— 这与任何
 * 已有节点遇到目录变化时的行为一致。R8 的添加事务只保证"提交那一刻不改旧节点"。
 */
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listModels: vi.fn(),
  generate: vi.fn(),
  getTask: vi.fn(),
  refreshBalances: vi.fn(),
  refreshCredits: vi.fn(),
  saveCanvas: vi.fn(),
  getCanvas: vi.fn(),
}))

const ME = { server: 'http://test:8000', userId: 'user-a' }
vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: () => ME,
}))

const CATALOG: ModelDto[] = [
  {
    id: 'aud-a', provider: 'mock', display_name: '旁白模型', kind: 'audio',
    credit_rate: 2, supports_reference: false,
    voices: [{ id: 'v-calm', label: '沉稳' }, { id: 'v-bright', label: '清亮' }],
  },
  { id: 'aud-b', provider: 'mock', display_name: '便宜配音', kind: 'audio', credit_rate: 1, supports_reference: false },
]

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
  position = { x: 0, y: 0 },
): CanvasNode => ({ id, type: kind, position, data: { kind, title: id, status: 'idle', ...patch } })

const group = (id: string, memberIds: string[]): CanvasGroup => ({
  id, name: `镜头 ${id}`, x: 0, y: 0, w: 420, h: 440, memberIds,
})

const nodes = () => useCanvasStore.getState().nodes

function seedCanvas() {
  useCanvasStore.setState({
    nodes: [
      node('img', 'image', { prompt: '镜头：她回头', modelId: 'model-image' }, { x: 40, y: 60 }),
      node('vid', 'video', { prompt: '推进', modelId: 'model-video' }, { x: 480, y: 60 }),
    ],
    edges: [{ id: 'e-img-vid', source: 'img', target: 'vid' }],
    groups: [group('g1', ['img', 'vid'])],
    canvasId: 'canvas-1', version: 1, viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false, saveStatus: 'saved', saveError: '', saveAttempts: 0, conflict: null,
    conflictBackup: null, conflictResolution: null, draftStatus: 'idle', draftError: '',
    draftOffer: null, canUndo: false, canRedo: false, clipboard: null,
    models: [], modelsLoaded: false, connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project-1' })
}

/** 订阅 store 的宿主：撤销/重做会真的卸载/重挂面板 */
function PanelHost() {
  const live = useCanvasStore((state) => state.nodes)
  return (
    <>
      {live.map((one) => (
        <PromptPanel key={one.id} nodeId={one.id} data={one.data} collapsed />
      ))}
    </>
  )
}

const panelCount = () => screen.queryAllByTestId('node-panel-form').length

async function settle() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    // 再让一轮宏任务过去：目录 promise 的续体与面板 effect 都落定后再断言
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seedCanvas()
  vi.mocked(listModels).mockReset().mockResolvedValue(CATALOG)
  vi.mocked(generate).mockReset().mockResolvedValue({ task_id: 't', credit_cost: 0, credits_left: 100 })
  vi.mocked(getTask).mockReset().mockResolvedValue({
    id: 't', status: 'succeeded', asset_id: 'a', error_code: null, error_message: null, credit_cost: 0,
  })
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 42, freeCredits: 0, freeWallet: null })
  vi.mocked(refreshCredits).mockReset().mockResolvedValue(42)
  vi.mocked(saveCanvas).mockReset()
  useRunner.getState().reset()
})

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('添加配音 + 真实面板：一条历史，撤销卸载、重做重挂', () => {
  it('3 个节点（含配音）挂真实 PromptPanel：面板不补写任何字段，撤销/重做只走这一条历史', async () => {
    const bind = canvasBinding()
    expect(bind).not.toBeNull()
    const result = useCanvasStore.getState().saveStoryboardDubbing({
      binding: bind!,
      groupId: 'g1',
      members: { image: 'img', video: 'vid' },
      text: '雨停之前，你先别走。',
      speaker: '小满',
      modelId: 'aud-a',
      voice: 'v-calm',
      validatedModels: CATALOG,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(nodes()).toHaveLength(3)
    expect(nodes().find((n) => n.id === result.nodeId)?.data).toMatchObject({
      modelId: 'aud-a', voice: 'v-calm', prompt: '雨停之前，你先别走。',
    })

    const snapshotBefore = nodes().map((one) => ({ id: one.id, data: { ...one.data } }))

    render(<PanelHost />)
    await waitFor(() => expect(panelCount()).toBe(3))
    // R90：saveStoryboardDubbing 刚发布目录（时间戳新鲜），面板挂载不再重复拉，
    // 只等目录在 store 里就位
    await waitFor(() => expect(useCanvasStore.getState().models.length).toBeGreaterThan(0))
    await settle()

    // 预填值就是面板自己会选的值 → 它一个字段都不写
    expect(nodes().map((one) => ({ id: one.id, data: { ...one.data } }))).toEqual(snapshotBefore)

    // 一次撤销：配音节点消失，面板真的卸载
    act(() => { useCanvasStore.getState().undo() })
    expect(nodes()).toHaveLength(2)
    expect(useCanvasStore.getState().groups[0].memberIds).toEqual(['img', 'vid'])
    await waitFor(() => expect(panelCount()).toBe(2))
    expect(useCanvasStore.getState().canUndo).toBe(false)

    // 一次重做：配音节点回来、重新挂载，仍然没有新增历史
    act(() => { useCanvasStore.getState().redo() })
    expect(nodes()).toHaveLength(3)
    await waitFor(() => expect(panelCount()).toBe(3))
    await settle()
    expect(nodes().find((n) => n.id === result.nodeId)?.data.voice).toBe('v-calm')
    expect(useCanvasStore.getState().canRedo).toBe(false)

    act(() => { useCanvasStore.getState().undo() })
    expect(nodes()).toHaveLength(2)
    await waitFor(() => expect(panelCount()).toBe(2))
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('面板挂载时真的再发一次 loadModels（添加之后的后发请求）：同一目录回来零写入、零新增历史', async () => {
    const bind = canvasBinding()!
    const result = useCanvasStore.getState().saveStoryboardDubbing({
      binding: bind,
      groupId: 'g1',
      members: { image: 'img', video: 'vid' },
      text: '台词',
      modelId: 'aud-a',
      voice: 'v-calm',
      validatedModels: CATALOG,
    })
    expect(result.ok).toBe(true)

    // 添加动作本身不发目录请求：接下来的那次 loadModels 一定是面板挂载发出的
    expect(vi.mocked(listModels)).not.toHaveBeenCalled()

    let release: (list: ModelDto[]) => void = () => {}
    vi.mocked(listModels).mockReturnValue(new Promise<ModelDto[]>((resolve) => { release = resolve }))

    const snapshotBefore = nodes().map((one) => ({ id: one.id, data: { ...one.data } }))
    // R90：saveStoryboardDubbing 刚发布的目录是新鲜的，面板挂载不会立刻再拉。
    // 把时间戳拨回过去模拟「目录已过期」，面板挂载应合并成一次请求
    // （此前是每个面板各拉一次）。
    act(() => { useCanvasStore.setState({ modelsFetchedAt: 0 }) })
    render(<PanelHost />)
    await waitFor(() => expect(vi.mocked(listModels)).toHaveBeenCalledTimes(1))

    // 让这次后发请求带着同一份目录晚到：预填值仍然合法 → 面板一个字段都不写
    await act(async () => {
      release(CATALOG)
      await Promise.resolve()
    })
    await settle()

    expect(nodes().map((one) => ({ id: one.id, data: { ...one.data } }))).toEqual(snapshotBefore)
    // 仍然只有"添加配音"这一条历史：一次撤销就退回两个节点，且没有更多可撤销
    act(() => { useCanvasStore.getState().undo() })
    expect(nodes()).toHaveLength(2)
    await waitFor(() => expect(panelCount()).toBe(2))
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })
})
