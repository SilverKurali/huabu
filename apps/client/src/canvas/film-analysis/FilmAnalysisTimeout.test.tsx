/**
 * §1.6 的界面终态：视频素材下载超时不许永远停在"正在加载视频画面…"。
 *
 * 这是「素材 blob 请求无超时」那个 bug 的用户可见面：请求永远不回来时，
 * 弹窗里只有一句 loading，既没有说明也没有出路。加超时之后必须做到：
 * 1. 变成一条能读懂的**终态**错误（"结果未知，请刷新确认"），且**不说"失败"**；
 * 2. 留着「重新加载视频」按钮，用户能重试；
 * 3. 非超时的错误仍然走原来的"视频加载失败：…"说法 —— 两个方向都要成立，
 *    不能为了超时把普通失败也说成"结果未知"。
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RequestTimeoutError, type ModelDto } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { FilmAnalysisDialog } from './FilmAnalysisDialog'

vi.mock('@/api/client', async (original) => {
  const actual = await original<typeof import('@/api/client')>()
  return {
    ...actual,
    validateAssets: vi.fn(),
    fetchAssetBlobData: vi.fn(),
    listModels: vi.fn(),
    analyzeFilmPrompt: vi.fn(),
  }
})

vi.mock('@/store/identity', async (original) => {
  const actual = await original<typeof import('@/store/identity')>()
  return {
    ...actual,
    currentIdentity: () => ({
      server: localStorage.getItem('huabu_server') ?? 'http://test:8000',
      userId: 'user-a',
    }),
  }
})

const { analyzeFilmPrompt, fetchAssetBlobData, listModels, validateAssets } = await import('@/api/client')

const IMAGE_MODEL: ModelDto = {
  id: 'img-cheap',
  provider: 'mock',
  display_name: '图片模型',
  kind: 'image',
  credit_rate: 1,
  supports_reference: true,
}
const VIDEO_MODEL: ModelDto = {
  id: 'vid-1',
  provider: 'mock',
  display_name: '视频模型',
  kind: 'video',
  credit_rate: 2,
  supports_reference: false,
}

const VIDEO_NODE: CanvasNode = {
  id: 'vid-node',
  type: 'video',
  position: { x: 120, y: 40 },
  data: { kind: 'video', title: '镜头 A', status: 'succeeded', assetId: 'asset-video', modelId: 'vid-1' },
}

function seedCanvas() {
  useCanvasStore.setState({
    nodes: [VIDEO_NODE],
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
    models: [IMAGE_MODEL, VIDEO_MODEL],
    modelsLoaded: true,
    modelsError: '',
    connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project-1' })
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seedCanvas()

  vi.mocked(validateAssets)
    .mockReset()
    .mockImplementation(async (ids: string[]) => ids.map((id) => ({ id, kind: 'video' })))
  vi.mocked(fetchAssetBlobData).mockReset()
  vi.mocked(listModels).mockReset().mockResolvedValue([IMAGE_MODEL, VIDEO_MODEL])
  vi.mocked(analyzeFilmPrompt).mockReset().mockResolvedValue({ text: '{}' })

  // jsdom 没有真实媒体/对象 URL：给最小替身，避免非被测行为炸掉
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:mock-film' })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined })
  Object.defineProperty(HTMLMediaElement.prototype, 'pause', { configurable: true, value: () => undefined })
  Object.defineProperty(HTMLMediaElement.prototype, 'load', { configurable: true, value: () => undefined })
})

afterEach(() => {
  cleanup()
})

describe('视频素材下载超时：必须有终态、有出路、不许说失败', () => {
  it('超时后显示"结果未知，请刷新确认"，并留着重新加载的按钮', async () => {
    vi.mocked(fetchAssetBlobData).mockRejectedValue(new RequestTimeoutError(15_000, '素材下载'))

    render(<FilmAnalysisDialog nodeId="vid-node" onClose={() => undefined} />)

    const alert = await screen.findByTestId('film-source-error')
    const text = alert.textContent ?? ''
    expect(text).toContain('素材下载')
    expect(text).toContain('操作结果未知')
    expect(text).toContain('刷新')
    // 关键口径：请求可能已经到服务端，说"失败"就是骗用户
    expect(text).not.toContain('失败')
    // 有出路：重新加载按钮还在
    expect(screen.getByTestId('film-reload')).toBeTruthy()
  })

  it('超时态不会再留一个"正在加载视频画面…"的转圈占位', async () => {
    vi.mocked(fetchAssetBlobData).mockRejectedValue(new RequestTimeoutError(15_000, '素材下载'))

    render(<FilmAnalysisDialog nodeId="vid-node" onClose={() => undefined} />)

    await screen.findByTestId('film-source-error')
    expect(screen.queryByTestId('film-media-loading')).toBeNull()
  })

  it('点「重新加载视频」能真的重来一次并恢复', async () => {
    vi.mocked(fetchAssetBlobData).mockRejectedValueOnce(new RequestTimeoutError(15_000, '素材下载'))

    render(<FilmAnalysisDialog nodeId="vid-node" onClose={() => undefined} />)
    const alert = await screen.findByTestId('film-source-error')
    expect(alert).toBeTruthy()

    vi.mocked(fetchAssetBlobData).mockResolvedValue({
      blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'video/mp4' }),
      mime: 'video/mp4',
      name: 'asset-video',
    })
    fireEvent.click(screen.getByTestId('film-reload'))

    await waitFor(() => expect(screen.queryByTestId('film-source-error')).toBeNull())
    expect(vi.mocked(fetchAssetBlobData)).toHaveBeenCalledTimes(2)
  })

  it('普通失败仍然说"视频加载失败"，不许冒充成"结果未知"', async () => {
    vi.mocked(fetchAssetBlobData).mockRejectedValue(new Error('网络断了'))

    render(<FilmAnalysisDialog nodeId="vid-node" onClose={() => undefined} />)

    const alert = await screen.findByTestId('film-source-error')
    const text = alert.textContent ?? ''
    expect(text).toContain('视频加载失败')
    expect(text).toContain('网络断了')
    expect(text).not.toContain('操作结果未知')
  })
})
