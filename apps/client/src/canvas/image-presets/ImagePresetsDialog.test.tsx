import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { FreeWalletDto, ModelDto } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { ImagePresetsDialog } from './ImagePresetsDialog'
import { runImagePreset, type PresetRunResult } from './imagePresetsRun'

/**
 * 拍摄参数弹窗的积分可见性契约（真组件 + 真 store，只换掉网络面与执行层）。
 *
 * 这一层要钉的是「用户点下去之前看见了什么、点不下去时看见什么、连点会不会提交两次」，
 * 计价公式本身在 `imageShotCost.test.ts`、执行编排在 `imagePresetsRun.test.ts`。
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

vi.mock('./imagePresetsRun', () => ({
  modelKey: (model: { uid?: string; id: string }) => String(model.uid ?? model.id),
  runImagePreset: vi.fn(),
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
  position: { x: 100, y: 200 },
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

/** 等弹窗从「正在加载图片」变成可提交状态 */
async function mountReady() {
  const onClose = vi.fn()
  render(<ImagePresetsDialog nodeId="img-node" onClose={onClose} />)
  const confirm = await screen.findByTestId('image-presets-confirm')
  await waitFor(() => expect(confirm).not.toBeDisabled())
  return { confirm, onClose }
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  seed({})
  vi.mocked(fetchAssetBlobData).mockReset().mockResolvedValue({
    blob: new Blob(['png'], { type: 'image/png' }), mime: 'image/png', name: 'asset.png',
  })
  vi.mocked(runImagePreset).mockReset()
  // jsdom 没有 URL.createObjectURL
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:preview' })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined })
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('点下去之前：单价与预估', () => {
  it('付费模型显示准确的单价与合计', async () => {
    await mountReady()

    expect(screen.getByTestId('image-presets-price-total').textContent).toBe('本次 1 张 · 合计 3 付费积分')
    expect(screen.getByTestId('image-presets-price-channel').textContent).toBe('单价 3 付费积分/次 · 通道 付费积分')
  })

  it('模型下拉直接写清每个模型怎么计价', async () => {
    await mountReady()

    const select = screen.getByTestId('image-presets-model') as HTMLSelectElement
    expect(select.options[0]!.textContent).toBe('付费图片 · 3付费积分')
  })

  it('免费额度够时写明走免费通道、不扣付费积分', async () => {
    seed({ models: [FREE_MODEL], credits: 0, freeCredits: 8, windowOpen: true })
    await mountReady()

    expect(screen.getByTestId('image-presets-price-total').textContent).toBe(
      '本次 1 张 · 合计 4 免费积分（不扣付费积分）',
    )
    expect(screen.queryByTestId('image-presets-cost-notice')).toBeNull()
    expect(screen.queryByTestId('image-presets-cost-blocked')).toBeNull()
  })
})

describe('半价兜底：要提醒，但不拦提交', () => {
  it('免费额度用完、窗口已开 → 显示兜底提醒，按钮仍可点', async () => {
    seed({ models: [FREE_MODEL], credits: 20, freeCredits: 0, windowOpen: true })
    const { confirm } = await mountReady()

    expect(screen.getByTestId('image-presets-cost-notice').textContent).toBe(
      '免费额度已用完：本次将按 2 付费积分半价兜底（原免费 4）',
    )
    expect(screen.getByTestId('image-presets-price-total').textContent).toBe(
      '本次 1 张 · 合计 2 付费积分（免费额度用完后的半价兜底）',
    )
    expect(screen.queryByTestId('image-presets-cost-blocked')).toBeNull()
    expect(confirm).not.toBeDisabled()
  })

  it('免费额度还没发放（窗口未开）→ 换成拦截说明，按钮置灰', async () => {
    seed({ models: [FREE_MODEL], credits: 20, freeCredits: 0, windowOpen: false })
    const onClose = vi.fn()
    render(<ImagePresetsDialog nodeId="img-node" onClose={onClose} />)

    const blocked = await screen.findByTestId('image-presets-cost-blocked')
    expect(blocked.textContent).toBe('免费通道每天 07:00 发放，当前未到开放时间：本次需要 4，剩余 0')
    expect(screen.queryByTestId('image-presets-cost-notice')).toBeNull()
    expect(screen.getByTestId('image-presets-confirm')).toBeDisabled()
  })

  it('付费欠款 → 按钮置灰并说明欠多少', async () => {
    seed({ credits: -5, freeCredits: 0 })
    render(<ImagePresetsDialog nodeId="img-node" onClose={vi.fn()} />)

    const blocked = await screen.findByTestId('image-presets-cost-blocked')
    expect(blocked.textContent).toBe('付费欠 5 积分，充值后可继续')
    expect(screen.getByTestId('image-presets-confirm')).toBeDisabled()
  })
})

describe('点下去之后：实际扣了多少', () => {
  it('没成功也没关窗时，把这一笔的金额行显示出来', async () => {
    vi.mocked(runImagePreset).mockResolvedValue({
      status: 'failed',
      message: '上游拒了这次生成',
      billing: { amountText: '本次净扣 2 积分', text: '本次净扣 2 积分' },
    })
    const { confirm } = await mountReady()

    await act(async () => {
      fireEvent.click(confirm)
    })

    expect(screen.getByTestId('image-presets-notice').textContent).toBe('上游拒了这次生成')
    expect(screen.getByTestId('image-presets-spend').textContent).toBe('本次净扣 2 积分')
  })
})

describe('连点防护', () => {
  it('请求进行中按钮禁用，同一批事件里连点三次只提交一次', async () => {
    let release: (value: PresetRunResult) => void = () => undefined
    vi.mocked(runImagePreset).mockReturnValue(new Promise<PresetRunResult>((resolve) => {
      release = resolve
    }))
    const { confirm } = await mountReady()

    // 三次点击中间不给 React 重新渲染的机会：只有 ref 锁能挡住后两次
    await act(async () => {
      fireEvent.click(confirm)
      fireEvent.click(confirm)
      fireEvent.click(confirm)
    })

    expect(runImagePreset).toHaveBeenCalledTimes(1)
    expect(confirm).toBeDisabled()

    await act(async () => {
      release({ status: 'failed', message: '未受理' })
    })
    await waitFor(() => expect(confirm).not.toBeDisabled())
    expect(runImagePreset).toHaveBeenCalledTimes(1)
  })
})
