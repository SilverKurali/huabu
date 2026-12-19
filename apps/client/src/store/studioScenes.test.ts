import { beforeEach, describe, expect, it, vi } from 'vitest'

import { saveCanvas } from '@/api/client'

import { useCanvasStore, type CanvasNode } from './canvas'
import { readDraft, writeDraft } from './draft'
import {
  mergeViewportStudios,
  readViewportStudios,
  SUPPORTED_STUDIO_LEVEL,
  type StudioSceneState,
} from './studioScenes'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  saveCanvas: vi.fn(),
}))

const ME = { server: 'http://test:8000', userId: 'user-a' }
vi.mock('./identity', async (original) => ({
  ...await original<typeof import('./identity')>(),
  currentIdentity: vi.fn(() => ME),
}))

const node = (id: string): CanvasNode => ({
  id,
  type: 'text',
  position: { x: 0, y: 0 },
  data: { kind: 'text', title: id, status: 'idle' },
})

const SCENE = { version: 2, sceneId: 'scene-1', shots: [{ id: 'S01-01' }] }

function sceneState(minClient = 2): StudioSceneState {
  return { director3d: { minClient, scene: SCENE } }
}

function loaded(viewport: Record<string, unknown>, nodes: CanvasNode[] = [node('a')]) {
  useCanvasStore.getState().loadFromServer({
    canvas_id: 'canvas',
    name: '画布',
    version: 1,
    viewport,
    nodes: nodes.map((item) => ({
      id: item.id,
      kind: 'text',
      title: item.data.title,
      x: item.position.x,
      y: item.position.y,
      status: 'idle',
      params: {},
    })),
    edges: [],
    groups: [],
  })
}

beforeEach(() => {
  useCanvasStore.setState({
    nodes: [node('a')],
    edges: [],
    groups: [],
    canvasId: 'canvas',
    dirty: false,
    studioScenes: {},
    studioBlocked: '',
  })
  window.localStorage.clear()
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({
    canvas_id: 'canvas',
    name: '画布',
    viewport: {},
    nodes: [],
    edges: [],
    version: 2,
  })
})

describe('画布级场景：加载', () => {
  it('把 viewport.studios 拆进 studioScenes，其余未知键原样保留', () => {
    loaded({ x: 12, y: -3, zoom: 0.5, studios: sceneState(), minimap: { open: true } })

    const state = useCanvasStore.getState()
    expect(state.studioScenes.director3d?.scene).toEqual(SCENE)
    expect(state.studioBlocked).toBe('')
    // 未知键不许被重建丢掉：它们是画布级附加信息的落脚点
    expect((state.viewport as Record<string, unknown>).minimap).toEqual({ open: true })
    expect(state.viewport).toMatchObject({ x: 12, y: -3, zoom: 0.5 })
  })

  it('没有场景的老画布照常打开，studioScenes 为空且不阻塞保存', () => {
    loaded({ x: 0, y: 0, zoom: 1 })
    expect(useCanvasStore.getState().studioScenes).toEqual({})
    expect(useCanvasStore.getState().studioBlocked).toBe('')
  })

  it('伪造更高等级的画布：拒绝保存、文案可读、且不把场景当噪声丢掉', () => {
    loaded({ x: 0, y: 0, zoom: 1, studios: sceneState(SUPPORTED_STUDIO_LEVEL + 1) })

    const state = useCanvasStore.getState()
    expect(state.studioBlocked).toContain('请升级客户端')
    expect(state.studioBlocked).toContain(`本机支持 ${SUPPORTED_STUDIO_LEVEL}`)
    // 只读展示：场景内容仍然读得出来，用户至少知道自己丢了什么
    expect(state.studioScenes).toEqual({})
    expect(state.connectionNotice).toContain('请升级客户端')
  })
})

