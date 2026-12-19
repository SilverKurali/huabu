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
 * R13 键盘隔离（真实 ReactFlow 删除链路）。
 *
 * Canvas 把 `deleteKeyCode` 设成 Delete/Backspace，@xyflow/react 的全局键处理只跳过
 * 输入框/contenteditable/`.nokey`，不认 `role="dialog"`。所以宫格切分窗口必须自己带 `.nokey`：
 * 否则焦点落在窗口的按钮上按一下 Delete，就会把背后**选中的图片节点**删掉。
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
  { id: 'img-1', provider: 'mock', display_name: '图片模型', kind: 'image', credit_rate: 1, supports_reference: true },
]

const selectedImage: CanvasNode = {
  id: 'img-node',
  type: 'image',
  position: { x: 120, y: 80 },
  selected: true,
  data: { kind: 'image', title: '分镜宫图', status: 'succeeded', assetId: 'asset-source', modelId: 'img-1' },
}

function seed(nodes: CanvasNode[] = [selectedImage]) {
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
  vi.mocked(validateAssets).mockReset().mockResolvedValue([{ id: 'asset-source', kind: 'image' }])
  vi.mocked(fetchAssetBlobData).mockReset().mockResolvedValue({
    blob: new Blob([new Uint8Array(64)], { type: 'image/png' }),
    mime: 'image/png',
    name: 'asset-source',
  })

  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:key' })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} })
  Object.defineProperty(HTMLImageElement.prototype, 'decode', {
    configurable: true, value: () => Promise.resolve(),
  })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, get: () => 901 })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', { configurable: true, get: () => 802 })
  // NodeBody 用 useAsset 直接 fetch 资产
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    headers: { get: () => 'image/png' },
    blob: async () => new Blob([new Uint8Array(64)], { type: 'image/png' }),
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

describe('宫格切分窗口内的 Delete / Backspace', () => {
  it('焦点在窗口按钮上按 Delete / Backspace：背后的选中图片节点一个都不删', async () => {
    mountCanvas()
    fireEvent.click(await screen.findByTestId('grid-split-action'))
    const dialog = await screen.findByRole('dialog', { name: '图片宫格切分' })
    await waitFor(() => expect(fetchAssetBlobData).toHaveBeenCalled())
    await screen.findByTestId('grid-source-image')

    const closeButton = within(dialog).getByRole('button', { name: '关闭宫格切分窗口' })
    closeButton.focus()
    expect(document.activeElement).toBe(closeButton)

    // 真实键盘事件带 code：@xyflow 的按键匹配主要看 event.code
    fireEvent.keyDown(closeButton, { key: 'Delete', code: 'Delete' })
    fireEvent.keyDown(closeButton, { key: 'Backspace', code: 'Backspace' })
    // 窗口里另一个可聚焦点（格子按钮）同样不能触发删除
    const cell = within(dialog).getByTestId('grid-cell-1')
    cell.focus()
    fireEvent.keyDown(cell, { key: 'Delete', code: 'Delete' })

    // 删除在库内部是"下一拍"才落到 store 的：等一拍，确认它**没有**发生
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(useCanvasStore.getState().nodes.map((node) => node.id)).toEqual(['img-node'])
    expect(useCanvasStore.getState().canUndo).toBe(false)
    expect(screen.getByRole('dialog', { name: '图片宫格切分' })).toBeInTheDocument()
  })

  it('反向证明：焦点在画布上时 Delete 真的会走删除链路（隔离不是"删除本来就失效"）', async () => {
    mountCanvas()
    await screen.findByTestId('grid-split-action')

    fireEvent.keyDown(document.body, { key: 'Delete', code: 'Delete' })

    await waitFor(() => expect(useCanvasStore.getState().nodes).toHaveLength(0))
  })

  it('Esc 仍然只关窗口，不删节点', async () => {
    mountCanvas()
    fireEvent.click(await screen.findByTestId('grid-split-action'))
    const dialog = await screen.findByRole('dialog', { name: '图片宫格切分' })

    fireEvent.keyDown(dialog, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(useCanvasStore.getState().nodes.map((node) => node.id)).toEqual(['img-node'])
  })
})
