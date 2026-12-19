/**
 * R82 图片编辑能力（依赖模型能力 · 第一批）的逻辑层测试。
 *
 * 复用 saveGridSplit.test.ts 的 store 接线：saveImageEdit 走真实
 * readGridSplitContext / isGridSplitContextLive / insertLibraryAssets，
 * 只 mock 网络面（mediaEditImage / listModels / validateAssets）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError,
  listModels,
  mediaEditImage,
  validateAssets,
  type ModelDto,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { canImageEdit, saveImageEdit, type ImageEditSaveResult } from './imageEdit'

vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  mediaEditImage: vi.fn(),
  listModels: vi.fn(),
  validateAssets: vi.fn(),
}))

vi.mock('@/store/identity', async (original) => ({
  ...(await original<typeof import('@/store/identity')>()),
  currentIdentity: () => ({
    server: localStorage.getItem('huabu_server') ?? 'http://test:8000',
    userId: 'user-a',
  }),
}))

const IMAGE_MODEL: ModelDto = {
  id: 'img-cheap', provider: 'mock', display_name: '图片', kind: 'image',
  credit_rate: 1, supports_reference: true,
}

const sourceImage: CanvasNode = {
  id: 'img-node',
  type: 'image',
  position: { x: 0, y: 0 },
  data: { kind: 'image', title: '分镜原图', status: 'succeeded', assetId: 'asset-source', modelId: 'img-cheap' },
}

function seedCanvas() {
  useCanvasStore.setState({
    nodes: [sourceImage],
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

const nodes = () => useCanvasStore.getState().nodes

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seedCanvas()
  vi.mocked(listModels).mockReset().mockResolvedValue([IMAGE_MODEL])
  vi.mocked(validateAssets)
    .mockReset()
    .mockImplementation(async (ids: string[]) => ids.map((id) => ({ id, kind: 'image' })))
  vi.mocked(mediaEditImage).mockReset()
})

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('入口闸门 canImageEdit', () => {
  const base = { kind: 'image', status: 'succeeded', assetId: 'a', taskId: null }

  it('image + 有产物 + succeeded：放行', () => {
    expect(canImageEdit(base)).toEqual({ ok: true })
  })

  it.each(['video', 'audio', 'text'])('非 image 节点（%s）拒绝', (kind) => {
    expect(canImageEdit({ ...base, kind }).ok).toBe(false)
  })

  it('没有产物 / 有任务在跑 / 生成中 / 失败：拒绝', () => {
    expect(canImageEdit({ ...base, assetId: null }).ok).toBe(false)
    expect(canImageEdit({ ...base, taskId: 't' }).ok).toBe(false)
    expect(canImageEdit({ ...base, status: 'running' }).ok).toBe(false)
    expect(canImageEdit({ ...base, status: 'failed' }).ok).toBe(false)
  })
})

describe('保存为新图片节点 saveImageEdit', () => {
  it('成功：调服务端、一次插入新图片节点、原节点不动', async () => {
    vi.mocked(mediaEditImage).mockResolvedValue({
      asset_id: 'asset-edited', mime: 'image/png', bytes: 10, filename: 'e.png',
    })
    const before = nodes()[0].data

    const result = await saveImageEdit('img-node', 'upscale', { scale: 4 })

    expect(result.ok).toBe(true)
    expect(mediaEditImage).toHaveBeenCalledWith('asset-source', 'upscale', { scale: 4 })
    expect(nodes()).toHaveLength(2)
    const added = nodes()[1]
    expect(added.data.kind).toBe('image')
    expect(added.data.assetId).toBe('asset-edited')
    expect(added.data.title).toBe('分镜原图 · 高清放大')
    expect(nodes()[0].data).toEqual(before)
  })

  it('上游失败：返回失败 + 提示，不新增节点', async () => {
    vi.mocked(mediaEditImage).mockRejectedValue(new ApiError('provider_unavailable', '没有配置供应商', 400))

    const result = (await saveImageEdit('img-node', 'matting')) as Extract<
      ImageEditSaveResult,
      { ok: false }
    >
    expect(result.ok).toBe(false)
    expect(result.message).toContain('没有配置供应商')
    expect(nodes()).toHaveLength(1)
  })

  it('新素材被认成非图片：不插入', async () => {
    vi.mocked(mediaEditImage).mockResolvedValue({
      asset_id: 'asset-edited', mime: 'image/png', bytes: 10, filename: 'e.png',
    })
    vi.mocked(validateAssets).mockResolvedValueOnce([{ id: 'asset-edited', kind: 'video' }])

    const result = await saveImageEdit('img-node', 'upscale')
    expect(result.ok).toBe(false)
    expect(nodes()).toHaveLength(1)
  })
})
