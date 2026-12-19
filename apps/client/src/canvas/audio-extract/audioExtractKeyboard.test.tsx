import { ReactFlowProvider } from '@xyflow/react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  fetchAssetBlobData,
  getTask,
  listModels,
  refreshBalances,
  refreshCredits,
  saveCanvas,
  validateAssets,
  type ModelDto,
} from '@/api/client'
import { Canvas } from '@/canvas/Canvas'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

/**
 * R16 键盘隔离（真实 ReactFlow 删除链路）。
 *
 * Canvas 把 `deleteKeyCode` 设成 Delete/Backspace，@xyflow/react 的全局键处理只跳过
 * 输入框/contenteditable/`.nokey`，不认 `role="dialog"`。所以提取音频窗口必须自己带
 * `.nokey`：否则焦点落在窗口里的按钮上按一下 Delete，就会把背后选中的视频节点删掉。
 */
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listModels: vi.fn(),
  getTask: vi.fn(),
  refreshBalances: vi.fn(),
  refreshCredits: vi.fn(),
  saveCanvas: vi.fn(),
  validateAssets: vi.fn(),
  fetchAssetBlobData: vi.fn(),
  generate: vi.fn(),
  operate: vi.fn(),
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
]

const selectedVideo: CanvasNode = {
  id: 'vid-node',
  type: 'video',
  position: { x: 120, y: 80 },
  selected: true,
  data: { kind: 'video', title: '镜头 A', status: 'succeeded', assetId: 'asset-video', modelId: 'vid-1' },
}

function seed(nodes: CanvasNode[] = [selectedVideo]) {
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
  seed()
  vi.mocked(listModels).mockReset().mockResolvedValue(MODELS)
  vi.mocked(getTask).mockReset().mockResolvedValue({
    id: 't', status: 'succeeded', asset_id: null, error_code: null, error_message: null, credit_cost: 0,
  })
  vi.mocked(refreshBalances).mockReset().mockResolvedValue({ credits: 10, freeCredits: 0, freeWallet: null })
  vi.mocked(refreshCredits).mockReset().mockResolvedValue(10)
  vi.mocked(saveCanvas).mockReset().mockResolvedValue({
    canvas_id: 'canvas-1', name: '画布', version: 2, viewport: {}, nodes: [], edges: [], groups: [],
  })
  vi.mocked(validateAssets).mockReset().mockResolvedValue([{ id: 'asset-video', kind: 'video' }])
  vi.mocked(fetchAssetBlobData).mockReset().mockResolvedValue({
    blob: new Blob([new Uint8Array(64)], { type: 'video/mp4' }),
    mime: 'video/mp4',
    name: 'asset-video',
  })

  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:key' })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} })
  Object.defineProperty(HTMLMediaElement.prototype, 'pause', { configurable: true, value: () => {} })
  Object.defineProperty(HTMLMediaElement.prototype, 'play', { configurable: true, value: async () => {} })
  Object.defineProperty(HTMLMediaElement.prototype, 'load', { configurable: true, value: () => {} })
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    headers: { get: () => 'video/mp4' },
    blob: async () => new Blob([new Uint8Array(64)], { type: 'video/mp4' }),
  })))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

function mountCanvas() {
  return render(
    <ReactFlowProvider>
      <Canvas />
    </ReactFlowProvider>,
  )
}

async function openExtractDialog() {
  mountCanvas()
  fireEvent.click(await screen.findByTestId('audio-extract-action'))
  const dialog = await screen.findByRole('dialog', { name: '提取音频' })
  await waitFor(() => expect(fetchAssetBlobData).toHaveBeenCalled())
  // jsdom 没有真实媒体管线：手动给出元数据时长，过掉 120 秒闸门
  const video = await screen.findByTestId('audio-extract-video')
  Object.defineProperty(video, 'duration', { configurable: true, value: 3.52 })
  fireEvent.loadedMetadata(video)
  await screen.findByRole('button', { name: '提取音频' })
  return dialog
}

describe('提取音频窗口内的 Delete / Backspace', () => {
  it('焦点在窗口按钮上按 Delete / Backspace：背后的选中视频节点一个都不删', async () => {
    const dialog = await openExtractDialog()

    const closeButton = within(dialog).getByRole('button', { name: '关闭提取音频窗口' })
    closeButton.focus()
    expect(document.activeElement).toBe(closeButton)

    fireEvent.keyDown(closeButton, { key: 'Delete', code: 'Delete' })
    fireEvent.keyDown(closeButton, { key: 'Backspace', code: 'Backspace' })

    const extractButton = within(dialog).getByRole('button', { name: '提取音频' })
    extractButton.focus()
    fireEvent.keyDown(extractButton, { key: 'Delete', code: 'Delete' })

    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(useCanvasStore.getState().nodes.map((node) => node.id)).toEqual(['vid-node'])
    expect(useCanvasStore.getState().canUndo).toBe(false)
    expect(screen.getByRole('dialog', { name: '提取音频' })).toBeInTheDocument()
  })

  it('反向证明：焦点在画布上时 Delete 真的会走删除链路（隔离不是"删除本来就失效"）', async () => {
    mountCanvas()
    await screen.findByTestId('audio-extract-action')

    fireEvent.keyDown(document.body, { key: 'Delete', code: 'Delete' })

    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(0))
  })

  it('窗口内 Ctrl+Z / Ctrl+Shift+Z 不操作底层画布', async () => {
    const dialog = await openExtractDialog()
    const added = useCanvasStore.getState().addNode('text', { x: 0, y: 0 })
    expect(added).toBeTruthy()
    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(2))
    expect(useCanvasStore.getState().canUndo).toBe(true)

    const target = within(dialog).getByRole('button', { name: '提取音频' })
    target.focus()
    fireEvent.keyDown(target, { key: 'z', code: 'KeyZ', ctrlKey: true })
    fireEvent.keyDown(target, { key: 'z', code: 'KeyZ', ctrlKey: true, shiftKey: true })

    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(useCanvasStore.getState().nodes).toHaveLength(2)
  })

  it('Esc 仍然只关窗口，不删节点', async () => {
    const dialog = await openExtractDialog()

    fireEvent.keyDown(dialog, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(useCanvasStore.getState().nodes.map((node) => node.id)).toEqual(['vid-node'])
  })
})

describe('入口与旧能力并存', () => {
  it('video 节点同时有「截取画面」与「提取音频」两个入口', async () => {
    mountCanvas()
    expect(await screen.findByTestId('frame-capture-action')).toBeInTheDocument()
    expect(screen.getByTestId('audio-extract-action')).toBeInTheDocument()
  })
})
