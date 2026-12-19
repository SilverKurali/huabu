/**
 * 局部重绘的执行编排测试（跑真 store，只 mock 网络面）。
 *
 * 这一层是「三坑」真正落地的地方，所以断言的重点不是渲染而是**钱和像素**：
 * 1. 三项硬校验不过 → `rejected` 且 **一次请求都不发**（uploadImage / generate 零调用）；
 * 2. 每个 await 之后节点被删 / 画布被切 → `aborted`，**放弃回写**；
 * 3. 合成失败要**保住上游生成结果**（别让用户白等一次生成），且 onCleanup 一定跑到。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ApiError,
  fetchAssetBlobData,
  generate,
  getTask,
  uploadImage,
  type FreeWalletDto,
  type ModelDto,
  type TaskBillingDto,
  type TaskDto,
  type UploadResult,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'
import { useTaskStore } from '@/task/store'

import { getNodeFailure, resetNodeFailures } from '../nodeFailure'
import { INPAINT_INSTRUCTION, type InpaintDeps } from './imageInpaint'
import { runInpaint, type InpaintRunInput } from './imageInpaintRun'

vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  generate: vi.fn(),
  getTask: vi.fn(),
  uploadImage: vi.fn(),
  fetchAssetBlobData: vi.fn(),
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
  position: { x: 0, y: 0 },
  data: { kind: 'image', title: '原图', status: 'succeeded', assetId: 'asset-source', modelId: 'img-cheap' },
}

const pngBlob = () => new Blob(['png'], { type: 'image/png' })
const nodes = () => useCanvasStore.getState().nodes
const newNodes = () => nodes().filter((node) => node.id !== 'img-node')

function seedCanvas(initial: CanvasNode[] = [sourceImage], models: ModelDto[] = [IMAGE_MODEL]) {
  useCanvasStore.setState({
    nodes: initial,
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

const DIMS = { width: 1024, height: 1024 }

const input = (overrides: Partial<InpaintRunInput> = {}): InpaintRunInput => ({
  nodeId: 'img-node',
  title: '局部重绘',
  prompt: '把杯子换成蓝色',
  modelId: 'img-cheap',
  guide: pngBlob(),
  mask: pngBlob(),
  sizes: { original: DIMS, mask: DIMS, guide: DIMS },
  ...overrides,
})

/** 假的合成依赖：不做真画布，只保证「合成 → 出 PNG」这条链能走通 */
function composeDeps(fail = false): InpaintDeps {
  const composed = pngBlob()
  return {
    createBitmap: async () => {
      if (fail) throw new Error('位图解码失败')
      return { width: DIMS.width, height: DIMS.height, close: () => undefined }
    },
    createCanvas: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        globalCompositeOperation: 'source-over',
        clearRect: () => undefined,
        drawImage: () => undefined,
        getImageData: () => ({ data: [] as number[] }),
      }),
      toBlob: (callback: (blob: Blob | null) => void) => callback(composed),
    }) as unknown as HTMLCanvasElement,
  }
}

const settledTask = (patch: Partial<TaskDto> = {}): TaskDto => ({
  id: 'task-1',
  status: 'succeeded',
  error_code: null,
  error_message: null,
  asset_id: 'asset-generated',
  credit_cost: 1,
  ...patch,
})

let uploadSeq = 0
const uploadedFiles = () => vi.mocked(uploadImage).mock.calls.map((call) => call[0] as File)

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  resetNodeFailures()
  seedCanvas()
  uploadSeq = 0
  vi.mocked(generate).mockReset().mockResolvedValue({
    task_id: 'task-1', credit_cost: 1, credits_left: 19, free_credits_left: 0,
  })
  vi.mocked(getTask).mockReset().mockResolvedValue(settledTask())
  vi.mocked(fetchAssetBlobData).mockReset().mockResolvedValue({
    blob: pngBlob(), mime: 'image/png', name: 'asset.png',
  })
  vi.mocked(uploadImage).mockReset().mockImplementation(async (): Promise<UploadResult> => {
    uploadSeq += 1
    return {
      asset_id: uploadSeq === 1 ? 'asset-guide' : 'asset-result',
      kind: 'image',
      mime: 'image/png',
      bytes: 3,
      filename: `upload-${uploadSeq}.png`,
    }
  })
  // 落库走真 store 太吵，这里只关心「落库失败要能回滚新节点」这条分支
  vi.spyOn(useCanvasStore.getState(), 'flushSave').mockResolvedValue(undefined)
})

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

