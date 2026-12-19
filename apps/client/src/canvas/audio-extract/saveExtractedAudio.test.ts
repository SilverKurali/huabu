/**
 * R16 视频提取音频：保存编排（RED 先行）。
 *
 * 与 R12 截帧同一套保存语义，但落成 **audio 节点**：
 * claim → WAV 自检 → fresh 模型目录 → fresh 源视频归属 → uploadAudio →
 * fresh 新音频归属 → 现 `insertLibraryAssets` 单事务。
 *
 * 覆盖：成功只加一个 audio 节点 / 一次撤销回滚 / 双击不重传 / 明确拒绝可重试 /
 * 未知结果锁死 / 上传后失效零插入 / 不绕开原事务的默认模型保护。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: () => ({
    server: localStorage.getItem('huabu_server') ?? 'http://test:8000',
    userId: 'user-a',
  }),
}))

import {
  ApiError,
  listModels,
  uploadAudio,
  validateAssets,
  type ModelDto,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import {
  audioNodeTitle,
  createAudioDraft,
  readAudioExtractContext,
  wavFileName,
  type AudioExtractionDraft,
} from './audioExtract'
import { saveExtractedAudioNode } from './saveExtractedAudio'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listModels: vi.fn(),
  validateAssets: vi.fn(),
  uploadAudio: vi.fn(),
  generate: vi.fn(),
  operate: vi.fn(),
}))

const AUDIO_MODEL: ModelDto = {
  id: 'tts-1',
  provider: 'mock',
  display_name: '配音',
  kind: 'audio',
  credit_rate: 1,
  supports_reference: false,
  voices: [{ id: 'voice-a', label: '女声' }],
}
const VIDEO_MODEL: ModelDto = {
  id: 'vid-1', provider: 'mock', display_name: '视频', kind: 'video', credit_rate: 2, supports_reference: false,
}

const sourceVideo: CanvasNode = {
  id: 'vid-node',
  type: 'video',
  position: { x: 0, y: 0 },
  data: { kind: 'video', title: '镜头 A', status: 'succeeded', assetId: 'asset-video', modelId: 'vid-1' },
}

const nodes = () => useCanvasStore.getState().nodes

function seedCanvas(initial: CanvasNode[] = [sourceVideo]) {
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

/** 一段最小但合法的 WAV（44 字节头 + 4 个单声道样本） */
function wavBlob(frames = 4, type = 'audio/wav'): Blob {
  const bytes = new Uint8Array(44 + frames * 2)
  const view = new DataView(bytes.buffer)
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
  }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + frames * 2, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, 48000, true)
  view.setUint32(28, 96000, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, frames * 2, true)
  return new Blob([bytes], { type })
}

function draftOf(overrides: Partial<AudioExtractionDraft> = {}): AudioExtractionDraft {
  return createAudioDraft(
    {
      wav: wavBlob(),
      sampleRate: 48000,
      channels: 1,
      duration: 4 / 48000,
      frames: 4,
      ...overrides,
    },
    1,
  )
}

