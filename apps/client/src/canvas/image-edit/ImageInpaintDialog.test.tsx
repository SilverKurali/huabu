import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { FreeWalletDto, ModelDto } from '@/api/client'
import { drawStroke } from '@/canvas/annotate/annotate'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'
import { optionLabels } from '@/test/selectHelpers'

import { ImageInpaintDialog } from './ImageInpaintDialog'
import { runInpaint, type InpaintRunResult } from './imageInpaintRun'

/**
 * 局部重绘弹窗的积分可见性契约（真组件 + 真 store，只换掉网络面、执行层与 canvas）。
 *
 * canvas 的处理：整块 mock 掉 `composeAnnotatedBlob` / `composeMaskBlob` / `drawStroke`，
 * 因为 jsdom 没有 2D 上下文；笔迹本身不需要真的画出来，这里只关心"有笔迹就能提交"。
 */
vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  fetchAssetBlobData: vi.fn(),
}))

vi.mock('@/store/identity', async (original) => ({
  ...(await original<typeof import('@/store/identity')>()),
  currentIdentity: () => ({
    server: localStorage.getItem('huabu_server') ?? 'http://test:8000',
    userId: 'user-a',
  }),
}))

vi.mock('@/canvas/annotate/annotate', async (original) => ({
  ...(await original<typeof import('@/canvas/annotate/annotate')>()),
  composeAnnotatedBlob: vi.fn(async () => new Blob(['png'], { type: 'image/png' })),
  drawStroke: vi.fn(),
}))

vi.mock('./imageInpaint', async (original) => ({
  ...(await original<typeof import('./imageInpaint')>()),
  composeMaskBlob: vi.fn(async () => ({ blob: new Blob(['mask'], { type: 'image/png' }), empty: false })),
}))

vi.mock('./imageInpaintRun', () => ({
  modelKey: (model: { uid?: string; id: string }) => String(model.uid ?? model.id),
  runInpaint: vi.fn(),
}))

const { fetchAssetBlobData } = await import('@/api/client')

/** 付费图片模型：一次 3 付费积分 */
const PAID_MODEL: ModelDto = {
  id: 'img-paid', provider: 'mock', display_name: '付费图片', kind: 'image',
  credit_rate: 3, supports_reference: true,
}

/** 免费图片模型：一次 4 免费积分，用完按 ceil(4/2)=2 付费积分兜底 */
const FREE_MODEL: ModelDto = {
  id: 'img-free', provider: 'mock', display_name: '免费图片', kind: 'image',
  credit_rate: 0, supports_reference: true, is_free: true, free_credit_rate: 4,
}

const sourceImage: CanvasNode = {
  id: 'img-node',
  type: 'image',
  position: { x: 0, y: 0 },
  data: { kind: 'image', title: '原图', status: 'succeeded', assetId: 'asset-source', modelId: 'img-paid' },
}

const freeWalletOf = (windowOpen: boolean): FreeWalletDto => ({
  balance: 0,
  daily_grant: 40,
  day: '2026-11-15',
  timezone: 'Asia/Shanghai',
  window_open: windowOpen,
  grant_at: '2026-11-15T07:00:00+08:00',
  expires_at: '2026-11-16T00:00:00+08:00',
})

function seed(patch: {
  models?: ModelDto[]
  credits?: number
  freeCredits?: number
  windowOpen?: boolean | null
}) {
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
    models: patch.models ?? [PAID_MODEL],
    modelsLoaded: true,
    credits: patch.credits ?? 20,
    freeCredits: patch.freeCredits ?? 0,
    freeWallet: patch.windowOpen === null ? null : freeWalletOf(patch.windowOpen ?? true),
    connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project-1' })
}

/** 涂一笔：弹窗要求至少一条笔迹才允许提交（空蒙版绝不发请求） */
function paintStroke() {
  const canvas = screen.getByTestId('image-inpaint-canvas')
  fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, pointerId: 1 })
  fireEvent.pointerMove(canvas, { clientX: 40, clientY: 40, pointerId: 1 })
  fireEvent.pointerUp(canvas, { clientX: 40, clientY: 40, pointerId: 1 })
}

/** 等弹窗从「正在加载图片」变成可涂抹状态 */
async function mountReady() {
  const onClose = vi.fn()
  render(<ImageInpaintDialog nodeId="img-node" onClose={onClose} />)
  await screen.findByTestId('image-inpaint-canvas')
  return { onClose }
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seed({})
  vi.mocked(fetchAssetBlobData).mockReset().mockResolvedValue({
    blob: new Blob(['png'], { type: 'image/png' }), mime: 'image/png', name: 'asset.png',
  })
  vi.mocked(runInpaint).mockReset()
  // jsdom 没有 URL.createObjectURL，也没有指针捕获与图片解码后的尺寸
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:preview') })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn(() => undefined) })
  Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { configurable: true, value: () => undefined })
  // jsdom 没有 canvas 实现，`redraw()` 只需要一个能喂给（已 mock 的）drawStroke 的上下文
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => ({ clearRect: () => undefined }),
  })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, value: 1024 })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', { configurable: true, value: 1024 })
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('点下去之前：单价与预估', () => {
  it('付费模型显示准确的单价与合计', async () => {
    await mountReady()

    expect(screen.getByTestId('image-inpaint-price-total').textContent).toBe('本次 1 张 · 合计 3 付费积分')
    expect(screen.getByTestId('image-inpaint-price-channel').textContent).toBe('单价 3 付费积分/次 · 通道 付费积分')
  })

  it('模型下拉直接写清每个模型怎么计价', async () => {
    await mountReady()

    expect(optionLabels('image-inpaint-model')).toEqual(['付费图片 · 3付费积分'])
  })
})