/* ---------------------------------------------------------------- 三坑之零请求 */

describe('提交前硬校验：不通过就一次请求都不发', () => {
  it('源节点没有产物（读不出上下文）→ rejected，零上传零生成', async () => {
    seedCanvas([{ ...sourceImage, data: { ...sourceImage.data, assetId: undefined } }])

    const result = await runInpaint(input())

    expect(result.status).toBe('rejected')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(generate).not.toHaveBeenCalled()
  })

  it('蒙版尺寸不一致 → rejected，理由点名两边尺寸，零上传零生成', async () => {
    const result = await runInpaint(input({
      sizes: { original: DIMS, mask: { width: 512, height: 512 }, guide: DIMS },
    }))

    expect(result).toMatchObject({ status: 'rejected' })
    expect(result.message).toContain('蒙版尺寸 512×512 与原图 1024×1024 不一致，已拒绝（不做拉伸）')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(generate).not.toHaveBeenCalled()
  })

  it('引导图尺寸不一致 → 同样拒绝（笔迹会错位）', async () => {
    const result = await runInpaint(input({
      sizes: { original: DIMS, mask: DIMS, guide: { width: 1024, height: 768 } },
    }))

    expect(result.message).toContain('引导图尺寸 1024×768 与原图 1024×1024 不一致')
    expect(uploadImage).not.toHaveBeenCalled()
  })

  it('空蒙版 → rejected，零上传零生成（绝不白花一次钱）', async () => {
    const result = await runInpaint(input({ maskEmpty: true }))

    expect(result).toMatchObject({ status: 'rejected' })
    expect(result.message).toContain('还没有涂抹任何区域')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(generate).not.toHaveBeenCalled()
  })

  it('模型目录里没有这个模型 → rejected', async () => {
    seedCanvas([sourceImage], [])

    const result = await runInpaint(input())

    expect(result).toMatchObject({ status: 'rejected' })
    expect(result.message).toContain('模型目录里找不到')
    expect(generate).not.toHaveBeenCalled()
  })

  it('上传引导图失败 → rejected，且不提交生成', async () => {
    vi.mocked(uploadImage).mockRejectedValueOnce(new ApiError('storage', '磁盘满了', 507))

    const result = await runInpaint(input(), { deps: composeDeps() })

    expect(result).toMatchObject({ status: 'rejected' })
    expect(generate).not.toHaveBeenCalled()
    expect(newNodes()).toHaveLength(0)
  })
})

/* ---------------------------------------------------------------- 正常路径 */

describe('正常路径：两张参考图提交 + 本地合成后回写', () => {
  it('上传标注图 → 建新节点 → 提交生成 → 合成 → 上传合成图 → 写回', async () => {
    const result = await runInpaint(input(), { deps: composeDeps() })

    expect(result).toMatchObject({ status: 'succeeded', assetId: 'asset-result' })
    expect(result.nodeId).toBeTruthy()

    // 两次上传：先标注图，后合成结果
    expect(uploadedFiles().map((file) => file.name)).toEqual(['inpaint-guide.png', 'inpaint-result.png'])

    // 新节点带两张参考图（原图 + 标注图），提示词带固定说明
    const created = newNodes()[0]!
    expect(created.data.refAssetIds).toEqual(['asset-source', 'asset-guide'])
    expect(created.data.prompt?.startsWith(INPAINT_INSTRUCTION)).toBe(true)
    expect(created.data.prompt).toContain('把杯子换成蓝色')
    expect(created.data.status).toBe('succeeded')
    expect(created.data.assetId).toBe('asset-result')
    expect(created.data.taskId).toBeUndefined()

    // 原节点一个字段都没动
    expect(nodes().find((node) => node.id === 'img-node')?.data.assetId).toBe('asset-source')
  })

  it('generate 拿到的是新节点 id、模型、两张参考图、原图口径尺寸', async () => {
    await runInpaint(input(), { deps: composeDeps() })

    const call = vi.mocked(generate).mock.calls[0]!
    const created = newNodes()[0]!
    expect(call[0]).toBe(created.id)
    expect(call[1]).toBe('img-cheap')
    expect(call[2]).toContain(INPAINT_INSTRUCTION)
    expect(call[3]).toEqual(['asset-source', 'asset-guide'])
    expect(call[4]).toBe('1024x1024')
  })

  it('余额按服务端回执覆盖', async () => {
    await runInpaint(input(), { deps: composeDeps() })
    expect(useCanvasStore.getState().credits).toBe(19)
  })
})