function save(draft: AudioExtractionDraft, isCancelled?: () => boolean) {
  const context = readAudioExtractContext('vid-node')
  if (!context) throw new Error('测试前置失败：读不到提取上下文')
  return saveExtractedAudioNode({ context, draft, isCancelled })
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seedCanvas()
  vi.mocked(listModels).mockReset().mockResolvedValue([AUDIO_MODEL, VIDEO_MODEL])
  vi.mocked(validateAssets)
    .mockReset()
    .mockImplementation(async (ids: string[]) => ids.map((id) => ({
      id,
      kind: id === 'asset-video' ? 'video' : 'audio',
    })))
  vi.mocked(uploadAudio).mockReset().mockResolvedValue({
    asset_id: 'asset-audio', kind: 'audio', mime: 'audio/wav', bytes: 52, filename: 'audio.wav',
  })
})

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('成功路径：只新增一个 audio 节点', () => {
  it('上传一次 WAV，插入一个 audio 节点，原视频节点与边/组不变', async () => {
    const before = nodes().map((node) => ({ id: node.id, data: { ...node.data } }))
    const draft = draftOf()
    const result = await save(draft)

    expect(result.status).toBe('saved')
    expect(result.assetId).toBe('asset-audio')
    expect(draft.state).toBe('saved')

    expect(uploadAudio).toHaveBeenCalledTimes(1)
    const file = vi.mocked(uploadAudio).mock.calls[0][0] as File
    expect(file.type).toBe('audio/wav')
    expect(file.name).toBe(wavFileName(audioNodeTitle('镜头 A')))
    expect(file.name).toBe('镜头 A · 原声.wav')

    const after = nodes()
    expect(after).toHaveLength(2)
    expect(after[0].id).toBe('vid-node')
    expect(after[0].data).toEqual(before[0].data)
    expect(useCanvasStore.getState().edges).toEqual([])
    expect(useCanvasStore.getState().groups).toEqual([])

    const created = after[1]
    expect(created.data.kind).toBe('audio')
    expect(created.data.title).toBe('镜头 A · 原声')
    expect(created.data.assetId).toBe('asset-audio')
    expect(created.data.status).toBe('idle')
    // 默认 audio 模型/音色由现插入事务按本次新鲜目录预填（不伪造台词/不生成）
    expect(created.data.modelId).toBe('tts-1')
    expect(created.data.voice).toBe('voice-a')
    expect(created.data.prompt ?? '').toBe('')
    expect(created.data.taskId).toBeFalsy()
    expect(vi.mocked(uploadAudio).mock.calls).toHaveLength(1)
  })

  it('一次撤销移除整个节点，一次重做恢复；不产生生成任务', async () => {
    const { generate } = await import('@/api/client')
    await save(draftOf())
    expect(nodes()).toHaveLength(2)
    expect(useCanvasStore.getState().canUndo).toBe(true)

    useCanvasStore.getState().undo()
    expect(nodes().map((node) => node.id)).toEqual(['vid-node'])

    useCanvasStore.getState().redo()
    expect(nodes()).toHaveLength(2)
    expect(nodes()[1].data.kind).toBe('audio')
    expect(generate).not.toHaveBeenCalled()
  })
})

describe('防重复与重试边界', () => {
  it('同一份草稿保存两次：第二次 busy，只上传一次', async () => {
    const draft = draftOf()
    const first = await save(draft)
    const second = await save(draft)

    expect(first.status).toBe('saved')
    expect(second.status).toBe('busy')
    expect(uploadAudio).toHaveBeenCalledTimes(1)
    expect(nodes()).toHaveLength(2)
  })

  it('模型目录读取失败：不上传、草稿可重试', async () => {
    vi.mocked(listModels).mockRejectedValue(new ApiError('models_failed', '目录挂了', 500))
    const draft = draftOf()
    const result = await save(draft)

    expect(result.status).toBe('rejected')
    expect(uploadAudio).not.toHaveBeenCalled()
    expect(draft.state).toBe('fresh')
    expect(nodes()).toHaveLength(1)
  })

  it('源视频归属校验失败：不上传', async () => {
    vi.mocked(validateAssets).mockRejectedValue(new ApiError('validate_failed', '校验失败', 500))
    const draft = draftOf()
    const result = await save(draft)

    expect(result.status).toBe('rejected')
    expect(uploadAudio).not.toHaveBeenCalled()
    expect(draft.state).toBe('fresh')
  })

  it('源素材已不是视频：不上传', async () => {
    vi.mocked(validateAssets).mockResolvedValue([{ id: 'asset-video', kind: 'image' }])
    const draft = draftOf()
    const result = await save(draft)

    expect(result.status).toBe('rejected')
    expect(result.message).toContain('原视频')
    expect(uploadAudio).not.toHaveBeenCalled()
  })

  it('WAV 自检不过（type 不对）：不上传', async () => {
    const draft = draftOf({ wav: wavBlob(4, 'audio/mpeg') })
    const result = await save(draft)

    expect(result.status).toBe('rejected')
    expect(uploadAudio).not.toHaveBeenCalled()
    expect(draft.state).toBe('fresh')
  })

  it('上传被 400 明确拒绝：草稿回到 fresh，可重试并成功', async () => {
    const draft = draftOf()
    vi.mocked(uploadAudio).mockRejectedValueOnce(new ApiError('invalid_content', '内容不对', 400))
    const first = await save(draft)

    expect(first.status).toBe('rejected')
    expect(draft.state).toBe('fresh')
    expect(nodes()).toHaveLength(1)

    const second = await save(draft)
    expect(second.status).toBe('saved')
    expect(uploadAudio).toHaveBeenCalledTimes(2)
    expect(nodes()).toHaveLength(2)
  })

  it('上传 5xx / 网络中断：结果未知，锁死草稿不再重传', async () => {
    const draft = draftOf()
    vi.mocked(uploadAudio).mockRejectedValue(new ApiError('boom', '网关错误', 502))
    const first = await save(draft)

    expect(first.status).toBe('upload-unknown')
    expect(first.message).toContain('素材中心')
    expect(draft.state).toBe('upload-unknown')

    const second = await save(draft)
    expect(second.status).toBe('busy')
    expect(uploadAudio).toHaveBeenCalledTimes(1)
    expect(nodes()).toHaveLength(1)
  })

  it('新资产没被认成音频：已上传但不插入，也不重传', async () => {
    vi.mocked(validateAssets).mockImplementation(async (ids: string[]) => ids.map((id) => ({
      id,
      kind: id === 'asset-video' ? 'video' : 'image',
    })))
    const draft = draftOf()
    const result = await save(draft)

    expect(result.status).toBe('not-inserted')
    expect(result.assetId).toBe('asset-audio')
    expect(result.message).toContain('素材中心')
    expect(draft.state).toBe('insert-failed')
    expect(nodes()).toHaveLength(1)

    const again = await save(draft)
    expect(again.status).toBe('busy')
    expect(uploadAudio).toHaveBeenCalledTimes(1)
  })
})

