import { ReactFlowProvider, type NodeProps } from '@xyflow/react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  fetchAssetBlobData,
  getTask,
  listModels,
  refreshBalances,
  refreshCredits,
  validateAssets,
  type ModelDto,
} from '@/api/client'
import ImageNode from '@/canvas/nodes/ImageNode'
import VideoNode from '@/canvas/nodes/VideoNode'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

/**
 * R12 入口接入的真实回归：视频节点上新增「截取画面」，同时**保留**原有的
 * 播放器、下载按钮与「在视频剪辑台打开」；其它节点类型一个都不多出东西。
 */
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listModels: vi.fn(),
  getTask: vi.fn(),
  refreshBalances: vi.fn(),
  refreshCredits: vi.fn(),
  validateAssets: vi.fn(),
  fetchAssetBlobData: vi.fn(),
  generate: vi.fn(),
}))

vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: () => ({
    server: localStorage.getItem('huabu_server') ?? 'http://test:8000',
    userId: 'user-a',
  }),
}))

const MODELS: ModelDto[] = [
  { id: 'vid-1', provider: 'mock', display_name: '视频模型', kind: 'video', credit_rate: 2, supports_reference: false },
  { id: 'img-1', provider: 'mock', display_name: '图片模型', kind: 'image', credit_rate: 1, supports_reference: true },
]

const videoNode: CanvasNode = {
  id: 'vid-node',
  type: 'video',
  position: { x: 0, y: 0 },
  data: {
    kind: 'video', title: '镜头 A', status: 'succeeded', assetId: 'asset-video', modelId: 'vid-1',
  },
}

const imageNode: CanvasNode = {
  id: 'img-node',
  type: 'image',
  position: { x: 0, y: 0 },
  data: { kind: 'image', title: '参考图', status: 'succeeded', assetId: 'asset-image', modelId: 'img-1' },
}

function seed(nodes: CanvasNode[]) {
  useCanvasStore.setState({
    nodes,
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
    models: MODELS,
    modelsLoaded: true,
    connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project-1' })
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seed([videoNode, imageNode])
  vi.mocked(listModels).mockReset().mockResolvedValue(MODELS)
  vi.mocked(getTask).mockReset().mockResolvedValue({
    id: 't', status: 'succeeded', asset_id: null, error_code: null, error_message: null, credit_cost: 0,
  })
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 10, freeCredits: 0, freeWallet: null })
  vi.mocked(refreshCredits).mockReset().mockResolvedValue(10)
  vi.mocked(validateAssets).mockReset().mockResolvedValue([{ id: 'asset-video', kind: 'video' }])
  vi.mocked(fetchAssetBlobData).mockReset().mockResolvedValue({
    blob: new Blob([new Uint8Array(64)], { type: 'video/mp4' }),
    mime: 'video/mp4',
    name: 'asset-video',
  })

  let seq = 0
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: () => `blob:node-${++seq}`,
  })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} })
  // NodeBody 用 useAsset 直接 fetch 资产：给一个视频 Blob 的桩
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    headers: { get: () => 'video/mp4' },
    blob: async () => new Blob([new Uint8Array(64)], { type: 'video/mp4' }),
  })))
  Object.defineProperty(HTMLMediaElement.prototype, 'pause', { configurable: true, value: () => {} })
  Object.defineProperty(HTMLMediaElement.prototype, 'play', { configurable: true, value: async () => {} })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

function renderNode(Component: React.ComponentType<NodeProps<CanvasNode>>, id: string, data: CanvasNode['data']) {
  const props = { id, data, selected: false } as unknown as NodeProps<CanvasNode>
  return render(<ReactFlowProvider><Component {...props} /></ReactFlowProvider>)
}

describe('视频节点：新增截帧入口，旧入口全部保留', () => {
  it('播放器、下载、视频剪辑台入口、截取画面同时存在', async () => {
    renderNode(VideoNode, 'vid-node', videoNode.data)

    expect(await screen.findByTestId('studio-node-action')).toHaveTextContent('在视频剪辑台打开')
    // 旧下载入口（DownloadButton）按 title 找：它没有 testid，只有 title/aria 语义
    expect(screen.getByTitle('下载到本地')).toBeInTheDocument()
    expect(screen.getByTestId('frame-capture-action')).toHaveTextContent('截取画面')
  })

  it('点击「截取画面」打开视频截帧窗口（portal 到 body）', async () => {
    renderNode(VideoNode, 'vid-node', videoNode.data)
    fireEvent.click(await screen.findByTestId('frame-capture-action'))
    const dialog = await screen.findByRole('dialog', { name: '视频截帧' })
    expect(dialog).toBeInTheDocument()
    expect(validateAssets).toHaveBeenCalledWith(['asset-video'])
  })

  it('图片节点不出现截帧入口（截图能力只挂在 video 上）', async () => {
    renderNode(ImageNode, 'img-node', imageNode.data)
    await screen.findByTestId('studio-node-action')
    expect(screen.queryByTestId('frame-capture-action')).toBeNull()
  })

  it('视频节点没有产物时不出现截帧入口，但节点照常渲染', async () => {
    const empty = { ...videoNode.data, assetId: undefined, status: 'idle' as const }
    seed([{ ...videoNode, data: empty }])
    renderNode(VideoNode, 'vid-node', empty)

    expect(screen.getByTestId('node-card')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByTestId('frame-capture-action')).toBeNull())
  })
})