describe('半价兜底：要提醒，但不拦提交', () => {
  it('免费额度用完、窗口已开 → 显示兜底提醒，按钮仍可点', async () => {
    seed({ models: [FREE_MODEL], credits: 20, freeCredits: 0, windowOpen: true })
    await mountReady()

    expect(screen.getByTestId('image-inpaint-cost-notice').textContent).toBe(
      '免费额度已用完：本次将按 2 付费积分半价兜底（原免费 4）',
    )
    expect(screen.queryByTestId('image-inpaint-cost-blocked')).toBeNull()
    expect(screen.getByTestId('image-inpaint-confirm')).not.toBeDisabled()
  })

  it('免费额度还没发放（窗口未开）→ 换成拦截说明，按钮置灰', async () => {
    seed({ models: [FREE_MODEL], credits: 20, freeCredits: 0, windowOpen: false })
    await mountReady()

    expect(screen.getByTestId('image-inpaint-cost-blocked').textContent).toBe(
      '免费通道每天 07:00 发放，当前未到开放时间：本次需要 4，剩余 0',
    )
    expect(screen.queryByTestId('image-inpaint-cost-notice')).toBeNull()
    expect(screen.getByTestId('image-inpaint-confirm')).toBeDisabled()
  })

  it('付费欠款 → 按钮置灰并说明欠多少', async () => {
    seed({ credits: -5, freeCredits: 0 })
    await mountReady()

    expect(screen.getByTestId('image-inpaint-cost-blocked').textContent).toBe('付费欠 5 积分，充值后可继续')
    expect(screen.getByTestId('image-inpaint-confirm')).toBeDisabled()
  })
})

describe('点下去之后：实际扣了多少', () => {
  it('没成功也没关窗时，把这一笔的金额行显示出来', async () => {
    vi.mocked(runInpaint).mockResolvedValue({
      status: 'failed',
      message: '上游拒了这次生成',
      billing: { amountText: '本次净扣 2 积分', text: '本次净扣 2 积分' },
    })
    await mountReady()
    paintStroke()

    await act(async () => {
      fireEvent.click(screen.getByTestId('image-inpaint-confirm'))
    })

    await waitFor(() => expect(screen.getByTestId('image-inpaint-notice').textContent).toBe('上游拒了这次生成'))
    expect(screen.getByTestId('image-inpaint-spend').textContent).toBe('本次净扣 2 积分')
  })
})

describe('连点防护', () => {
  it('请求进行中按钮禁用，同一批事件里连点三次只提交一次', async () => {
    let release: (value: InpaintRunResult) => void = () => undefined
    vi.mocked(runInpaint).mockReturnValue(new Promise<InpaintRunResult>((resolve) => {
      release = resolve
    }))
    await mountReady()
    paintStroke()
    const confirm = screen.getByTestId('image-inpaint-confirm')

    // 三次点击中间不给 React 重新渲染的机会：只有 ref 锁能挡住后两次
    await act(async () => {
      fireEvent.click(confirm)
      fireEvent.click(confirm)
      fireEvent.click(confirm)
    })

    expect(runInpaint).toHaveBeenCalledTimes(1)
    expect(confirm).toBeDisabled()

    await act(async () => {
      release({ status: 'failed', message: '未受理' })
    })
    await waitFor(() => expect(confirm).not.toBeDisabled())
    expect(runInpaint).toHaveBeenCalledTimes(1)
  })
})

describe('图片加载与笔迹坐标', () => {
  it('画笔宽度、笔数与清空触发的重渲染不会重新加载或吊销预览', async () => {
    await mountReady()
    expect(fetchAssetBlobData).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('image-inpaint-width-40'))
    paintStroke()
    fireEvent.click(screen.getByTestId('image-inpaint-clear'))

    expect(fetchAssetBlobData).toHaveBeenCalledTimes(1)
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
  })

  it('按稳定的原图与覆盖层尺寸换算笔迹，不产生左上角伪点', async () => {
    await mountReady()
    vi.mocked(drawStroke).mockClear()
    const canvas = screen.getByTestId('image-inpaint-canvas')
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 100, top: 50, width: 300, height: 300,
      right: 400, bottom: 350, x: 100, y: 50,
      toJSON: () => ({}),
    })

    fireEvent(canvas, new MouseEvent('pointerdown', { bubbles: true, clientX: 250, clientY: 170 }))
    fireEvent(canvas, new MouseEvent('pointermove', { bubbles: true, clientX: 400, clientY: 320 }))
    fireEvent(canvas, new MouseEvent('pointerup', { bubbles: true, clientX: 400, clientY: 320 }))

    expect(vi.mocked(drawStroke).mock.calls.at(-1)?.[1]).toEqual([
      { x: 512, y: 409.6 },
      { x: 1024, y: 921.6 },
    ])
  })

  it('原图尺寸未就绪时忽略指针事件，不用 1×1 假尺寸记录 (0,0)', async () => {
    await mountReady()
    Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, value: 0 })
    Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', { configurable: true, value: 0 })
    vi.mocked(drawStroke).mockClear()

    paintStroke()

    expect(drawStroke).not.toHaveBeenCalled()
    expect(screen.getByTestId('image-inpaint-count').textContent).toBe('已涂 0 笔')
  })
})
