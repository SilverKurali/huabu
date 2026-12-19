import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  generate,
  getTask,
  listModels,
  refreshBalances,
  refreshCredits,
  saveCanvas,
  type ModelDto,
  type OwnedAssetMeta,
} from '@/api/client'
import { PromptPanel } from '@/canvas/nodes/PromptPanel'
import { TranscribePanel } from '@/canvas/nodes/TranscribePanel'
import { useRunner } from '@/canvas/runnerStore'
import { useProjectStore } from '@/project/store'
import {
  canvasBinding,
  useCanvasStore,
  type CanvasNode,
  type LibraryInsertItem,
} from '@/store/canvas'

/**
 * R7 素材中心的真实回归：把命中过线上问题的路径整条走一遍。
 *
 * 曾经的两个 bug：
 * 1. 批量加入 3 个素材后，按一次撤销**节点还在**（只是自动补的默认值退掉了）——
 *    节点卡上的 PromptPanel 一挂载（收起态也挂）就跑两条"补默认值"的 effect，
 *    把默认模型/音色写回节点，每次 `updateNodeData` 都是一条历史。
 * 2. 发布新模型目录会顺带改写**已有节点**的模型/音色（后台只剩新模型时），
 *    同样多出历史，R7 就动了旧内容。
 *
 * 这里故意**挂载真实 PromptPanel**，而且用订阅 store 的 Host 动态渲染：
 * 撤销/重做真的会卸载/重挂面板，单测只碰裸 store 时看不到这些。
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

/** 模型目录：图片两条（价格不同）验证"默认取便宜的"，音频带两个音色 */
const CATALOG: ModelDto[] = [
  { id: 'img-expensive', provider: 'mock', display_name: '图片贵', kind: 'image', credit_rate: 9, supports_reference: true },
  { id: 'img-cheap', provider: 'mock', display_name: '图片便宜', kind: 'image', credit_rate: 1, supports_reference: true },
  { id: 'vid-1', provider: 'mock', display_name: '视频', kind: 'video', credit_rate: 2, supports_reference: false },
  {
    id: 'aud-1', provider: 'mock', display_name: '音频', kind: 'audio', credit_rate: 1, supports_reference: false,
    voices: [{ id: 'voice-soft', label: '轻' }, { id: 'voice-deep', label: '沉' }],
  },
]

const items: LibraryInsertItem[] = [
  { assetId: 'asset-image', kind: 'image', label: '封面.png' },
  { assetId: 'asset-audio', kind: 'audio', label: '旁白.mp3' },
  { assetId: 'asset-video', kind: 'video', label: '片段.mp4' },
]
const proofs: OwnedAssetMeta[] = items.map((one) => ({ id: one.assetId, kind: one.kind }))

const oldText: CanvasNode = {
  id: 'old-text',
  type: 'text',
  position: { x: 0, y: 0 },
  // 线上画布上已有的文字节点：标题/提示词/模型都是用户的东西，R7 一个字段都不许动
  data: { kind: 'text', title: '旧文案', status: 'succeeded', prompt: '原来就有的提示词', modelId: 'text-1' },
}

const nodes = () => useCanvasStore.getState().nodes

