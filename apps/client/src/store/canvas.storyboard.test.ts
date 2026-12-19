import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getCanvas, listModels, saveCanvas, validateAssets } from '@/api/client'
import type { ModelDto, OwnedAssetMeta } from '@/api/client'
import type { StoryboardForm, StoryboardShot } from '@/canvas/storyboard/planner'

import { canvasBinding, useCanvasStore } from './canvas'
import { currentIdentity } from './identity'

/**
 * R34 多角色拆镜：`insertStoryboard` 的证明校验从"单张"改成"合并后的每一张"。
 *
 * 这里只覆盖多参考图这条新链路；R9/R4 的单张行为由 `canvas.test.ts` 继续守着，
 * 那份用例一个字都不改。
 */

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  saveCanvas: vi.fn(),
  getCanvas: vi.fn(),
  listModels: vi.fn(),
  validateAssets: vi.fn(async () => []),
}))

/** 身份只影响绑定与草稿键；固定成一台服务器上的一个账号 */
const ME = { server: 'http://test:8000', userId: 'user-a' }
vi.mock('./identity', async (original) => ({
  ...await original<typeof import('./identity')>(),
  currentIdentity: vi.fn(() => ME),
}))

const REF_1 = '3f7c5a10-2b4d-4f8e-9a1c-5d6e7f8a9b0c'
const REF_2 = '8b1e2d3c-4a5f-4b6c-8d7e-9f0a1b2c3d4e'
const REF_3 = 'c0ffee00-1111-4222-8333-444455556666'
const REF_4 = 'deadbeef-2222-4333-8444-555566667777'

const imageModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  id: 'img-1', provider: 'mock', display_name: '图片模型', kind: 'image',
  credit_rate: 120, supports_reference: true, ...patch,
})

const videoModel = (id = 'vid-1'): ModelDto => ({
  id, provider: 'mock', display_name: id, kind: 'video',
  credit_rate: 30, supports_reference: true,
})

const shot = (patch: Partial<StoryboardShot> = {}): StoryboardShot => ({
  id: `shot-${Math.random().toString(36).slice(2, 9)}`,
  title: '', prompt: '她推门进来', motion: '', ...patch,
})

const form = (patch: Partial<StoryboardForm> = {}): StoryboardForm => ({
  script: '', context: '', mode: 'image', imageModelId: 'img-1', videoModelId: '',
  shots: [shot(), shot()], ...patch,
})

/** 只有这些 id 属于当前账号且仍是图片：其余一律视为"不属于你或已丢失" */
const proofs = (...ids: string[]): OwnedAssetMeta[] =>
  ids.map((id) => ({ id, kind: 'image' }))

beforeEach(() => {
  vi.mocked(currentIdentity).mockReturnValue(ME)
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({
    canvas_id: 'canvas', name: '画布', version: 2, viewport: {}, nodes: [], edges: [], groups: [],
  })
  vi.mocked(getCanvas).mockReset()
  vi.mocked(listModels).mockReset().mockResolvedValue([])
  vi.mocked(validateAssets).mockReset().mockResolvedValue({ assets: [] } as never)
  useCanvasStore.setState({
    nodes: [], edges: [], groups: [], canvasId: 'canvas', dirty: false,
    models: [], modelsLoaded: false, canUndo: false, canRedo: false,
  })
  useCanvasStore.getState().beginSession()
})

const insert = (patch: Partial<StoryboardForm> = {}, assets?: OwnedAssetMeta[]) => {
  const binding = canvasBinding()
  if (!binding) throw new Error('测试缺少画布绑定')
  return useCanvasStore.getState().insertStoryboard(
    form(patch), { x: 0, y: 0 }, [imageModel(), videoModel()], binding, assets,
  )
}

describe('多张参考图：每一张都要有本次归属证明', () => {
  it('3 张都有证明：两镜头插入 2 节点，每个图片节点带完整 3 张', () => {
    const result = insert({ referenceAssetIds: [REF_1, REF_2, REF_3] }, proofs(REF_1, REF_2, REF_3))
    expect(result).toEqual({ ok: true, added: 2 })

    const nodes = useCanvasStore.getState().nodes
    expect(nodes).toHaveLength(2)
    for (const node of nodes) {
      expect(node.data.kind).toBe('image')
      expect(node.data.refAssetIds).toEqual([REF_1, REF_2, REF_3])
    }
    expect(useCanvasStore.getState().connectionNotice).toContain('未生成、未扣费')
  })

  it('缺第 3 张的证明：整批 0 插入，message 指明是第几张、哪一张', () => {
    const result = insert({ referenceAssetIds: [REF_1, REF_2, REF_3] }, proofs(REF_1, REF_2))
    expect(result.ok).toBe(false)
    expect(result.added).toBe(0)
    // 指出缺的是第 3 张，并把 id 一起报出来（用户才知道是哪张图没通过）
    expect(result.message).toContain('第 3 张')
    expect(result.message).toContain('参考图')
    expect(result.message).toContain(REF_3)

    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(0)
    expect(state.edges).toHaveLength(0)
    expect(state.groups).toHaveLength(0)
    expect(state.canUndo).toBe(false)
    expect(state.models).toEqual([])
  })

  it('证明存在但 kind 不是 image：同样拒绝，且不写任何状态', () => {
    const result = insert({ referenceAssetIds: [REF_1, REF_2] }, [
      { id: REF_1, kind: 'image' },
      { id: REF_2, kind: 'audio' },
    ])
    expect(result.ok).toBe(false)
    expect(result.message).toContain('参考图')
    expect(result.message).toContain('第 2 张')

    const state = useCanvasStore.getState()
    expect(state.nodes).toHaveLength(0)
    expect(state.canUndo).toBe(false)
    expect(state.models).toEqual([])
  })

  it('单张字段 + 多张字段合并去重后一起校验：重复的那张只算一次，且单张在前', () => {
    const result = insert(
      { referenceAssetId: REF_2, referenceAssetIds: [REF_2, REF_1] },
      proofs(REF_1, REF_2),
    )
    expect(result.ok).toBe(true)
    for (const node of useCanvasStore.getState().nodes) {
      expect(node.data.refAssetIds).toEqual([REF_2, REF_1])
    }
  })

  it('合并后超过 3 张：不落图也无需证明，直接整批拒绝', () => {
    const result = insert({ referenceAssetIds: [REF_1, REF_2, REF_3, REF_4] }, proofs(
      REF_1, REF_2, REF_3, REF_4,
    ))
    expect(result.ok).toBe(false)
    expect(result.message).toContain('3')
    expect(result.message).toContain('4')
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })

  it('数组里混入非 UUID：整批拒绝，不会只带合法的那几张', () => {
    const result = insert({ referenceAssetIds: [REF_1, 'asset-1'] }, proofs(REF_1))
    expect(result.ok).toBe(false)
    expect(result.message).toContain('参考图参数无效')
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })

  it('零参考图的老调用：节点不带 refAssetIds，行为与 R9 之前一致', () => {
    const result = insert({ mode: 'image-video', videoModelId: 'vid-1', shots: [shot()] })
    expect(result.ok).toBe(true)
    const nodes = useCanvasStore.getState().nodes
    expect(nodes.map((node) => node.data.kind)).toEqual(['image', 'video'])
    for (const node of nodes) expect(node.data.refAssetIds).toBeUndefined()
    expect(useCanvasStore.getState().edges).toHaveLength(1)
  })
})
