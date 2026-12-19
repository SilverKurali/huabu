/**
 * R83 人声分离（依赖模型能力 · 第二批）的逻辑层测试。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { listModels, mediaSeparateAudio, validateAssets, type ModelDto } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { canSeparateAudio, saveAudioSeparate } from './audioSeparate'

vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  mediaSeparateAudio: vi.fn(),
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

const AUDIO_MODEL: ModelDto = {
  id: 'aud-cheap', provider: 'mock', display_name: '音频', kind: 'audio',
  credit_rate: 1, supports_reference: false,
}

const sourceAudio: CanvasNode = {
  id: 'aud-node',
  type: 'audio',
  position: { x: 0, y: 0 },
  data: { kind: 'audio', title: '对白音频', status: 'succeeded', assetId: 'asset-audio', modelId: 'aud-cheap' },
}

function seedCanvas() {
  useCanvasStore.setState({
    nodes: [sourceAudio],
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
  vi.mocked(listModels).mockReset().mockResolvedValue([AUDIO_MODEL])
  vi.mocked(validateAssets)
    .mockReset()
    .mockImplementation(async (ids: string[]) => ids.map((id) => ({ id, kind: 'audio' })))
  vi.mocked(mediaSeparateAudio).mockReset()
})

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('入口闸门 canSeparateAudio', () => {
  const base = { kind: 'audio', status: 'succeeded', assetId: 'a', taskId: null }

  it('audio + 有产物 + succeeded：放行', () => {
    expect(canSeparateAudio(base)).toEqual({ ok: true })
  })

  it('非 audio / 无产物 / 有任务 / 失败：拒绝', () => {
    expect(canSeparateAudio({ ...base, kind: 'video' }).ok).toBe(false)
    expect(canSeparateAudio({ ...base, assetId: null }).ok).toBe(false)
    expect(canSeparateAudio({ ...base, taskId: 't' }).ok).toBe(false)
    expect(canSeparateAudio({ ...base, status: 'failed' }).ok).toBe(false)
  })
})

describe('保存为人声/伴奏节点 saveAudioSeparate', () => {
  it('成功：一次插入多轨音频节点、标题带轨名、原节点不动', async () => {
    vi.mocked(mediaSeparateAudio).mockResolvedValue({
      stems: [
        { name: 'vocals', asset_id: 'stem-vocals', mime: 'audio/mpeg', bytes: 1 },
        { name: 'background', asset_id: 'stem-bg', mime: 'audio/mpeg', bytes: 2 },
      ],
    })
    const before = nodes()[0].data

    const result = await saveAudioSeparate('aud-node')

    expect(result.ok).toBe(true)
    expect(mediaSeparateAudio).toHaveBeenCalledWith('asset-audio')
    expect(nodes()).toHaveLength(3)
    expect(nodes().slice(1).map((n) => n.data.title)).toEqual(['对白音频 · 人声', '对白音频 · 伴奏'])
    expect(nodes().slice(1).map((n) => n.data.kind)).toEqual(['audio', 'audio'])
    expect(nodes()[0].data).toEqual(before)
  })

  it('无分离结果：不插入', async () => {
    vi.mocked(mediaSeparateAudio).mockResolvedValue({ stems: [] })

    const result = await saveAudioSeparate('aud-node')
    expect(result.ok).toBe(false)
    expect(nodes()).toHaveLength(1)
  })
})