function seedCanvas(initial: CanvasNode[] = []) {
  useCanvasStore.setState({
    nodes: initial,
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
    version: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false,
    saveStatus: 'saved',
    saveError: '',
    saveAttempts: 0,
    conflict: null,
    conflictBackup: null,
    conflictResolution: null,
    draftStatus: 'idle',
    draftError: '',
    draftOffer: null,
    canUndo: false,
    canRedo: false,
    clipboard: null,
    models: [],
    modelsLoaded: false,
    connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project-1' })
}

/**
 * 订阅 store 的宿主：撤销/重做改变了节点集合，面板会真的卸载与重挂，
 * 而不是只在第一次 render 时 map 一遍。
 */
function PanelHost() {
  const liveNodes = useCanvasStore((state) => state.nodes)
  return (
    <>
      {liveNodes.map((node) => (
        <PromptPanel key={node.id} nodeId={node.id} data={node.data} collapsed />
      ))}
    </>
  )
}

/** 当前真实挂载的面板数量（PromptPanel 的表单始终渲染，收起只是 hidden） */
const panelCount = () => screen.queryAllByTestId('node-panel-form').length

/** 让挂载后的 effect 与 Promise 全部跑完 */
async function settle() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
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

describe('素材批量加入 + 真实面板：整批一条历史', () => {
  it('3 个素材加入后挂真实 PromptPanel：撤销真的卸载面板，重做真的重挂且不再写历史', async () => {
    const bind = canvasBinding()
    expect(bind).not.toBeNull()
    const result = useCanvasStore.getState().insertLibraryAssets(items, bind!, proofs, CATALOG)
    expect(result).toMatchObject({ ok: true, added: 3 })
    expect(nodes()).toHaveLength(3)

    const [image, audio, video] = nodes()
    // 默认值必须在这一个事务里就位：便宜的图片模型、音频首个音色、视频唯一模型
    expect(image.data.modelId).toBe('img-cheap')
    expect(image.data.voice).toBeUndefined()
    expect(audio.data.modelId).toBe('aud-1')
    expect(audio.data.voice).toBe('voice-soft')
    expect(video.data.modelId).toBe('vid-1')
    expect(video.data.voice).toBeUndefined()

    const snapshotBefore = nodes().map((node) => ({ id: node.id, data: { ...node.data } }))

    render(<PanelHost />)
    await waitFor(() => expect(panelCount()).toBe(3))
    // R90：insertLibraryAssets 刚发布目录（时间戳新鲜），面板挂载不再重复拉
    await waitFor(() => expect(useCanvasStore.getState().models.length).toBeGreaterThan(0))
    await settle()

    // 面板没有改写任何节点数据（预填值就是它认可的值）
    expect(nodes().map((node) => ({ id: node.id, data: { ...node.data } }))).toEqual(snapshotBefore)

    // 一次撤销 = 整批消失，面板也真的跟着卸载了
    act(() => { useCanvasStore.getState().undo() })
    expect(nodes()).toHaveLength(0)
    await waitFor(() => expect(panelCount()).toBe(0))
    expect(useCanvasStore.getState().canUndo).toBe(false)

    // 一次重做恢复 3 个：面板重新挂载（DOM 里又出现 3 份表单），且预填值还在
    act(() => { useCanvasStore.getState().redo() })
    expect(nodes()).toHaveLength(3)
    await waitFor(() => expect(panelCount()).toBe(3))
    await settle()
    expect(nodes().map((node) => node.data.modelId)).toEqual(['img-cheap', 'aud-1', 'vid-1'])
    expect(nodes()[1].data.voice).toBe('voice-soft')
    expect(useCanvasStore.getState().canRedo).toBe(false)

    // 重挂之后仍然没有新增历史：再按一次撤销还是整批消失
    act(() => { useCanvasStore.getState().undo() })
    expect(nodes()).toHaveLength(0)
    await waitFor(() => expect(panelCount()).toBe(0))
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('音频面板：预填音色合法，一次都不写（voice 专项）', async () => {
    const bind = canvasBinding()
    useCanvasStore.getState().insertLibraryAssets(items, bind!, proofs, CATALOG)
    const audioId = nodes()[1].id
    const before = { ...nodes()[1].data }

    render(<PanelHost />)
    await waitFor(() => expect(panelCount()).toBe(3))
    await settle()

    expect(nodes().find((node) => node.id === audioId)?.data).toEqual(before)
    expect(nodes().find((node) => node.id === audioId)?.data.voice).toBe('voice-soft')

    act(() => { useCanvasStore.getState().undo() })
    expect(nodes()).toHaveLength(0)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })
})

describe('已有节点 + 三媒体追加：旧节点逐字段不变', () => {
  it('画布上已有一个文字节点时，加入 3 个素材：旧节点不动，撤销只回退这一批', async () => {
    seedCanvas([oldText])
    const oldBefore = { ...nodes()[0].data }

    const bind = canvasBinding()
    const result = useCanvasStore.getState().insertLibraryAssets(items, bind!, proofs, CATALOG)
    expect(result).toMatchObject({ ok: true, added: 3 })
    expect(nodes()).toHaveLength(4)

    render(<PanelHost />)
    await waitFor(() => expect(panelCount()).toBe(4))
    // R90：insertLibraryAssets 已把目录发布进 store（且时间戳新鲜），
    // 面板挂载不再重复拉 /api/models——等目录就位即可，不等 listModels 被调
    await waitFor(() => expect(useCanvasStore.getState().models.length).toBeGreaterThan(0))
    await settle()

    // 旧文字节点逐字段不变（标题/提示词/模型/状态/素材 id 全都要一致）
    expect(nodes().find((node) => node.id === oldText.id)?.data).toEqual(oldBefore)

    // 一次撤销：只剩原来的文字节点，面板也只剩 1 份
    act(() => { useCanvasStore.getState().undo() })
    expect(nodes().map((node) => node.id)).toEqual([oldText.id])
    await waitFor(() => expect(panelCount()).toBe(1))
    expect(nodes()[0].data).toEqual(oldBefore)
    expect(useCanvasStore.getState().canUndo).toBe(false)

    // 一次重做：4 个节点、4 份面板重新挂载，旧节点仍然逐字段不变，也没有新历史
    act(() => { useCanvasStore.getState().redo() })
    expect(nodes()).toHaveLength(4)
    await waitFor(() => expect(panelCount()).toBe(4))
    await settle()
    expect(nodes().find((node) => node.id === oldText.id)?.data).toEqual(oldBefore)
    act(() => { useCanvasStore.getState().undo() })
    expect(nodes().map((node) => node.id)).toEqual([oldText.id])
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('目录里没有旧节点用的模型时拒绝加入，旧节点与面板都不受影响', async () => {
    seedCanvas([{ ...oldText, data: { ...oldText.data, kind: 'image', modelId: 'img-legacy' } } as CanvasNode])
    const stale = { ...nodes()[0].data }
    // 现在的目录里还有旧节点用的模型（旧节点在它下面合法），
    // 面板自己也会拉一次目录，所以这里让它拉到的也是这份旧目录
    const staleCatalog: ModelDto[] = [
      { id: 'img-legacy', provider: 'mock', display_name: '旧图片', kind: 'image', credit_rate: 1, supports_reference: true },
    ]
    useCanvasStore.setState({ models: staleCatalog, modelsLoaded: true })
    vi.mocked(listModels).mockResolvedValue(staleCatalog)

    render(<PanelHost />)
    await waitFor(() => expect(panelCount()).toBe(1))
    await settle()
    // 旧目录下它是合法的：面板不会写历史
    expect(useCanvasStore.getState().canUndo).toBe(false)

    const bind = canvasBinding()
    const result = useCanvasStore.getState().insertLibraryAssets(items, bind!, proofs, CATALOG)
    expect(result).toMatchObject({ ok: false, added: 0 })
    expect(result.message).toContain('刷新')
    expect(nodes()).toHaveLength(1)
    expect(nodes()[0].data).toEqual(stale)
    expect(useCanvasStore.getState().canUndo).toBe(false)

    // 「刷新画布」之后：旧节点自己落到新默认模型（面板的既有行为，与 R7 无关），
    // 再加入素材就不会被拒，而且这一次的撤销只回退这一批
    await act(async () => {
      useCanvasStore.setState({ models: CATALOG, modelsLoaded: true })
      await Promise.resolve()
    })
    await settle()
    expect(nodes()[0].data.modelId).toBe('img-cheap')
    const refreshed = { ...nodes()[0].data }

    const again = useCanvasStore.getState().insertLibraryAssets(items, canvasBinding()!, proofs, CATALOG)
    expect(again).toMatchObject({ ok: true, added: 3 })
    expect(nodes()).toHaveLength(4)
    act(() => { useCanvasStore.getState().undo() })
    expect(nodes().map((node) => node.id)).toEqual([oldText.id])
    expect(nodes()[0].data).toEqual(refreshed)
  })
})

describe('素材批量加入：目录以本次新鲜结果为准（含空目录）', () => {
  it('fresh=[] 但 store 里还留着旧目录：目录被权威替换为空，节点不预填、面板不写历史', async () => {
    useCanvasStore.setState({ models: CATALOG, modelsLoaded: true })
    vi.mocked(listModels).mockResolvedValue([])

    const bind = canvasBinding()
    const result = useCanvasStore.getState().insertLibraryAssets(items, bind!, proofs, [])
    expect(result).toMatchObject({ ok: true, added: 3 })

    // 空目录必须原样覆盖旧目录，否则面板会拿旧目录把 model/voice 写回来
    expect(useCanvasStore.getState().models).toEqual([])
    expect(useCanvasStore.getState().modelsLoaded).toBe(true)
    expect(nodes().map((node) => node.data.modelId)).toEqual([undefined, undefined, undefined])
    expect(nodes().map((node) => node.data.voice)).toEqual([undefined, undefined, undefined])

    const before = nodes().map((node) => ({ id: node.id, data: { ...node.data } }))
    render(<PanelHost />)
    await waitFor(() => expect(panelCount()).toBe(3))
    await settle()

    expect(nodes().map((node) => ({ id: node.id, data: { ...node.data } }))).toEqual(before)
    act(() => { useCanvasStore.getState().undo() })
    expect(nodes()).toHaveLength(0)
    await waitFor(() => expect(panelCount()).toBe(0))
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('store 目录还没加载（空且未 loaded）时，预填只依据本次新鲜目录，不从旧状态猜', async () => {
    useCanvasStore.setState({ models: [], modelsLoaded: false })
    const bind = canvasBinding()
    useCanvasStore.getState().insertLibraryAssets(items, bind!, proofs, CATALOG)

    expect(nodes().map((node) => node.data.modelId)).toEqual(['img-cheap', 'aud-1', 'vid-1'])
    expect(nodes()[1].data.voice).toBe('voice-soft')
    expect(useCanvasStore.getState().models).toEqual(CATALOG)

    render(<PanelHost />)
    await waitFor(() => expect(panelCount()).toBe(3))
    await settle()
    act(() => { useCanvasStore.getState().undo() })
    expect(nodes()).toHaveLength(0)
  })

  it('store 里留着另一份旧目录时，预填只按新鲜目录算（不混用两份）', async () => {
    useCanvasStore.setState({
      models: [{ id: 'img-legacy', provider: 'mock', display_name: '旧', kind: 'image', credit_rate: 0.5, supports_reference: true }],
      modelsLoaded: true,
    })
    const bind = canvasBinding()
    useCanvasStore.getState().insertLibraryAssets(items, bind!, proofs, CATALOG)

    expect(nodes()[0].data.modelId).toBe('img-cheap')
    expect(useCanvasStore.getState().models).toEqual(CATALOG)
  })
})

describe('转文字节点：面板会补默认模型时零写拒绝', () => {
  const transcribe: CanvasNode = {
    id: 'tr-1',
    type: 'transcribe',
    position: { x: 0, y: 0 },
    // 线上真的会出现的状态：节点还没选过模型（模型目录一直没到）
    data: { kind: 'transcribe', title: '转文字', status: 'idle' },
  }
  const withTranscribe: ModelDto[] = [
    { id: 'tr-1', provider: 'mock', display_name: '转写', kind: 'transcribe', credit_rate: 1, supports_reference: false },
    ...CATALOG,
  ]

  it('原模型为空 + 新目录有 transcribe 模型：拒绝加入，面板与节点都不动', async () => {
    seedCanvas([transcribe])
    const before = { ...nodes()[0].data }
    render(<TranscribePanel nodeId={transcribe.id} />)
    await settle()
    // 目录还是空的：面板那条"模型加载后补默认值"的 effect 什么都不做
    expect(useCanvasStore.getState().canUndo).toBe(false)

    const result = useCanvasStore.getState()
      .insertLibraryAssets(items, canvasBinding()!, proofs, withTranscribe)
    expect(result).toMatchObject({ ok: false, added: 0 })
    expect(result.message).toContain('刷新')
    expect(nodes()).toHaveLength(1)
    expect(nodes()[0].data).toEqual(before)
    expect(useCanvasStore.getState().canUndo).toBe(false)

    // 「刷新画布」后目录到位：面板按自己的既有规则补上默认模型（与 R7 无关的一条历史），
    // 这时再加入素材就不会被拒，且撤销只回退这一批
    await act(async () => {
      useCanvasStore.setState({ models: withTranscribe, modelsLoaded: true })
      await Promise.resolve()
    })
    await settle()
    expect(nodes()[0].data.modelId).toBe('tr-1')
    const refreshed = { ...nodes()[0].data }

    const again = useCanvasStore.getState()
      .insertLibraryAssets(items, canvasBinding()!, proofs, withTranscribe)
    expect(again).toMatchObject({ ok: true, added: 3 })
    expect(nodes()).toHaveLength(4)
    act(() => { useCanvasStore.getState().undo() })
    expect(nodes().map((node) => node.id)).toEqual([transcribe.id])
    expect(nodes()[0].data).toEqual(refreshed)
  })

  it('已有非空 transcribe 模型时不被误拒，旧节点原样保留', async () => {
    seedCanvas([{ ...transcribe, data: { ...transcribe.data, modelId: 'tr-legacy' } }])
    const before = { ...nodes()[0].data }
    const result = useCanvasStore.getState()
      .insertLibraryAssets(items, canvasBinding()!, proofs, withTranscribe)
    expect(result).toMatchObject({ ok: true, added: 3 })
    expect(nodes().find((node) => node.id === transcribe.id)?.data).toEqual(before)
  })
})
