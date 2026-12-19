/**
 * 拍摄参数（多角度 / 打光 / 全景）执行编排测试。
 *
 * 与 imageInpaintRun 的分工：这里**没有**蒙版与本地合成，验的是「新节点 + 参考图 + 英文提示词
 * 原样透传」这条链，以及余额闸和落库失败的回滚——后者错了会在画布上留一个永远生成不了的壳。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError,
  generate,
  getTask,
  type FreeWalletDto,
  type ModelDto,
  type TaskBillingDto,
  type TaskDto,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'
import { useTaskStore } from '@/task/store'

import { getNodeFailure, resetNodeFailures } from '../nodeFailure'
import { runImagePreset, type PresetRunInput } from './imagePresetsRun'

vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  generate: vi.fn(),
  getTask: vi.fn(),
}))

vi.mock('@/store/identity', async (original) => ({
  ...(await original<typeof import('@/store/identity')>()),
  currentIdentity: () => ({
    server: localStorage.getItem('huabu_server') ?? 'http://test:8000',
    userId: 'user-a',
  }),
}))

const IMAGE_MODEL: ModelDto = {
  id: 'img-cheap', provider: 'mock', display_name: '图片', kind: 'image',
  credit_rate: 1, supports_reference: true,
}

const sourceImage: CanvasNode = {
  id: 'img-node',
  type: 'image',
  position: { x: 100, y: 200 },
  data: { kind: 'image', title: '原图', status: 'succeeded', assetId: 'asset-source', modelId: 'img-cheap' },
}

const nodes = () => useCanvasStore.getState().nodes
const newNodes = () => nodes().filter((node) => node.id !== 'img-node')

function seedCanvas(models: ModelDto[] = [IMAGE_MODEL]) {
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
    models,
    modelsLoaded: true,
    credits: 20,
    freeCredits: 0,
    connectionNotice: '',
  })
  useCanvasStore.getState().beginSession()
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project-1' })
}

const PROMPT = 'Output a 720-degree full spherical panorama with a strict 2:1 aspect ratio.'

const input = (overrides: Partial<PresetRunInput> = {}): PresetRunInput => ({
  nodeId: 'img-node',
  title: '全景 720°',
  prompt: PROMPT,
  modelId: 'img-cheap',
  size: '2048x1024',
  ...overrides,
})

const settledTask = (patch: Partial<TaskDto> = {}): TaskDto => ({
  id: 'task-1',
  status: 'succeeded',
  error_code: null,
  error_message: null,
  asset_id: 'asset-preset',
  credit_cost: 1,
  ...patch,
})

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  resetNodeFailures()
  seedCanvas()
  vi.mocked(generate).mockReset().mockResolvedValue({
    task_id: 'task-1', credit_cost: 1, credits_left: 19, free_credits_left: 0,
  })
  vi.mocked(getTask).mockReset().mockResolvedValue(settledTask())
  vi.spyOn(useCanvasStore.getState(), 'flushSave').mockResolvedValue(undefined)
})

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('余额闸与上下文：不通过就不发请求', () => {
  it('源节点当前不可用 → rejected，generate 零调用', async () => {
    useCanvasStore.setState({
      nodes: [{ ...sourceImage, data: { ...sourceImage.data, status: 'running', taskId: 't-busy' } }],
    })

    const result = await runImagePreset(input())

    expect(result).toMatchObject({ status: 'rejected' })
    expect(generate).not.toHaveBeenCalled()
    expect(newNodes()).toHaveLength(0)
  })

  it('模型目录里找不到 → rejected，零调用零新节点', async () => {
    seedCanvas([])

    const result = await runImagePreset(input())

    expect(result.message).toContain('模型目录里找不到')
    expect(generate).not.toHaveBeenCalled()
    expect(newNodes()).toHaveLength(0)
  })
})

describe('正常路径', () => {
  it('在原图右侧建新节点、英文提示词原样透传、终态写回产物', async () => {
    const result = await runImagePreset(input())

    expect(result).toMatchObject({ status: 'succeeded', assetId: 'asset-preset' })

    const created = newNodes()[0]!
    expect(created.type).toBe('image')
    expect(created.position).toEqual({ x: 460, y: 200 })
    expect(created.data.title).toBe('全景 720°')
    expect(created.data.prompt).toBe(PROMPT)
    expect(created.data.refAssetIds).toEqual(['asset-source'])
    expect(created.data.status).toBe('succeeded')
    expect(created.data.assetId).toBe('asset-preset')
    expect(created.data.taskId).toBeUndefined()
  })

  it('generate 收到新节点 id、模型、参考图与构建器算出的尺寸', async () => {
    await runImagePreset(input({ size: '1024x576' }))

    const call = vi.mocked(generate).mock.calls[0]!
    expect(call[0]).toBe(newNodes()[0]!.id)
    expect(call[1]).toBe('img-cheap')
    expect(call[2]).toBe(PROMPT)
    expect(call[3]).toEqual(['asset-source'])
    expect(call[4]).toBe('1024x576')
  })

  it('原节点一个字段都没动，余额按回执覆盖', async () => {
    await runImagePreset(input())

    expect(nodes().find((node) => node.id === 'img-node')).toEqual(sourceImage)
    expect(useCanvasStore.getState().credits).toBe(19)
  })
})

describe('落库失败与竞态：回滚新节点', () => {
  it('落库失败 → rejected，并把刚建的壳节点收掉', async () => {
    vi.spyOn(useCanvasStore.getState(), 'flushSave').mockRejectedValue(new ApiError('save', '保存失败', 500))

    const result = await runImagePreset(input())

    expect(result).toMatchObject({ status: 'rejected' })
    expect(result.message).toContain('保存失败')
    expect(generate).not.toHaveBeenCalled()
    expect(newNodes()).toHaveLength(0)
  })

  it('落库期间画布被切走 → rejected，零提交且不留壳节点', async () => {
    vi.spyOn(useCanvasStore.getState(), 'flushSave').mockImplementation(async () => {
      useProjectStore.setState({ canvasId: 'canvas-2' })
    })

    const result = await runImagePreset(input())

    expect(result).toMatchObject({ status: 'rejected' })
    expect(result.message).toContain('画布或身份已经变了')
    expect(generate).not.toHaveBeenCalled()
    expect(newNodes()).toHaveLength(0)
  })

  it('提交生成后节点被删 → aborted，不再轮询', async () => {
    vi.mocked(generate).mockImplementation(async (nodeId: string) => {
      useCanvasStore.getState().deleteNodes([nodeId])
      return { task_id: 'task-1', credit_cost: 1, credits_left: 19, free_credits_left: 0 }
    })

    const result = await runImagePreset(input())

    expect(result).toMatchObject({ status: 'aborted' })
    expect(result.message).toContain('结果不会写回画布')
    expect(getTask).not.toHaveBeenCalled()
  })

  it('轮询期间画布被切 → aborted，不回写产物', async () => {
    vi.mocked(getTask).mockImplementation(async () => {
      useProjectStore.setState({ canvasId: 'canvas-2' })
      return settledTask()
    })

    const result = await runImagePreset(input())

    expect(result).toMatchObject({ status: 'aborted' })
    expect(newNodes()[0]!.data.assetId).toBeUndefined()
  })
})

describe('失败与超时', () => {
  it('提交被服务端明确拒绝（4xx）→ failed，节点标 failed 并说明未扣费', async () => {
    vi.mocked(generate).mockRejectedValue(new ApiError('no_credit', '余额不足', 402))

    const result = await runImagePreset(input())

    expect(result).toMatchObject({ status: 'failed' })
    expect(result.message).toContain('未扣费')
    expect(newNodes()[0]!.data.status).toBe('failed')
    // 弹窗关掉之后，原因只剩节点上这一处
    expect(getNodeFailure(newNodes()[0]!.id)?.reason).toContain('余额不足')
  })

  it('上游终态 failed → failed，节点不留 taskId', async () => {
    vi.mocked(getTask).mockResolvedValue(settledTask({
      status: 'failed', asset_id: null, error_message: '内容审核未通过',
    }))

    const result = await runImagePreset(input())

    expect(result).toMatchObject({ status: 'failed' })
    expect(newNodes()[0]!.data.status).toBe('failed')
    expect(newNodes()[0]!.data.taskId).toBeUndefined()
    // 上游原文"内容审核未通过"认不出 → 原样留在节点上（不编原因、不吞信息）
    expect(getNodeFailure(newNodes()[0]!.id)?.reason).toBe('内容审核未通过')
  })

  it('等太久 → timeout，节点留在 queued', async () => {
    vi.mocked(getTask).mockResolvedValue(settledTask({ status: 'running', asset_id: null }))

    const result = await runImagePreset(input(), { pollMs: 0, timeoutMs: 0 })

    expect(result).toMatchObject({ status: 'timeout' })
    expect(newNodes()[0]!.data.status).toBe('queued')
  })

  it('窗口关闭 → aborted，任务继续在后台跑', async () => {
    vi.mocked(getTask).mockResolvedValue(settledTask({ status: 'running', asset_id: null }))

    const result = await runImagePreset(input(), { pollMs: 0, timeoutMs: 1000, isCancelled: () => true })

    expect(result).toMatchObject({ status: 'aborted' })
    expect(result.message).toContain('窗口已关闭')
  })
})

/* ------------------------------------------------------------------ 轮询异常走向 */