/* ---------------------------------------------------------------- 三坑之竞态 */

describe('竞态：每个 await 之后复核，节点没了就放弃回写', () => {
  it('提交生成后节点立刻被删 → aborted（不再轮询、不写回）', async () => {
    vi.mocked(generate).mockImplementation(async (nodeId: string) => {
      useCanvasStore.getState().deleteNodes([nodeId])
      return { task_id: 'task-1', credit_cost: 1, credits_left: 19, free_credits_left: 0 }
    })

    const result = await runInpaint(input(), { deps: composeDeps() })

    expect(result).toMatchObject({ status: 'aborted' })
    expect(result.message).toContain('新节点在提交后被删除')
    expect(getTask).not.toHaveBeenCalled()
  })

  it('轮询拿到终态时画布已被切走 → aborted，不回写 asset', async () => {
    // 注意：排队中的节点在 store 里是「忙」的，deleteNodes 会拦下来（这是另一层保护），
    // 所以轮询期间真正能发生的竞态是切画布/换身份，这里就按这个来测。
    vi.mocked(getTask).mockImplementation(async () => {
      useProjectStore.setState({ canvasId: 'canvas-2' })
      return settledTask()
    })

    const result = await runInpaint(input(), { deps: composeDeps() })

    expect(result).toMatchObject({ status: 'aborted' })
    expect(result.message).toContain('结果没有写回')
    // 合成上传都不该发生
    expect(uploadedFiles()).toHaveLength(1)
  })

  it('画布被切走 → 落库后立刻发现，不提交生成并删掉新节点', async () => {
    vi.mocked(uploadImage).mockImplementation(async (): Promise<UploadResult> => {
      uploadSeq += 1
      // 上传期间用户切了画布
      useProjectStore.setState({ canvasId: 'canvas-2' })
      return { asset_id: 'asset-guide', kind: 'image', mime: 'image/png', bytes: 3, filename: 'g.png' }
    })

    const result = await runInpaint(input(), { deps: composeDeps() })

    expect(result).toMatchObject({ status: 'rejected' })
    expect(result.message).toContain('画布或身份已经变了')
    expect(generate).not.toHaveBeenCalled()
    expect(newNodes()).toHaveLength(0)
  })

  it('窗口关闭（isCancelled）→ aborted，任务仍在后台', async () => {
    vi.mocked(getTask).mockResolvedValue(settledTask({ status: 'running', asset_id: null }))

    const result = await runInpaint(input(), {
      deps: composeDeps(),
      isCancelled: () => true,
      pollMs: 0,
      timeoutMs: 1000,
    })

    expect(result).toMatchObject({ status: 'aborted' })
    expect(result.message).toContain('窗口已关闭')
  })

  it('等太久 → timeout，节点留在 queued 状态', async () => {
    vi.mocked(getTask).mockResolvedValue(settledTask({ status: 'running', asset_id: null }))

    const result = await runInpaint(input(), { deps: composeDeps(), pollMs: 0, timeoutMs: 0 })

    expect(result).toMatchObject({ status: 'timeout' })
    expect(newNodes()[0]!.data.status).toBe('queued')
  })
})

/* ---------------------------------------------------------------- 失败与降级 */

describe('失败路径', () => {
  it('上游终态 failed → failed，并把节点标成 failed', async () => {
    vi.mocked(getTask).mockResolvedValue(settledTask({
      status: 'failed', asset_id: null, error_message: '内容审核未通过',
    }))

    const result = await runInpaint(input(), { deps: composeDeps() })

    expect(result).toMatchObject({ status: 'failed' })
    expect(result.message).not.toContain('局部重绘完成')
    expect(newNodes()[0]!.data.status).toBe('failed')
    expect(newNodes()[0]!.data.taskId).toBeUndefined()
    // 节点上要能看到原因（弹窗关掉之后只剩这里）
    expect(getNodeFailure(newNodes()[0]!.id)?.reason).toBe('内容审核未通过')
  })

  it('服务端明确拒绝（4xx）→ failed，并说明「未扣费」', async () => {
    vi.mocked(generate).mockRejectedValue(new ApiError('bad_request', '参数不合法', 422))

    const result = await runInpaint(input(), { deps: composeDeps() })

    expect(result).toMatchObject({ status: 'failed' })
    expect(result.message).toContain('未扣费')
    expect(newNodes()[0]!.data.status).toBe('failed')
  })

  it('本地合成失败 → failed，但保留上游生成结果（不让用户白等）', async () => {
    const result = await runInpaint(input(), { deps: composeDeps(true) })

    expect(result).toMatchObject({ status: 'failed' })
    expect(result.message).toContain('已保留上游原始生成结果')
    expect(result.message).toContain('位图解码失败')
    const created = newNodes()[0]!
    expect(created.data.assetId).toBe('asset-generated')
    expect(created.data.status).toBe('succeeded')
  })
})