describe('每个 await 之后复核上下文', () => {
  it('上传后换 token：不插入，已上传资产保留', async () => {
    vi.mocked(validateAssets).mockImplementation(async (ids: string[]) => {
      // 第二次校验（新资产）时换掉身份：此时上传已经发生
      if (ids.includes('asset-audio')) localStorage.setItem('huabu_token', 'token-b')
      return ids.map((id) => ({ id, kind: id === 'asset-video' ? 'video' : 'audio' }))
    })
    const draft = draftOf()
    const result = await save(draft)

    expect(result.status).toBe('aborted')
    expect(result.assetId).toBe('asset-audio')
    expect(result.message).toContain('素材中心')
    expect(nodes()).toHaveLength(1)
    expect(draft.state).toBe('insert-failed')
  })

  it('读目录期间切走画布：零上传、零插入', async () => {
    vi.mocked(listModels).mockImplementation(async () => {
      useProjectStore.setState({ canvasId: 'canvas-2' })
      return [AUDIO_MODEL, VIDEO_MODEL]
    })
    const draft = draftOf()
    const result = await save(draft)

    expect(result.status).toBe('aborted')
    expect(uploadAudio).not.toHaveBeenCalled()
    expect(nodes()).toHaveLength(1)
    expect(draft.state).toBe('fresh')
  })

  it('调用方已取消：claim 之后立刻停手', async () => {
    const draft = draftOf()
    const result = await save(draft, () => true)

    expect(result.status).toBe('aborted')
    expect(uploadAudio).not.toHaveBeenCalled()
    expect(draft.state).toBe('fresh')
  })
})

describe('原事务保护：不绕开 insertLibraryAssets', () => {
  it('新目录会改写旧节点时：零写、零历史', async () => {
    const oldText: CanvasNode = {
      id: 'text-old',
      type: 'text',
      position: { x: 0, y: 300 },
      data: { kind: 'text', title: '旧文案', status: 'succeeded', modelId: 'text-legacy' },
    }
    seedCanvas([sourceVideo, oldText])
    useCanvasStore.setState({
      models: [{
        id: 'text-legacy', provider: 'mock', display_name: '旧文本', kind: 'text', credit_rate: 1, supports_reference: false,
      }],
      modelsLoaded: true,
    })
    vi.mocked(listModels).mockResolvedValue([
      AUDIO_MODEL,
      { id: 'text-new', provider: 'mock', display_name: '新文本', kind: 'text', credit_rate: 1, supports_reference: false },
    ])
    const before = nodes().map((node) => ({ id: node.id, data: { ...node.data } }))

    const result = await save(draftOf())

    expect(result.status).toBe('not-inserted')
    expect(result.message).toContain('素材中心')
    expect(nodes().map((node) => ({ id: node.id, data: { ...node.data } }))).toEqual(before)
    expect(useCanvasStore.getState().canUndo).toBe(false)
  })
})
