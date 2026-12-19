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
 * R13 入口接入的真实回归：图片节点上新增「宫格切分」，同时**保留**原有的
 * 图片预览、下载按钮与「在图像编辑台打开」；其它节点类型一个都不多出东西。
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
  data: { kind: 'image', title: '分镜宫图', status: 'succeeded', assetId: 'asset-image', modelId: 'img-1' },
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
  vi.mocked(validateAssets).mockReset().mockResolvedValue([{ id: 'asset-image', kind: 'image' }])
  vi.mocked(fetchAssetBlobData).mockReset().mockResolvedValue({
    blob: new Blob([new Uint8Array(64)], { type: 'image/png' }),
    mime: 'image/png',
    name: 'asset-image',
  })

  let seq = 0
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: () => `blob:node-${++seq}`,
  })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} })
  // NodeBody 用 useAsset 直接 fetch 资产：给一个图片 Blob 的桩
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    headers: { get: () => 'image/png' },
    blob: async () => new Blob([new Uint8Array(64)], { type: 'image/png' }),
  })))
  Object.defineProperty(HTMLImageElement.prototype, 'decode', {
    configurable: true, value: () => Promise.resolve(),
  })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, get: () => 901 })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', { configurable: true, get: () => 802 })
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

describe('图片节点：新增宫格切分入口，旧入口全部保留', () => {
  it('图片预览、下载、图像编辑台入口、宫格切分同时存在', async () => {
    renderNode(ImageNode, 'img-node', imageNode.data)

    expect(await screen.findByTestId('studio-node-action')).toHaveTextContent('在图像编辑台打开')
    expect(screen.getByTitle('下载到本地')).toBeInTheDocument()
    expect(screen.getByTestId('grid-split-action')).toHaveTextContent('宫格切分')
  })

  it('点击「宫格切分」打开图片宫格切分弹窗（portal 到 body）', async () => {
    renderNode(ImageNode, 'img-node', imageNode.data)
    fireEvent.click(await screen.findByTestId('grid-split-action'))
    const dialog = await screen.findByRole('dialog', { name: '图片宫格切分' })
    expect(dialog).toBeInTheDocument()
    await waitFor(() => expect(validateAssets).toHaveBeenCalledWith(['asset-image']))
  })

  it('视频节点不出现宫格切分入口（入口只挂在 image 上）', async () => {
    renderNode(VideoNode, 'vid-node', videoNode.data)
    await screen.findByTestId('studio-node-action')
    expect(screen.queryByTestId('grid-split-action')).toBeNull()
  })

  it('图片节点没有产物时不出现入口，但节点照常渲染', async () => {
    const empty = { ...imageNode.data, assetId: undefined, status: 'idle' as const }
    seed([{ ...imageNode, data: empty }])
    renderNode(ImageNode, 'img-node', empty)

    expect(screen.getByTestId('node-card')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByTestId('grid-split-action')).toBeNull())
  })
})
