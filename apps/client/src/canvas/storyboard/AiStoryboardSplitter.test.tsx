import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError,
  listModels,
  refreshBalances,
  splitStoryboard,
  type ModelDto,
} from '@/api/client'
import { canvasBinding, useCanvasStore, type CanvasBinding } from '@/store/canvas'

import { AiStoryboardSplitter } from './AiStoryboardSplitter'
import { optionValues, pickOption, selectValue } from '@/test/selectHelpers'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listModels: vi.fn(),
  refreshBalances: vi.fn(),
  splitStoryboard: vi.fn(),
}))

let identity = { server: 'http://test:8000', userId: 'user-a' }
vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: vi.fn(() => identity),
}))

const textModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  uid: 'uid-txt',
  id: 'txt-1',
  provider: 'p1',
  provider_name: '供应商甲',
  display_name: '文本模型',
  kind: 'text',
  credit_rate: 8,
  supports_reference: false,
  cost_unit: 'per_1m_token',
  is_free: false,
  ...patch,
})

const splitResponse = (patch: Record<string, unknown> = {}) => ({
  shots: [
    { title: '雨夜巷口', prompt: '她停下脚步把伞收起来', motion: '镜头推进' },
    { title: '伞下的对视', prompt: '他抬头看她', motion: '' },
  ],
  wallet: 'paid',
  paid_credits_left: 92,
  free_credits_left: 30,
  credit_cost: 8,
  billing: null,
  ...patch,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

type Props = Parameters<typeof AiStoryboardSplitter>[0]

let onBusy: ReturnType<typeof vi.fn>
let onResult: ReturnType<typeof vi.fn>
let onCatalogUpdate: ReturnType<typeof vi.fn>
let binding: CanvasBinding

function mount(patch: Partial<Props> = {}) {
  const props: Props = {
    script: '雨夜的巷口停留\n她收起伞',
    context: '民国巷口，胶片颗粒',
    models: [textModel()],
    catalogLoading: false,
    catalogError: '',
    frozen: false,
    edited: false,
    binding,
    onBusy,
    onResult,
    onCatalogUpdate,
    ...patch,
  }
  return render(<AiStoryboardSplitter {...props} />)
}

const runButton = () => screen.getByTestId('storyboard-ai-run')
const modelSelect = () => screen.getByTestId('storyboard-ai-model')

async function pickModel(value = 'uid-txt') {
  await waitFor(() => expect(modelSelect()).not.toBeDisabled())
  pickOption(modelSelect(), value)
}

beforeEach(() => {
  identity = { server: 'http://test:8000', userId: 'user-a' }
  localStorage.setItem('huabu_token', 'token-a')
  onBusy = vi.fn()
  onResult = vi.fn()
  onCatalogUpdate = vi.fn()
  useCanvasStore.setState({
    nodes: [], edges: [], groups: [], canvasId: 'canvas-1', dirty: false,
    models: [], modelsLoaded: true, credits: 100, freeCredits: 40,
  })
  binding = canvasBinding() as CanvasBinding
  expect(binding).not.toBeNull()
  vi.mocked(listModels).mockReset().mockResolvedValue([textModel()])
  vi.mocked(splitStoryboard).mockReset().mockResolvedValue(splitResponse())
  vi.mocked(refreshBalances).mockReset().mockResolvedValue(null)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('显式选择文本模型 + 费用/钱包闸门', () => {
  it('默认不选任何模型，点了也不会发请求', async () => {
    mount()
    await waitFor(() => expect(modelSelect()).not.toBeDisabled())
    expect(selectValue('storyboard-ai-model')).toBe('')
    expect(runButton()).toBeDisabled()
    fireEvent.click(runButton())
    expect(splitStoryboard).not.toHaveBeenCalled()
  })

  it('只列 text 模型，价格按按量口径说明，缺口两个钱包分开显示', async () => {
    mount({
      models: [
        textModel(),
        textModel({ uid: 'uid-img', id: 'img', kind: 'image' }),
        textModel({ uid: 'uid-free', id: 'free', is_free: true, free_credit_rate: 2, credit_rate: 0 }),
      ],
    })
    await waitFor(() => expect(modelSelect()).not.toBeDisabled())
    expect(optionValues('storyboard-ai-model')).toEqual(['', 'uid-txt', 'uid-free'])

    await pickModel('uid-txt')
    expect(screen.getByTestId('storyboard-ai-price')).toHaveTextContent('预扣 8 付费积分')
    expect(screen.getByTestId('storyboard-ai-price')).toHaveTextContent('按实际用量结算')
    expect(runButton()).not.toBeDisabled()

    // 免费模型：免费额度不足时按半价转付费兜底（服务端同规则），可运行并提示
    act(() => { useCanvasStore.setState({ freeCredits: 1 }) })
    await pickModel('uid-free')
    expect(screen.getByTestId('storyboard-ai-gate')).toHaveTextContent('半价兜底')
    expect(runButton()).not.toBeDisabled()
    // 付费余额连兜底都不够时才拦
    act(() => { useCanvasStore.setState({ credits: 0 }) })
    expect(screen.getByTestId('storyboard-ai-gate')).toHaveTextContent('不够兜底')
    expect(runButton()).toBeDisabled()
  })

  it('付费欠款时按欠款文案拦住付费模型（免费模型不受影响）', async () => {
    act(() => { useCanvasStore.setState({ credits: -15, freeCredits: 40 }) })
    mount()
    await pickModel('uid-txt')
    expect(screen.getByTestId('storyboard-ai-gate')).toHaveTextContent('付费欠 15')
    expect(runButton()).toBeDisabled()

    cleanup()
    mount({
      models: [textModel({ uid: 'uid-free', id: 'free', is_free: true, free_credit_rate: 1, credit_rate: 0 })],
    })
    await pickModel('uid-free')
    expect(screen.queryByTestId('storyboard-ai-gate')).not.toBeInTheDocument()
    expect(runButton()).not.toBeDisabled()
  })
})

describe('调用流程：确认、只发一次、成功回填', () => {
  it('没有编辑时直接调用所选文本模型，成功只回卡片并刷新余额', async () => {
    mount()
    await pickModel()
    fireEvent.click(runButton())

    await waitFor(() => expect(onResult).toHaveBeenCalledTimes(1))
    expect(splitStoryboard).toHaveBeenCalledTimes(1)
    expect(splitStoryboard).toHaveBeenCalledWith({
      script: '雨夜的巷口停留\n她收起伞',
      context: '民国巷口，胶片颗粒',
      model_id: 'uid-txt',
    })
    const shots = onResult.mock.calls[0][0]
    expect(shots.map((shot: { title: string }) => shot.title)).toEqual(['雨夜巷口', '伞下的对视'])
    expect(shots[0].id).toMatch(/^shot-/)

    expect(screen.getByTestId('storyboard-ai-notice')).toHaveTextContent('请检查再插入')
    expect(useCanvasStore.getState().credits).toBe(92)
    expect(useCanvasStore.getState().freeCredits).toBe(30)
    expect(refreshBalances).toHaveBeenCalled()
    expect(onBusy).toHaveBeenNthCalledWith(1, true)
    expect(onBusy).toHaveBeenLastCalledWith(false)
    // 不碰画布
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })

  it('镜头里已有编辑：先在本区域内确认，取消不请求、不扣费', async () => {
    mount({ edited: true })
    await pickModel()
    fireEvent.click(runButton())

    expect(screen.getByTestId('storyboard-ai-confirm')).toBeInTheDocument()
    expect(screen.getByTestId('storyboard-ai-confirm')).toHaveTextContent('替换')
    expect(onBusy).toHaveBeenCalledWith(true)
    fireEvent.click(screen.getByTestId('storyboard-ai-confirm-cancel'))

    expect(screen.queryByTestId('storyboard-ai-confirm')).not.toBeInTheDocument()
    expect(splitStoryboard).not.toHaveBeenCalled()
    expect(onBusy).toHaveBeenLastCalledWith(false)
    expect(onResult).not.toHaveBeenCalled()

    fireEvent.click(runButton())
    fireEvent.click(screen.getByTestId('storyboard-ai-confirm-apply'))
    await waitFor(() => expect(onResult).toHaveBeenCalledTimes(1))
    expect(splitStoryboard).toHaveBeenCalledTimes(1)
  })

  it('整批替换确认聚焦取消并圈定 Tab，Esc 只取消确认且不请求', async () => {
    mount({ edited: true })
    await pickModel()
    const run = runButton()
    run.focus()
    fireEvent.click(run)

    const cancel = screen.getByTestId('storyboard-ai-confirm-cancel')
    const apply = screen.getByTestId('storyboard-ai-confirm-apply')
    expect(cancel).toHaveFocus()
    fireEvent.keyDown(cancel, { key: 'Tab' })
    expect(apply).toHaveFocus()
    fireEvent.keyDown(apply, { key: 'Tab', shiftKey: true })
    expect(cancel).toHaveFocus()
    fireEvent.keyDown(apply, { key: 'Escape' })

    expect(screen.queryByTestId('storyboard-ai-confirm')).not.toBeInTheDocument()
    expect(splitStoryboard).not.toHaveBeenCalled()
    expect(onResult).not.toHaveBeenCalled()
    expect(run).toHaveFocus()
  })

  it('双击只发出一次收费请求', async () => {
    const pending = deferred<ReturnType<typeof splitResponse>>()
    vi.mocked(splitStoryboard).mockReturnValue(pending.promise as never)
    mount()
    await pickModel()
    fireEvent.click(runButton())
    fireEvent.click(runButton())
    pending.resolve(splitResponse())
    await waitFor(() => expect(onResult).toHaveBeenCalledTimes(1))
    expect(splitStoryboard).toHaveBeenCalledTimes(1)
  })

  it('调用中禁用本区域控件；父窗口冻结时也不能发起', async () => {
    const pending = deferred<ReturnType<typeof splitResponse>>()
    vi.mocked(splitStoryboard).mockReturnValue(pending.promise as never)
    mount()
    await pickModel()
    fireEvent.click(runButton())
    await waitFor(() => expect(modelSelect()).toBeDisabled())
    expect(runButton()).toBeDisabled()

    pending.resolve(splitResponse())
    await waitFor(() => expect(onResult).toHaveBeenCalledTimes(1))
    cleanup()

    mount({ frozen: true })
    await waitFor(() => expect(modelSelect()).toBeDisabled())
    expect(runButton()).toBeDisabled()
  })
})

describe('收费前重读目录：精确 uid、不换通道', () => {
  it('同 id 但 uid 换了（下架/换通道）就拦下，不发请求', async () => {
    mount()
    await pickModel()
    vi.mocked(listModels).mockResolvedValue([textModel({ uid: 'uid-other', id: 'txt-1' })])
    fireEvent.click(runButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-error')).toHaveTextContent('已下架'))
    expect(splitStoryboard).not.toHaveBeenCalled()
    expect(onResult).not.toHaveBeenCalled()
  })

  it('目录里该 uid 已改成图片模型：拦下且不请求', async () => {
    mount()
    await pickModel()
    vi.mocked(listModels).mockResolvedValue([textModel({ kind: 'image' })])
    fireEvent.click(runButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-error')).toHaveTextContent('文本模型'))
    expect(splitStoryboard).not.toHaveBeenCalled()
  })

  it('目录读取失败：给出可读原因，不请求、不扣费', async () => {
    mount()
    await pickModel()
    vi.mocked(listModels).mockRejectedValue(new Error('boom'))
    fireEvent.click(runButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-error')).toHaveTextContent('模型目录'))
    expect(splitStoryboard).not.toHaveBeenCalled()
  })

  it('脚本为空或超长时不发请求（本地就不该扣费）', async () => {
    mount({ script: '   ' })
    await pickModel()
    expect(runButton()).toBeDisabled()
    fireEvent.click(runButton())
    pickOption(modelSelect(), 'uid-txt')
    expect(splitStoryboard).not.toHaveBeenCalled()

    cleanup()
    mount({ script: '甲'.repeat(6001) })
    await waitFor(() => expect(modelSelect()).not.toBeDisabled())
    expect(runButton()).toBeDisabled()
    fireEvent.click(runButton())
    expect(splitStoryboard).not.toHaveBeenCalled()
  })
})

describe('收费前核对用户看到的价格：变了就先停、等用户再点一次', () => {
  const freeModel = (patch: Partial<ModelDto> = {}): ModelDto =>
    textModel({ is_free: true, free_credit_rate: 1, credit_rate: 0, ...patch })

  it('同 uid 从免费变付费：首轮零请求，发布最新目录并要求再次点击', async () => {
    mount({ models: [freeModel()] })
    await pickModel()
    expect(screen.getByTestId('storyboard-ai-price')).toHaveTextContent('免费积分/次')

    const fresh = [textModel({ credit_rate: 8 })]
    vi.mocked(listModels).mockResolvedValue(fresh)
    fireEvent.click(runButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-error')).toHaveTextContent('再次点击'))
    expect(screen.getByTestId('storyboard-ai-error')).toHaveTextContent('通道')
    expect(splitStoryboard).not.toHaveBeenCalled()
    expect(onCatalogUpdate).toHaveBeenCalledTimes(1)
    expect(onCatalogUpdate).toHaveBeenCalledWith(fresh)
    expect(onResult).not.toHaveBeenCalled()

    // 用户核对后**再次显式点击**才真的调用（这次展示与目录一致）
    fireEvent.click(runButton())
    await waitFor(() => expect(onResult).toHaveBeenCalledTimes(1))
    expect(splitStoryboard).toHaveBeenCalledTimes(1)
  })

  it('同 uid 付费涨价：首轮零请求，再点一次才调用', async () => {
    mount()
    await pickModel()
    expect(screen.getByTestId('storyboard-ai-price')).toHaveTextContent('预扣 8 付费积分')

    vi.mocked(listModels).mockResolvedValue([textModel({ credit_rate: 20 })])
    fireEvent.click(runButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-error')).toHaveTextContent('费用'))
    expect(splitStoryboard).not.toHaveBeenCalled()
    expect(onCatalogUpdate).toHaveBeenCalled()

    fireEvent.click(runButton())
    await waitFor(() => expect(splitStoryboard).toHaveBeenCalledTimes(1))
  })

  it('计价单位从按量改成按次也算变化：不能沿用旧文案直接收费', async () => {
    mount()
    await pickModel()
    vi.mocked(listModels).mockResolvedValue([textModel({ cost_unit: 'per_call' })])
    fireEvent.click(runButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-error')).toHaveTextContent('已变化'))
    expect(splitStoryboard).not.toHaveBeenCalled()
  })

  it('模型下架：发布最新目录、清空无效选择，不发请求', async () => {
    mount()
    await pickModel()
    const fresh = [textModel({ uid: 'uid-other', id: 'other' })]
    vi.mocked(listModels).mockResolvedValue(fresh)
    fireEvent.click(runButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-error')).toHaveTextContent('已下架'))
    expect(splitStoryboard).not.toHaveBeenCalled()
    expect(onCatalogUpdate).toHaveBeenCalledWith(fresh)
    await waitFor(() => expect(selectValue('storyboard-ai-model')).toBe(''))
  })

  it('种类从文本变成图片：清空选择并发布最新目录', async () => {
    mount()
    await pickModel()
    const fresh = [textModel({ kind: 'image' })]
    vi.mocked(listModels).mockResolvedValue(fresh)
    fireEvent.click(runButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-error')).toHaveTextContent('文本模型'))
    expect(splitStoryboard).not.toHaveBeenCalled()
    expect(onCatalogUpdate).toHaveBeenCalledWith(fresh)
  })
})

describe('失败与迟到：不部分回填、不写错钱包、不自动重试', () => {
  it('服务端返回 502：显示服务端原因，保留输入，不自动重试', async () => {
    vi.mocked(splitStoryboard).mockRejectedValue(
      new ApiError('invalid_json', '模型没有按约定返回镜头 JSON，本次调用未计费', 502),
    )
    mount()
    await pickModel()
    fireEvent.click(runButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-error')).toHaveTextContent('未计费'))
    expect(splitStoryboard).toHaveBeenCalledTimes(1)
    expect(onResult).not.toHaveBeenCalled()
    expect(selectValue('storyboard-ai-model')).toBe('uid-txt')
    // 失败也要按身份刷新一次余额（可能刚发生退款）
    expect(refreshBalances).toHaveBeenCalled()
    expect(useCanvasStore.getState().credits).toBe(100)
  })

  it('响应字段越界：整批拒绝，不把坏条塞进镜头', async () => {
    vi.mocked(splitStoryboard).mockResolvedValue(
      splitResponse({ shots: [{ title: '好', prompt: '画面', motion: '' }, { title: '', prompt: 'x', motion: '' }] }),
    )
    mount()
    await pickModel()
    fireEvent.click(runButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-error')).toHaveTextContent('未做任何改动'))
    expect(onResult).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().credits).toBe(100)
  })

  it('网络不确定错误：提示可能已发出并刷新余额，不承诺未扣款', async () => {
    vi.mocked(splitStoryboard).mockRejectedValue(new Error('Failed to fetch'))
    mount()
    await pickModel()
    fireEvent.click(runButton())
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-error')).toHaveTextContent('请刷新余额确认'))
    expect(refreshBalances).toHaveBeenCalled()
  })

  it('换账号（A→B→A）后迟到的结果不写镜头、不写余额', async () => {
    const pending = deferred<ReturnType<typeof splitResponse>>()
    vi.mocked(splitStoryboard).mockReturnValue(pending.promise as never)
    mount()
    await pickModel()
    fireEvent.click(runButton())

    act(() => { identity = { server: 'http://test:8000', userId: 'user-b' } })
    pending.resolve(splitResponse())
    await act(async () => { await Promise.resolve() })

    expect(onResult).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().credits).toBe(100)
    expect(useCanvasStore.getState().freeCredits).toBe(40)
  })

  it('token 轮换后迟到的结果同样丢弃', async () => {
    const pending = deferred<ReturnType<typeof splitResponse>>()
    vi.mocked(splitStoryboard).mockReturnValue(pending.promise as never)
    mount()
    await pickModel()
    fireEvent.click(runButton())

    localStorage.setItem('huabu_token', 'token-b')
    pending.resolve(splitResponse())
    await act(async () => { await Promise.resolve() })

    expect(onResult).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().credits).toBe(100)
  })

  it('卸载后迟到的结果不写任何状态', async () => {
    const pending = deferred<ReturnType<typeof splitResponse>>()
    vi.mocked(splitStoryboard).mockReturnValue(pending.promise as never)
    mount()
    await pickModel()
    fireEvent.click(runButton())
    cleanup()
    pending.resolve(splitResponse())
    await act(async () => { await Promise.resolve() })
    expect(onResult).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().credits).toBe(100)
  })
})

describe('迟到结果：镜头作废，但同会话仍刷新全局钱包', () => {
  it('卸载后迟到的成功结果不回填镜头，只用新快照刷新顶栏', async () => {
    const pending = deferred<Record<string, unknown>>()
    vi.mocked(splitStoryboard).mockReturnValue(pending.promise as never)
    mount()
    await pickModel()
    fireEvent.click(runButton())
    // 先确认收费请求真的发出去了，再模拟"窗口已关闭/卸载"
    await waitFor(() => expect(splitStoryboard).toHaveBeenCalledTimes(1))
    cleanup()

    vi.mocked(refreshBalances).mockResolvedValue({
      credits: 555, freeCredits: 12, freeWallet: null,
    })
    pending.resolve(splitResponse())
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(onResult).not.toHaveBeenCalled()
    expect(refreshBalances).toHaveBeenCalled()
    expect(useCanvasStore.getState().credits).toBe(555)
    expect(useCanvasStore.getState().freeCredits).toBe(12)
  })

  it('换账号后迟到的结果不跨账号刷新（顶栏保持原值）', async () => {
    const pending = deferred<Record<string, unknown>>()
    vi.mocked(splitStoryboard).mockReturnValue(pending.promise as never)
    mount()
    await pickModel()
    fireEvent.click(runButton())

    act(() => { identity = { server: 'http://test:8000', userId: 'user-b' } })
    vi.mocked(refreshBalances).mockResolvedValue({ credits: 777, freeCredits: 7, freeWallet: null })
    pending.resolve(splitResponse())
    await act(async () => { await Promise.resolve() })

    expect(onResult).not.toHaveBeenCalled()
    expect(refreshBalances).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().credits).toBe(100)
  })

  it('token 轮换后迟到的结果不刷新（可能是另一个账号的会话）', async () => {
    const pending = deferred<Record<string, unknown>>()
    vi.mocked(splitStoryboard).mockReturnValue(pending.promise as never)
    mount()
    await pickModel()
    fireEvent.click(runButton())

    localStorage.setItem('huabu_token', 'token-b')
    vi.mocked(refreshBalances).mockResolvedValue({ credits: 888, freeCredits: 8, freeWallet: null })
    pending.resolve(splitResponse())
    await act(async () => { await Promise.resolve() })

    expect(refreshBalances).not.toHaveBeenCalled()
    expect(useCanvasStore.getState().credits).toBe(100)
  })
})

describe('界面合同：明确收费与不可取消边界', () => {
  it('区域文案说清"调用收费 / 不发图 / 服务端不能取消"', async () => {
    mount()
    const section = screen.getByTestId('storyboard-ai')
    expect(section).toHaveTextContent('收费')
    expect(section).toHaveTextContent('按所选文本模型的配置收费')
    expect(section).toHaveTextContent('按次或按实际用量结算')
    expect(section).toHaveTextContent('不会生成图片或视频')
    expect(section).toHaveTextContent('无法在服务端取消')
    // 与本地"按空行整理"是两件事
    expect(section).not.toHaveTextContent('按空行整理')
  })

  it('没有文本模型时给出可读原因并禁用', async () => {
    mount({ models: [textModel({ kind: 'image' })] })
    await waitFor(() => expect(screen.getByTestId('storyboard-ai-empty')).toHaveTextContent('文本模型'))
    expect(runButton()).toBeDisabled()
  })

  it('目录加载中显示进度并禁用', async () => {
    mount({ models: null, catalogLoading: true })
    expect(screen.getByTestId('storyboard-ai-empty')).toHaveTextContent('正在读取模型目录')
    expect(runButton()).toBeDisabled()
  })
})
