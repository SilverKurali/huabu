/**
 * 局部重绘（涂色参考 + 本地蒙版合成）的执行编排。
 *
 * 完整链路：
 * 1. **提交前**三项硬校验：上下文还有效 / 蒙版不是空的 / 原图·蒙版·引导图尺寸一致。
 *    任何一项不过就直接拒绝——绝不发请求（发一次就白花一次钱）；
 * 2. 上传红色标注图（第二张参考图）；
 * 3. 建新图片节点（参考图 = 原图 + 标注图），落库，调现有 `generate`；
 * 4. 轮询到终态；
 * 5. 取回生成结果，在本地用 `composeInpaintBlob` 合成（选区外严格保留原像素），
 *    上传合成结果，把新 asset 写回节点。
 *
 * 竞态：每个 `await` 之后都复核新节点还在不在、画布绑定有没有换；节点被删就
 * **放弃回写**，只如实报告（任务可能已经扣费）。
 */
import { ApiError, fetchAssetBlobData, generate, getTask, uploadImage, type GenerateResult, type TaskDto } from '@/api/client'
import { isGridSplitContextLive, readGridSplitContext } from '@/canvas/grid-split/saveGridSplit'
import { useCanvasStore } from '@/store/canvas'
import { useTaskStore } from '@/task/store'

import { receiptBalances } from '../balances'
import { clearNodeFailure, setNodeFailure } from '../nodeFailure'
import {
  IMAGE_SHOT_COUNT,
  describeShotSpend,
  estimateImageShot,
  shotBillingLine,
  type ShotBillingLine,
  type ShotEstimate,
} from '../image-presets/imageShotCost'
import { friendlyUpstreamError } from '../upstreamErrors'
import {
  buildInpaintPrompt,
  checkInpaintSizes,
  composeInpaintBlob,
  inpaintRequestSize,
  type InpaintCheck,
  type InpaintDeps,
  type InpaintDimensions,
} from './imageInpaint'

/** 轮询间隔（与 PromptPanel 同口径） */
export const INPAINT_POLL_MS = 2000
/** 单次生成最长等待 */
export const INPAINT_TIMEOUT_MS = 300_000

export interface InpaintRunInput {
  /** 源图片节点 id */
  nodeId: string
  /** 新节点标题（中文） */
  title: string
  /** 用户写的重绘要求（中文），会包进固定说明 */
  prompt: string
  /** 模型 key（`String(uid ?? id)`） */
  modelId: string
  /** 红色标注图（第二张参考图） */
  guide: Blob
  /** 蒙版（白=要改，透明=保留） */
  mask: Blob
  /** 三张图的尺寸（原图 / 蒙版 / 引导图），用于一致性校验 */
  sizes: { original: InpaintDimensions; mask: InpaintDimensions; guide: InpaintDimensions }
  /** 调用方已扫描过蒙版：一笔都没涂时为 true（这里再挡一次，双保险） */
  maskEmpty?: boolean
}

export type InpaintRunStatus = 'succeeded' | 'rejected' | 'failed' | 'timeout' | 'aborted'

export interface InpaintRunResult {
  status: InpaintRunStatus
  message: string
  nodeId?: string
  assetId?: string
  /** 提交前算出的单价/通道/合计（弹窗据此显示"这一步大概花多少"） */
  estimate?: ShotEstimate
  /** 提交后实际扣了多少（结算回执优先，其次回执余额变动） */
  billing?: ShotBillingLine
}

export interface InpaintRunOptions {
  pollMs?: number
  timeoutMs?: number
  /** 窗口关闭：下一次轮询前放弃（已提交的任务无法撤回） */
  isCancelled?: () => boolean
  /** 收尾清理（弹窗用它回收所有临时 objectURL）；成功失败都会调 */
  onCleanup?: () => void
  /** 测试注入：替代 createImageBitmap / document.createElement('canvas') */
  deps?: InpaintDeps
}

export function modelKey(model: { uid?: string; id: string }): string {
  return String(model.uid ?? model.id)
}

/**
 * 提交前的余额闸（与拍摄参数同一个口径，实现共用 `estimateImageShot`）。
 *
 * 放行时把 `estimate` 一起带出来：它带着 `walletGate` 的通道判定（含**免费窗口
 * `windowOpen`**）与非阻塞提醒 `notice`（免费额度用完走半价兜底）；阻塞时
 * `blockedMessage` 就是拦截原因。不传 `windowOpen` 时，07:00 之前免费额度还没
 * 发放也会被算成"半价兜底放行"，照发请求后被服务端 402 拒（白提交一次）。
 */