describe('画布级场景：保存（核心不变量）', () => {
  it('加载含场景的画布 → 只移动一个节点 → 保存，场景仍在请求里', async () => {
    loaded({ x: 0, y: 0, zoom: 1, studios: sceneState() })
    // 只动节点位置，场景一个字节都没碰
    useCanvasStore.getState().onNodesChange([
      { type: 'position', id: 'a', position: { x: 240, y: 90 }, dragging: false },
    ])

    await useCanvasStore.getState().save()

    const sent = vi.mocked(saveCanvas).mock.calls[0]![1] as { viewport: Record<string, unknown> }
    expect(sent.viewport.studios).toEqual(sceneState())
    expect(sent.viewport).toMatchObject({ x: 0, y: 0, zoom: 1 })
  })

  it('画布本来没有场景时，请求里不带 studios 键（服务端缺省即保留）', async () => {
    loaded({ x: 0, y: 0, zoom: 1 })
    await useCanvasStore.getState().save()

    const sent = vi.mocked(saveCanvas).mock.calls[0]![1] as { viewport: Record<string, unknown> }
    expect('studios' in sent.viewport).toBe(false)
  })

  it('用户明确清空场景时写 studios: null（唯一能真删的方式）', async () => {
    loaded({ x: 0, y: 0, zoom: 1, studios: sceneState() })
    useCanvasStore.getState().setStudioScene('director3d', null)
    await useCanvasStore.getState().save()

    const sent = vi.mocked(saveCanvas).mock.calls[0]![1] as { viewport: Record<string, unknown> }
    expect(sent.viewport.studios).toEqual({ director3d: null })
  })

  it('写入场景会置脏，下一次保存把它带走', async () => {
    loaded({ x: 0, y: 0, zoom: 1 })
    expect(useCanvasStore.getState().dirty).toBe(false)

    useCanvasStore.getState().setStudioScene('director3d', { minClient: 3, scene: SCENE })
    expect(useCanvasStore.getState().dirty).toBe(true)

    await useCanvasStore.getState().save()
    const sent = vi.mocked(saveCanvas).mock.calls[0]![1] as { viewport: Record<string, unknown> }
    expect(sent.viewport.studios).toEqual({ director3d: { minClient: 3, scene: SCENE } })
  })

  it('场景格式高于本机时根本不发请求，并把原因显示在保存状态里', async () => {
    loaded({ x: 0, y: 0, zoom: 1, studios: sceneState(SUPPORTED_STUDIO_LEVEL + 1) })
    useCanvasStore.getState().onNodesChange([
      { type: 'position', id: 'a', position: { x: 10, y: 10 }, dragging: false },
    ])

    await expect(useCanvasStore.getState().save()).resolves.toMatchObject({ ok: false })
    expect(vi.mocked(saveCanvas)).not.toHaveBeenCalled()
    const state = useCanvasStore.getState()
    expect(state.saveError).toContain('请升级客户端')
    // 不排重试：重试一万次也读不懂这份场景
    expect(state.saveAttempts).toBe(0)
    expect(state.dirty).toBe(true)
  })
})

describe('画布级场景：草稿与流程文件', () => {
  it('草稿带上 studios，读回来还在；viewport 未知键也不丢', () => {
    const written = writeDraft({
      schema: 'huabu.draft/1',
      canvasId: 'canvas',
      server: ME.server,
      userId: ME.userId,
      baseVersion: 1,
      savedAt: Date.now(),
      viewport: { x: 5, y: 6, zoom: 0.9, minimap: { open: false } },
      studios: sceneState(),
      nodes: [],
      edges: [],
      groups: [],
    })
    expect(written.ok).toBe(true)

    const restored = readDraft(ME, 'canvas')
    expect(restored?.studios).toEqual(sceneState())
    expect((restored?.viewport as Record<string, unknown>).minimap).toEqual({ open: false })
  })
})

describe('studioScenes 的纯函数', () => {
  it('merge 只在这三种语义之间切换', () => {
    expect(mergeViewportStudios({ x: 1, y: 2, zoom: 1 }, {})).toEqual({ x: 1, y: 2, zoom: 1 })
    expect(mergeViewportStudios({ x: 1 }, { director3d: null })).toEqual({ x: 1, studios: { director3d: null } })
    expect(mergeViewportStudios({ x: 1 }, sceneState())).toEqual({ x: 1, studios: sceneState() })
  })

  it('读不出结构时不丢字段、只标记 blocked', () => {
    const read = readViewportStudios({ x: 1, studios: 'not-an-object' })
    expect(read.viewport).toEqual({ x: 1 })
    expect(read.blocked).toContain('不是对象')
  })

  it('版本等级的字面量只有一处：本机支持 3', () => {
    // 钉死版本：任何一次不兼容的场景改动都必须把这个数字 +1，
    // 其余断言一律用常量，免得"拿被测常量当期望值"永不红。
    expect(SUPPORTED_STUDIO_LEVEL).toBe(3)
  })
})