/* ---------------------------------------------------------------- 收尾清理 */

describe('onCleanup：成功、拒绝、失败都要跑到', () => {
  it.each([['成功', 'ok'], ['拒绝', 'reject'], ['失败', 'fail']] as Array<[string, string]>)(
    '%s 路径调用一次',
    async (_label, mode) => {
      const onCleanup = vi.fn()
      const payload = mode === 'reject' ? input({ maskEmpty: true }) : input()
      await runInpaint(payload, { deps: composeDeps(mode === 'fail'), onCleanup })
      expect(onCleanup).toHaveBeenCalledTimes(1)
    },
  )
})

/* ------------------------------------------------------------------ 轮询异常走向 */

/**
 * `waitForTask` 里那个注释型空 catch 的确切走向，这里锁死两条：
 * 异常**只吃掉当轮**（下一轮继续读，绝不中断也不冒充成功），且轮询**有界**
 * （到 `timeoutMs` 必返回 timeout，不会因为一直抛错就永远转圈）。
 */
describe('轮询读结果抛异常：不中断、不冒充成功、不无界轮询', () => {
  it('第一轮抛错、第二轮拿到 succeeded → 照常走完合成并成功', async () => {
    vi.mocked(getTask)
      .mockRejectedValueOnce(new Error('网络抖动'))
      .mockResolvedValue(settledTask())

    const result = await runInpaint(input(), { deps: composeDeps(), pollMs: 0, timeoutMs: 5000 })

    expect(result).toMatchObject({ status: 'succeeded' })
    expect(vi.mocked(getTask)).toHaveBeenCalledTimes(2)
    // 拿到终态后照常本地合成再上传：「合成产物」才是回写进节点的资产
    expect(newNodes()[0]!.data.assetId).toBe('asset-result')
  })

  it('一直抛错 → 到 deadline 返回 timeout，节点留 queued 且没有任何产物', async () => {
    vi.mocked(getTask).mockRejectedValue(new Error('服务端 502'))

    const result = await runInpaint(input(), { deps: composeDeps(), pollMs: 0, timeoutMs: 0 })

    expect(result).toMatchObject({ status: 'timeout' })
    expect(result.message).toContain('等太久了')
    expect(vi.mocked(getTask)).toHaveBeenCalledTimes(1)
    expect(newNodes()[0]!.data.status).toBe('queued')
    expect(newNodes()[0]!.data.assetId).toBeUndefined()
  })
})

/* ---------------------------------------------------------------- 积分可见性 */