/**
 * `waitForTask` 里那个注释型空 catch 的确切走向，这里锁死两条：
 * 异常**只吃掉当轮**（下一轮继续读，绝不中断也不冒充成功），且轮询**有界**
 * （到 `timeoutMs` 必返回 timeout，不会因为一直抛错就永远转圈）。
 */
describe('轮询读结果抛异常：不中断、不冒充成功、不无界轮询', () => {
  it('第一轮抛错、第二轮拿到 succeeded → 照常成功并回写产物', async () => {
    vi.mocked(getTask)
      .mockRejectedValueOnce(new Error('网络抖动'))
      .mockResolvedValue(settledTask())

    const result = await runImagePreset(input(), { pollMs: 0, timeoutMs: 5000 })

    expect(result).toMatchObject({ status: 'succeeded' })
    expect(vi.mocked(getTask)).toHaveBeenCalledTimes(2)
    expect(newNodes()[0]!.data.assetId).toBe('asset-preset')
  })

  it('一直抛错 → 到 deadline 返回 timeout，节点留 queued 且没有任何产物', async () => {
    vi.mocked(getTask).mockRejectedValue(new Error('服务端 502'))

    const result = await runImagePreset(input(), { pollMs: 0, timeoutMs: 0 })

    expect(result).toMatchObject({ status: 'timeout' })
    expect(result.message).toContain('等太久了')
    expect(vi.mocked(getTask)).toHaveBeenCalledTimes(1)
    expect(newNodes()[0]!.data.status).toBe('queued')
    expect(newNodes()[0]!.data.assetId).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ 积分可见性 */

/** 免费图片模型：一次 4 免费积分，用完按 ceil(4/2)=2 付费积分兜底 */
const FREE_MODEL: ModelDto = {
  id: 'img-free', provider: 'mock', display_name: '免费图片', kind: 'image',
  credit_rate: 0, supports_reference: true, is_free: true, free_credit_rate: 4,
}

/** 免费通道窗口：`window_open` 由服务端给，客户端不能自己猜 */
const freeWalletOf = (windowOpen: boolean): FreeWalletDto => ({
  balance: 0,
  daily_grant: 40,
  day: '2026-11-15',
  timezone: 'Asia/Shanghai',
  window_open: windowOpen,
  grant_at: '2026-11-15T07:00:00+08:00',
  expires_at: '2026-11-16T00:00:00+08:00',
})

const billingOf = (patch: Partial<TaskBillingDto> = {}): TaskBillingDto => ({
  version: 1,
  mode: 'fixed',
  settlement: 'fixed',
  prepaid: 1,
  actual: 1,
  charged: 1,
  uncollected: 0,
  refunded: 0,
  extra_charged: 0,
  input_tokens: null,
  output_tokens: null,
  warning: null,
  ...patch,
})

/** 把钱包与免费通道窗口塞进 store（`windowOpen` 传 `null` 表示服务端没说） */
function seedWallet(patch: { credits: number; freeCredits: number; windowOpen: boolean | null }) {
  useCanvasStore.setState({
    credits: patch.credits,
    freeCredits: patch.freeCredits,
    freeWallet: patch.windowOpen === null ? null : freeWalletOf(patch.windowOpen),
  })
}

const taskNotices = () => useTaskStore.getState().notices

describe('积分可见性：点下去之前算得出，点完之后看得见', () => {
  beforeEach(() => {
    useTaskStore.setState({ notices: [], drawerOpen: false, activeId: null })
  })

  it('免费额度还没发放（窗口未开）→ rejected，说出开放时间，零请求', async () => {
    seedCanvas([FREE_MODEL])
    seedWallet({ credits: 20, freeCredits: 0, windowOpen: false })

    const result = await runImagePreset(input({ modelId: 'img-free' }))

    expect(result.status).toBe('rejected')
    expect(result.message).toBe('免费通道每天 07:00 发放，当前未到开放时间：本次需要 4，剩余 0')
    expect(generate).not.toHaveBeenCalled()
    expect(newNodes()).toHaveLength(0)
  })

  it('同一个钱包、窗口已开 → 按半价兜底放行，结果与节点都标出兜底', async () => {
    seedCanvas([FREE_MODEL])
    seedWallet({ credits: 20, freeCredits: 0, windowOpen: true })
    vi.mocked(generate).mockResolvedValue({
      task_id: 'task-1', credit_cost: 2, credits_left: 18, free_credits_left: 0,
    })

    const result = await runImagePreset(input({ modelId: 'img-free' }))

    expect(result.status).toBe('succeeded')
    expect(result.estimate?.channel).toBe('fallback')
    expect(result.estimate?.totalCredits).toBe(2)
    expect(result.estimate?.notice).toBe('免费额度已用完：本次将按 2 付费积分半价兜底（原免费 4）')
    // 半价兜底时服务端不产 warning，只能客户端自己补一条，扣费那一刻就能看见
    expect(result.billing?.text).toBe(
      '免费额度已用完，本次按 2 付费积分半价兜底；实际扣 2 付费积分',
    )
    expect(newNodes()[0]!.data.billingWarning).toBe('免费额度已用完：这一张走了半价兜底，扣 2 付费积分')
  })

  it('服务端也发了 warning：同一句只说一遍，客户端不再重复前提', async () => {
    seedCanvas([FREE_MODEL])
    seedWallet({ credits: 20, freeCredits: 0, windowOpen: true })
    vi.mocked(generate).mockResolvedValue({
      task_id: 'task-1', credit_cost: 2, credits_left: 18, free_credits_left: 0,
    })
    vi.mocked(getTask).mockResolvedValue(settledTask({
      billing: billingOf({ charged: 2, warning: '免费额度已用完，本次按 2 付费积分半价兜底' }),
    }))

    const result = await runImagePreset(input({ modelId: 'img-free' }))

    expect(result.billing?.text).toBe('免费额度已用完，本次按 2 付费积分半价兜底')
    // 前提只能出现一次：服务端说了，客户端就不再说
    expect(result.billing?.text.split('免费额度已用完')).toHaveLength(2)
    expect(taskNotices()[0]!.billingWarning).toBe('免费额度已用完，本次按 2 付费积分半价兜底')
  })

  it('付费模型正常路径：预估与预扣一致，不弹任何提醒', async () => {
    const result = await runImagePreset(input())

    expect(result.estimate?.channel).toBe('paid')
    expect(result.estimate?.totalCredits).toBe(1)
    expect(result.estimate?.notice).toBeUndefined()
    expect(result.billing?.text).toBe('本次预扣 1 付费积分')
    // 不该提示的不能提示
    expect(newNodes()[0]!.data.billingWarning).toBeUndefined()
  })

  it('结算回了净扣 → 通知里写净扣，不写预扣', async () => {
    vi.mocked(getTask).mockResolvedValue(settledTask({ billing: billingOf({ charged: 1, refunded: 0 }) }))

    const result = await runImagePreset(input())

    expect(result.billing?.text).toBe('本次净扣 1 积分')
    expect(taskNotices()).toHaveLength(1)
    expect(taskNotices()[0]!.id).toBe('task-1')
    expect(taskNotices()[0]!.status).toBe('succeeded')
    expect(taskNotices()[0]!.billingWarning).toBe('本次净扣 1 积分')
  })

  it('提交成功就挂一条通知，标题用模型显示名', async () => {
    await runImagePreset(input())

    expect(taskNotices()[0]!.nodeTitle).toBe('全景 720°')
    expect(taskNotices()[0]!.modelId).toBe('图片')
  })

  it('等太久 → 通知撤掉（不留"请稍候"骗人），结果仍报出已预扣金额', async () => {
    vi.mocked(getTask).mockResolvedValue(settledTask({ status: 'running', asset_id: null }))

    const result = await runImagePreset(input(), { pollMs: 0, timeoutMs: 0 })

    expect(result.status).toBe('timeout')
    expect(taskNotices()).toHaveLength(0)
    expect(result.billing?.text).toBe('本次预扣 1 付费积分')
  })

  it('窗口关闭（取消）→ 通知也撤掉，但金额照样报出来', async () => {
    vi.mocked(getTask).mockResolvedValue(settledTask({ status: 'running', asset_id: null }))

    const result = await runImagePreset(input(), { pollMs: 0, timeoutMs: 1000, isCancelled: () => true })

    expect(result.status).toBe('aborted')
    expect(taskNotices()).toHaveLength(0)
    expect(result.billing?.text).toBe('本次预扣 1 付费积分')
  })

  it('上游终态 failed → 界面派生译文，通知只保存服务端原文', async () => {
    vi.mocked(getTask).mockResolvedValue(settledTask({
      status: 'failed', asset_id: null, error_message: 'rate limit exceeded',
    }))

    const result = await runImagePreset(input())

    expect(result.message).toBe('请求太频繁，稍等片刻再试')
    expect(taskNotices()[0]!.status).toBe('failed')
    expect(taskNotices()[0]!.errorMessage).toBe('rate limit exceeded')
  })
})
