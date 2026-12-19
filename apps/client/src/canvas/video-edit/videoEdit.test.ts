/**
 * R83 视频编辑能力（依赖模型能力 · 第二批）的逻辑层测试。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, listModels, mediaEditVideo, validateAssets, type ModelDto } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { canEditVideo, saveVideoEdit } from './videoEdit'

vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  mediaEditVideo: vi.fn(),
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

const VIDEO_MODEL: ModelDto = {
  id: 'vid-cheap', provider: 'mock', display_name: '视频', kind: 'video',
  credit_rate: 1, supports_reference: true,
}

const sourceVideo: CanvasNode = {
  id: 'vid-node',
  type: 'video',
  position: { x: 0, y: 0 },
  data: { kind: 'video', title: '分镜视频', status: 'succeeded', assetId: 'asset-video', modelId: 'vid-cheap' },
}

function seedCanvas() {
  useCanvasStore.setState({
    nodes: [sourceVideo],
    edges: [], groups: [], canvasId: 'canvas-1', version: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false, saveStatus: 'saved', saveError: '', saveAttempts: 0,
    conflict: null, conflictBackup: null, conflictResolution: null,
    draftStatus: 'idle', draftError: '', draftOffer: null,
    canUndo: false, canRedo: false, clipboard: null,
    models: [], modelsLoaded: false, connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project-1' })
}

const nodes = () => useCanvasStore.getState().nodes

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seedCanvas()
  vi.mocked(listModels).mockReset().mockResolvedValue([VIDEO_MODEL])
  vi.mocked(validateAssets)
    .mockReset()
    .mockImplementation(async (ids: string[]) => ids.map((id) => ({ id, kind: 'video' })))
  vi.mocked(mediaEditVideo).mockReset()
})

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('入口闸门 canEditVideo', () => {
  const base = { kind: 'video', status: 'succeeded', assetId: 'v', taskId: null }

  it('video + 有产物 + succeeded：放行', () => {
    expect(canEditVideo(base)).toEqual({ ok: true })
  })

  it('非 video / 无产物 / 有任务 / 失败：拒绝', () => {
    expect(canEditVideo({ ...base, kind: 'image' }).ok).toBe(false)
    expect(canEditVideo({ ...base, assetId: null }).ok).toBe(false)
    expect(canEditVideo({ ...base, taskId: 't' }).ok).toBe(false)
    expect(canEditVideo({ ...base, status: 'failed' }).ok).toBe(false)
  })
})

describe('保存为新视频节点 saveVideoEdit', () => {
  it('成功：调服务端、插入新视频节点、原节点不动', async () => {
    vi.mocked(mediaEditVideo).mockResolvedValue({
      asset_id: 'asset-edited', mime: 'video/mp4', bytes: 10, filename: 'e.mp4',
    })
    const before = nodes()[0].data

    const result = await saveVideoEdit('vid-node', 'subtitle_erase')

    expect(result.ok).toBe(true)
    expect(mediaEditVideo).toHaveBeenCalledWith('asset-video', 'subtitle_erase', {})
    expect(nodes()).toHaveLength(2)
    expect(nodes()[1].data.kind).toBe('video')
    expect(nodes()[1].data.assetId).toBe('asset-edited')
    expect(nodes()[1].data.title).toBe('分镜视频 · 去字幕')
    expect(nodes()[0].data).toEqual(before)
  })

  it('上游失败：返回失败提示，不新增节点', async () => {
    vi.mocked(mediaEditVideo).mockRejectedValue(new ApiError('provider_unavailable', '没有配置供应商', 400))

    const result = await saveVideoEdit('vid-node', 'video_enhance')
    expect(result.ok).toBe(false)
    expect(result.message).toContain('没有配置供应商')
    expect(nodes()).toHaveLength(1)
  })
})