/** 免费图片模型：一次 4 免费积分，用完按 ceil(4/2)=2 付费积分兜底 */
const FREE_MODEL: ModelDto = {
  id: 'img-free', provider: 'mock', display_name: '免费图片', kind: 'image',
  credit_rate: 0, supports_reference: true, is_free: true, free_credit_rate: 4,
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

const billingOf = (patch: Partial<TaskBillingDto> = {}): TaskBillingDto => ({
  version: 1, mode: 'fixed', settlement: 'fixed', prepaid: 1, actual: 1, charged: 1,
  uncollected: 0, refunded: 0, extra_charged: 0, input_tokens: null, output_tokens: null, warning: null,
  ...patch,
})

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

  it('免费额度还没发放（窗口未开）→ rejected，零上传零生成', async () => {
    seedCanvas([sourceImage], [FREE_MODEL])
    seedWallet({ credits: 20, freeCredits: 0, windowOpen: false })

    const result = await runInpaint(input({ modelId: 'img-free' }))

    expect(result.status).toBe('rejected')
    expect(result.message).toBe('免费通道每天 07:00 发放，当前未到开放时间：本次需要 4，剩余 0')
    expect(uploadImage).not.toHaveBeenCalled()
    expect(generate).not.toHaveBeenCalled()
  })

  it('同一个钱包、窗口已开 → 按半价兜底放行，结果与节点都标出兜底', async () => {
    seedCanvas([sourceImage], [FREE_MODEL])
    seedWallet({ credits: 20, freeCredits: 0, windowOpen: true })
    vi.mocked(generate).mockResolvedValue({
      task_id: 'task-1', credit_cost: 2, credits_left: 18, free_credits_left: 0,
    })

    const result = await runInpaint(input({ modelId: 'img-free' }), { deps: composeDeps() })

    expect(result.status).toBe('succeeded')
    expect(result.estimate?.channel).toBe('fallback')
    expect(result.estimate?.totalCredits).toBe(2)
    expect(result.estimate?.notice).toBe('免费额度已用完：本次将按 2 付费积分半价兜底（原免费 4）')
    expect(result.billing?.text).toBe(
      '免费额度已用完，本次按 2 付费积分半价兜底；实际扣 2 付费积分',
    )
    expect(newNodes()[0]!.data.billingWarning).toBe('免费额度已用完：这一张走了半价兜底，扣 2 付费积分')
  })

  it('兜底路径上本地合成失败：金额与兜底提醒照样说清楚（别因为失败就不提钱）', async () => {
    seedCanvas([sourceImage], [FREE_MODEL])
    seedWallet({ credits: 20, freeCredits: 0, windowOpen: true })
    vi.mocked(generate).mockResolvedValue({
      task_id: 'task-1', credit_cost: 2, credits_left: 18, free_credits_left: 0,
    })

    const result = await runInpaint(input({ modelId: 'img-free' }), { deps: composeDeps(true) })

    expect(result.status).toBe('failed')
    expect(result.billing?.text).toBe(
      '免费额度已用完，本次按 2 付费积分半价兜底；实际扣 2 付费积分',
    )
    expect(newNodes()[0]!.data.billingWarning).toBe('免费额度已用完：这一张走了半价兜底，扣 2 付费积分')
    expect(taskNotices()[0]!.billingWarning).toBe(
      '免费额度已用完，本次按 2 付费积分半价兜底；实际扣 2 付费积分',
    )
  })

  it('付费模型正常路径：预估与预扣一致，不弹提醒', async () => {
    const result = await runInpaint(input(), { deps: composeDeps() })

    expect(result.estimate?.channel).toBe('paid')
    expect(result.estimate?.totalCredits).toBe(1)
    expect(result.estimate?.notice).toBeUndefined()
    expect(result.billing?.text).toBe('本次预扣 1 付费积分')
    expect(newNodes()[0]!.data.billingWarning).toBeUndefined()
  })

  it('结算回了净扣 → 通知里写净扣（退回也说）', async () => {
    vi.mocked(getTask).mockResolvedValue(settledTask({ billing: billingOf({ charged: 1, refunded: 1 }) }))

    await runInpaint(input(), { deps: composeDeps() })

    expect(taskNotices()).toHaveLength(1)
    expect(taskNotices()[0]!.status).toBe('succeeded')
    expect(taskNotices()[0]!.billingWarning).toBe('本次净扣 1 积分（已退回 1）')
  })

  it('等太久 → 通知撤掉，结果仍报出已预扣金额', async () => {
    vi.mocked(getTask).mockResolvedValue(settledTask({ status: 'running', asset_id: null }))

    const result = await runInpaint(input(), { pollMs: 0, timeoutMs: 0, deps: composeDeps() })

    expect(result.status).toBe('timeout')
    expect(taskNotices()).toHaveLength(0)
    expect(result.billing?.text).toBe('本次预扣 1 付费积分')
  })

  it('窗口关闭（取消）→ 通知也撤掉，但金额照样报出来', async () => {
    vi.mocked(getTask).mockResolvedValue(settledTask({ status: 'running', asset_id: null }))

    const result = await runInpaint(input(), {
      deps: composeDeps(),
      pollMs: 0,
      timeoutMs: 1000,
      isCancelled: () => true,
    })

    expect(result.status).toBe('aborted')
    expect(taskNotices()).toHaveLength(0)
    expect(result.billing?.text).toBe('本次预扣 1 付费积分')
  })

  it('上游终态 failed → 界面派生译文，通知只保存服务端原文', async () => {
    vi.mocked(getTask).mockResolvedValue(settledTask({
      status: 'failed', asset_id: null, error_message: 'rate limit exceeded',
    }))

    const result = await runInpaint(input(), { deps: composeDeps() })

    expect(result.message).toBe('请求太频繁，稍等片刻再试')
    expect(taskNotices()[0]!.status).toBe('failed')
    expect(taskNotices()[0]!.errorMessage).toBe('rate limit exceeded')
  })
})