export type InpaintPreflight =
  | { ok: true; estimate: ShotEstimate }
  | { ok: false; message: string }

function preflight(modelId: string): InpaintPreflight {
  const state = useCanvasStore.getState()
  const model = state.models.find((item) => modelKey(item) === modelId)
  if (!model) return { ok: false, message: '模型目录里找不到这个模型，先刷新页面再试' }
  const estimate = estimateImageShot(
    model,
    {
      credits: state.credits,
      freeCredits: state.freeCredits,
      windowOpen: state.freeWallet?.window_open,
    },
    IMAGE_SHOT_COUNT,
  )
  if (!estimate) return { ok: false, message: '模型目录里找不到这个模型，先刷新页面再试' }
  if (estimate.blockedMessage) return { ok: false, message: estimate.blockedMessage }
  return { ok: true, estimate }
}

function submitFailureMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const rejected = [400, 402, 403, 404, 409, 422].includes(error.status)
    return rejected
      ? `${error.message}（服务端没有受理这次生成，本次未扣费）`
      : `${error.message}（提交结果未知，可能已扣费，请到任务中心核对）`
  }
  if (error instanceof Error) return error.message
  return '提交生成失败'
}

function nodeExists(nodeId: string): boolean {
  return useCanvasStore.getState().nodes.some((node) => node.id === nodeId)
}

async function waitForTask(
  taskId: string,
  options: { pollMs: number; timeoutMs: number; isCancelled?: () => boolean },
): Promise<TaskDto | 'timeout' | 'cancelled'> {
  const deadline = Date.now() + options.timeoutMs
  for (;;) {
    if (options.isCancelled?.()) return 'cancelled'
    try {
      const task = await getTask(taskId)
      if (task.status === 'succeeded' || task.status === 'failed') return task
    } catch {
      // 读结果抛异常（网络抖动 / 服务端瞬时 5xx）时的**确切走向**：
      // 本轮异常被吞掉 → 循环**继续**，下一轮重新 getTask —— 既不当成终态，也不当成成功。
      // 出口只有两个：① 某一轮读到 succeeded/failed → 立刻 return 该 TaskDto；
      // ② 等到 `deadline`（= options.timeoutMs，默认 300s）→ return 'timeout'，
      //    调用方据此把节点留在 queued 并如实报告"结果未知"，绝不静默成功。
      // 所以这里不存在"吞掉异常就永远转圈"：上限就是 timeoutMs，到点必返回。
      // 两条走向都有用例：`imageInpaintRun.test.ts` 的「轮询读结果抛异常」一组。
    }
    if (Date.now() >= deadline) return 'timeout'
    if (options.pollMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.pollMs))
    }
  }
}

function pngFile(blob: Blob, name: string): File {
  return new File([blob], name, { type: 'image/png' })
}

/**
 * 跑一次局部重绘。
 *
 * `rejected` 一律表示**没有发请求**；`failed` 表示请求发了但上游失败；
 * `aborted` 表示节点/画布中途变了，结果没有写回。
 */
export async function runInpaint(
  input: InpaintRunInput,
  options: InpaintRunOptions = {},
): Promise<InpaintRunResult> {
  const pollMs = options.pollMs ?? INPAINT_POLL_MS
  const timeoutMs = options.timeoutMs ?? INPAINT_TIMEOUT_MS
  try {
    return await runInpaintInner(input, { ...options, pollMs, timeoutMs })
  } finally {
    options.onCleanup?.()
  }
}

