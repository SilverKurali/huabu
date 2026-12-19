import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { ImageCropDialog } from './ImageCropDialog'

/**
 * 裁剪弹窗的指针换算契约（走查 §0 的 L-3）。
 *
 * 这一条是三个弹窗里最容易被改漏的：拖框的处理函数挂在**舞台**上，而不是图片或
 * canvas 上，所以一旦有人把分母写回"舞台宽度"，横图看着没事、竖图全错。
 * 这里用竖图（688×1223）断言：
 *   1. 舞台盒子收缩到 fit 盒子 225.02×400，覆盖层偏移为 0；
 *   2. 在 fit 盒子的 25% → 75% 处拖动，选区百分比正好是 25%/50%；
 *   3. 确认裁剪换算出的原图像素是 172,305.75 / 344,611.5。
 * jsdom 没有布局引擎，所以第 2、3 步的几何靠手工 stub 的矩形喂进去，断言的是算术。
 */
vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  fetchAssetBlob: vi.fn(),
}))

vi.mock('@/store/identity', async (original) => ({
  ...(await original<typeof import('@/store/identity')>()),
  currentIdentity: () => ({
    server: localStorage.getItem('huabu_server') ?? 'http://test:8000',
    userId: 'user-a',
  }),
}))

vi.mock('@/canvas/transform/applyTransform', () => ({
  applyImageCrop: vi.fn(async () => ({ ok: true })),
}))

const { fetchAssetBlob } = await import('@/api/client')
const { applyImageCrop } = await import('@/canvas/transform/applyTransform')

const sourceImage: CanvasNode = {
  id: 'img-node',
  type: 'image',
  position: { x: 0, y: 0 },
  data: { kind: 'image', title: '竖图', status: 'succeeded', assetId: 'asset-source' },
}

const PORTRAIT = { width: 688, height: 1223 }
/** 688 宽的卡片里，竖图等比装入后的盒子（fitViewport 的结果） */
const FIT = { width: 225.02, height: 400 }
const STAGE_LEFT = 100
const STAGE_TOP = 50

function rect(left: number, top: number, width: number, height: number) {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) } as DOMRect
}

function seed() {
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
    modelsLoaded: true,
    credits: 0,
    freeCredits: 0,
    freeWallet: null,
    connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project-1' })
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seed()
  vi.mocked(fetchAssetBlob).mockReset().mockResolvedValue('blob:preview')
  vi.mocked(applyImageCrop).mockClear()
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:preview' })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined })
  Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { configurable: true, value: () => undefined })
  // jsdom 没有 PointerEvent，testing-library 会退化成不带坐标的 Event；
  // 借 MouseEvent 顶上，`clientX/clientY` 才真的传进来
  Object.defineProperty(window, 'PointerEvent', { configurable: true, value: window.MouseEvent })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, value: PORTRAIT.width })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', { configurable: true, value: PORTRAIT.height })
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

/** 挂起弹窗，并把「卡片宽度」与「舞台盒子」按真实布局的样子喂给组件 */
async function mountWithPortraitLayout() {
  const onClose = vi.fn()
  render(<ImageCropDialog nodeId="img-node" onClose={onClose} />)
  const stage = await screen.findByTestId('image-crop-stage')
  const frame = document.querySelector('.ic-frame') as HTMLElement
  // 卡片可用宽度 688：图片据此算出 fit 盒子（setup.ts 里 getBoundingClientRect 是只读的，得 defineProperty）
  Object.defineProperty(frame, 'getBoundingClientRect', {
    configurable: true,
    value: () => rect(0, 0, 688, 400),
  })
  // 舞台盒子 = fit 盒子（改完之后 stage 的 inline 宽高就是它）
  Object.defineProperty(stage, 'getBoundingClientRect', {
    configurable: true,
    value: () => rect(STAGE_LEFT, STAGE_TOP, FIT.width, FIT.height),
  })
  const img = stage.querySelector('img') as HTMLImageElement
  fireEvent.load(img)
  return { stage, frame, onClose }
}

describe('裁剪弹窗：竖图的指针换算（走查 §0 的 L-3）', () => {
  it('舞台收缩到 fit 盒子，覆盖层偏移为 0', async () => {
    const { stage } = await mountWithPortraitLayout()
    const layer = screen.getByTestId('image-crop-layer')

    expect(stage.style.width).toBe('225.02px')
    expect(stage.style.height).toBe('400px')
    expect(layer.style.left).toBe('0px')
    expect(layer.style.top).toBe('0px')
    expect(layer.style.width).toBe('225.02px')
    expect(layer.style.height).toBe('400px')
  })

  it('在 fit 盒子的 25% → 75% 处拖动，选区正好是 25%/50%', async () => {
    const { stage } = await mountWithPortraitLayout()
    const at = (fx: number, fy: number) => ({
      clientX: STAGE_LEFT + FIT.width * fx,
      clientY: STAGE_TOP + FIT.height * fy,
      pointerId: 1,
    })

    fireEvent.pointerDown(stage, at(0.25, 0.25))
    fireEvent.pointerMove(stage, at(0.75, 0.75))
    fireEvent.pointerUp(stage, at(0.75, 0.75))

    const selection = screen.getByTestId('image-crop-selection')
    expect(selection.style.left).toBe('25%')
    expect(selection.style.top).toBe('25%')
    expect(selection.style.width).toBe('50%')
    expect(selection.style.height).toBe('50%')
  })

  it('确认裁剪时换算成原图像素 172,305.75 / 344,611.5', async () => {
    const { stage } = await mountWithPortraitLayout()
    const at = (fx: number, fy: number) => ({
      clientX: STAGE_LEFT + FIT.width * fx,
      clientY: STAGE_TOP + FIT.height * fy,
      pointerId: 1,
    })

    fireEvent.pointerDown(stage, at(0.25, 0.25))
    fireEvent.pointerMove(stage, at(0.75, 0.75))
    fireEvent.pointerUp(stage, at(0.75, 0.75))
    fireEvent.click(screen.getByTestId('image-crop-confirm'))

    expect(applyImageCrop).toHaveBeenCalledTimes(1)
    const [, px, label] = vi.mocked(applyImageCrop).mock.calls[0]
    expect(label).toBe('裁剪')
    expect(px.x).toBeCloseTo(172, 6)
    expect(px.y).toBeCloseTo(305.75, 6)
    expect(px.w).toBeCloseTo(344, 6)
    expect(px.h).toBeCloseTo(611.5, 6)
  })

  it('图片尺寸未知时不产生选区（不会除零）', async () => {
    Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, value: 0 })
    Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', { configurable: true, value: 0 })
    const { stage } = await mountWithPortraitLayout()

    fireEvent.pointerDown(stage, { clientX: 120, clientY: 80, pointerId: 1 })
    fireEvent.pointerMove(stage, { clientX: 200, clientY: 200, pointerId: 1 })

    expect(screen.queryByTestId('image-crop-selection')).toBeNull()
  })
})