async function runInpaintInner(
  input: InpaintRunInput,
  options: Required<Pick<InpaintRunOptions, 'pollMs' | 'timeoutMs'>> & InpaintRunOptions,
): Promise<InpaintRunResult> {
  // ---- 提交前三项硬校验 ----
  const context = readGridSplitContext(input.nodeId)
  if (!context) {
    return { status: 'rejected', message: '这张图现在不能局部重绘（可能正在生成或被替换），刷新后再试' }
  }
  const sizeCheck: InpaintCheck = checkInpaintSizes(input.sizes.original, input.sizes.mask, input.sizes.guide)
  if (!sizeCheck.ok) return { status: 'rejected', message: sizeCheck.reason }
  if (input.maskEmpty) {
    return { status: 'rejected', message: '还没有涂抹任何区域：先用画笔标出要修改的地方，再开始重绘' }
  }
  const gate = preflight(input.modelId)
  if (!gate.ok) return { status: 'rejected', message: gate.message }
  const estimate = gate.estimate

  const store = useCanvasStore.getState()
  const source = store.nodes.find((node) => node.id === input.nodeId)
  if (!source) return { status: 'rejected', message: '源图节点已经不在了' }

  // ---- 上传红色标注图（第二张参考图）----
  let guideAssetId: string
  try {
    const uploaded = await uploadImage(pngFile(input.guide, 'inpaint-guide.png'))
    guideAssetId = uploaded.asset_id
  } catch (error) {
    return { status: 'rejected', message: submitFailureMessage(error) }
  }

  // ---- 建新节点 + 落库 ----
  const prompt = buildInpaintPrompt(input.prompt)
  const newNodeId = useCanvasStore.getState().addFilledNode(
    'image',
    { x: source.position.x + 360, y: source.position.y },
    {
      title: input.title,
      prompt,
      modelId: input.modelId,
      refAssetIds: [context.source.assetId, guideAssetId],
    },
  )
  try {
    await useCanvasStore.getState().flushSave()
  } catch (error) {
    if (nodeExists(newNodeId)) useCanvasStore.getState().deleteNodes([newNodeId])
    return { status: 'rejected', message: submitFailureMessage(error) }
  }
  if (!isGridSplitContextLive(context)) {
    if (nodeExists(newNodeId)) useCanvasStore.getState().deleteNodes([newNodeId])
    return { status: 'rejected', message: '画布或身份已经变了，这次没有提交生成' }
  }

  // ---- 提交生成（原图 + 标注图两张参考图）----
  const size = inpaintRequestSize(input.sizes.original)
  // 扣费前的两个钱包快照：「实际花了多少」只按回执余额变动算
  const walletBefore = {
    credits: useCanvasStore.getState().credits,
    freeCredits: useCanvasStore.getState().freeCredits,
  }
  let receipt: GenerateResult
  try {
    receipt = await generate(newNodeId, input.modelId, prompt, [context.source.assetId, guideAssetId], size)
  } catch (error) {
    const message = submitFailureMessage(error)
    if (nodeExists(newNodeId)) {
      useCanvasStore.getState().updateNodeData(newNodeId, { status: 'failed', taskId: undefined })
      // 节点上要能看到原因：弹窗关掉之后 `message` 只活在返回值里
      setNodeFailure(newNodeId, { message })
    }
    return { status: 'failed', message, estimate }
  }
  const spend = describeShotSpend(walletBefore, receipt, estimate)
  // 提交成功就挂一条任务通知，结算后把「实际扣多少」写回去（扣费必须看得见，不能只写日志）
  useTaskStore.getState().add({
    id: receipt.task_id,
    nodeId: newNodeId,
    nodeTitle: input.title,
    modelId: useCanvasStore.getState().models.find((item) => modelKey(item) === input.modelId)?.display_name
      ?? input.modelId,
  })

  const before = useCanvasStore.getState()
  const next = receiptBalances(receipt, { credits: before.credits, freeCredits: before.freeCredits })
  before.setBalances(next.credits, next.freeCredits)

  if (!nodeExists(newNodeId)) {
    useTaskStore.getState().dismiss(receipt.task_id)
    return {
      status: 'aborted',
      message: '生成已提交，但新节点在提交后被删除了，结果不会写回画布（可在任务中心查看）',
      nodeId: newNodeId,
      estimate,
      billing: shotBillingLine(spend),
    }
  }
  clearNodeFailure(newNodeId)
  useCanvasStore.getState().updateNodeData(newNodeId, {
    status: 'queued',
    taskId: receipt.task_id,
    // 半价兜底这类"这次按多少结算"的提醒挂在节点上，任务跑的时候打开面板也能看到
    billingWarning: estimate.notice,
  })

  // ---- 等终态 ----
  const settled = await waitForTask(receipt.task_id, {
    pollMs: options.pollMs,
    timeoutMs: options.timeoutMs,
    isCancelled: options.isCancelled,
  })
  if (settled === 'timeout') {
    // 通知里不能留一条"请稍候"骗人；已预扣的金额交给弹窗里的结算行说
    useTaskStore.getState().dismiss(receipt.task_id)
    return {
      status: 'timeout',
      message: '等太久了，任务可能还在跑；稍后刷新画布或到任务中心看结果',
      nodeId: newNodeId,
      estimate,
      billing: shotBillingLine(spend),
    }
  }
  if (settled === 'cancelled') {
    useTaskStore.getState().dismiss(receipt.task_id)
    return {
      status: 'aborted',
      message: '窗口已关闭，任务仍在后台继续',
      nodeId: newNodeId,
      estimate,
      billing: shotBillingLine(spend),
    }
  }
  if (!nodeExists(newNodeId) || !isGridSplitContextLive(context)) {
    useTaskStore.getState().dismiss(receipt.task_id)
    return {
      status: 'aborted',
      message: '生成过程中节点被删除或画布被切换，结果没有写回（任务可能已扣费）',
      nodeId: newNodeId,
      estimate,
      billing: shotBillingLine(spend),
    }
  }
  if (settled.status !== 'succeeded' || !settled.asset_id) {
    useCanvasStore.getState().updateNodeData(newNodeId, {
      status: 'failed',
      taskId: undefined,
      billingWarning: undefined,
    })
    const message = friendlyUpstreamError(settled.error_message)
    useTaskStore.getState().update(receipt.task_id, {
      status: 'failed',
      errorCode: settled.error_code ?? undefined,
      errorMessage: settled.error_message ?? undefined,
    })
    setNodeFailure(newNodeId, { message: settled.error_message, code: settled.error_code })
    return {
      status: 'failed',
      message,
      nodeId: newNodeId,
      estimate,
      billing: shotBillingLine(spend, settled.billing),
    }
  }
  // 结算后的净扣（`billing.charged` 与账本一致，比提交时的预扣更权威）
  const billing = shotBillingLine(spend, settled.billing)

  // ---- 本地蒙版合成：选区外严格保留原像素 ----
  const generatedAssetId = settled.asset_id
  try {
    const [originalBlob, generatedBlob] = await Promise.all([
      fetchAssetBlobData(context.source.assetId),
      fetchAssetBlobData(generatedAssetId),
    ])
    const composed = await composeInpaintBlob(originalBlob.blob, generatedBlob.blob, input.mask, options.deps ?? {})
    const uploaded = await uploadImage(pngFile(composed, 'inpaint-result.png'))
    if (!nodeExists(newNodeId)) {
      useTaskStore.getState().dismiss(receipt.task_id)
      return {
        status: 'aborted',
        message: '合成完成但节点已被删除，结果没有写回（合成图已上传到素材中心）',
        nodeId: newNodeId,
        estimate,
        billing,
      }
    }
    // 节点告警只放"这一张走了半价兜底/与预估不符"这类提醒（服务端结算告警优先）；
    // 「实际扣多少」写进任务通知与返回值，不塞节点字段
    clearNodeFailure(newNodeId)
    useCanvasStore.getState().updateNodeData(newNodeId, {
      status: 'succeeded',
      assetId: uploaded.asset_id,
      taskId: undefined,
      billingWarning: settled.billing?.warning ?? billing.warning,
    })
    useTaskStore.getState().update(receipt.task_id, { status: 'succeeded', billingWarning: billing.text })
    return {
      status: 'succeeded',
      message: '局部重绘完成，选区外像素保持原样',
      nodeId: newNodeId,
      assetId: uploaded.asset_id,
      estimate,
      billing,
    }
  } catch (error) {
    // 合成/上传失败：保留上游原始生成结果，别让用户白等一次生成
    if (nodeExists(newNodeId)) {
      useCanvasStore.getState().updateNodeData(newNodeId, {
        status: 'succeeded',
        assetId: generatedAssetId,
        taskId: undefined,
        billingWarning: settled.billing?.warning ?? billing.warning,
      })
    }
    const reason = error instanceof Error ? error.message : '本地蒙版合成失败'
    useTaskStore.getState().update(receipt.task_id, { status: 'succeeded', billingWarning: billing.text })
    return {
      status: 'failed',
      message: `本地蒙版合成失败（${reason}），已保留上游原始生成结果；选区外可能需要手动修补`,
      nodeId: newNodeId,
      estimate,
      billing,
    }
  }
}
