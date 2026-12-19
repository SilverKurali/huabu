/**
 * 三套拍摄参数（多角度 / 打光 / 全景）的执行编排。
 *
 * 一次运行 = 在原图右侧建一个**新的图片节点**（带参考图与英文提示词）→ 落库 →
 * 调现有 `generate` 接口 → 轮询任务 → 把产物写回新节点。
 *
 * 为什么建新节点而不是覆盖原图：机位/光位/全景都是「同一张图再拍一版」，
 * 原图是唯一可信参考，覆盖掉就没法再生成第二版；也符合本项目「编辑结果落成新节点」的惯例。
 *
 * 硬约束（lead 明确要求）：
 * - **只调用现有 store 方法**（`addFilledNode` / `flushSave` / `updateNodeData`），
 *   `store/canvas.ts` 一行都不改；
 * - 提交前先过余额闸（`walletGate`），不白花钱；
 * - 每个 `await` 之后都复核：新节点还在不在、画布绑定还是不是同一张 ——
 *   节点被删/被换画布就**放弃回写**，只如实报告。
 */
import { ApiError, generate, getTask, type GenerateResult, type TaskDto } from '@/api/client'
import { isGridSplitContextLive, readGridSplitContext } from '@/canvas/grid-split/saveGridSplit'
import { useCanvasStore } from '@/store/canvas'
import { useTaskStore } from '@/task/store'

import { receiptBalances } from '../balances'
import { clearNodeFailure, setNodeFailure } from '../nodeFailure'
import { friendlyUpstreamError } from '../upstreamErrors'
import {
  IMAGE_SHOT_COUNT,
  describeShotSpend,
  estimateImageShot,
  shotBillingLine,
  type ShotBillingLine,
  type ShotEstimate,
} from './imageShotCost'

/** 轮询间隔（与 PromptPanel / runMediaBatch 同口径） */
export const PRESET_POLL_MS = 2000
/** 单次生成的最长等待：上游排队偶尔很慢，5 分钟兜底 */
export const PRESET_TIMEOUT_MS = 300_000

export interface PresetRunInput {
  /** 源图片节点 id */
  nodeId: string
  /** 新节点标题（中文，用户在弹窗里已看到） */
  title: string
  /** 英文提示词（由三个构建器产出，用户不可编辑） */
  prompt: string
  /** 模型 key（`String(uid ?? id)`，与面板同一口径） */
  modelId: string
  /** 传给 generate 的尺寸，如 "1024x576" / "2048x1024" */
  size: string
}

export type PresetRunStatus = 'succeeded' | 'rejected' | 'failed' | 'timeout' | 'aborted'

export interface PresetRunResult {
  status: PresetRunStatus
  /** 面向用户的中文说明 */
  message: string
  /** 成功时：新建的图片节点 id */
  nodeId?: string
  /** 成功时：产物 asset id */
  assetId?: string
  /** 提交前算出的单价/通道/合计（弹窗据此显示"这一步大概花多少"） */
  estimate?: ShotEstimate
  /** 提交后实际扣了多少（结算回执优先，其次回执余额变动） */
  billing?: ShotBillingLine
}

export interface PresetRunOptions {
  pollMs?: number
  timeoutMs?: number
  /** 窗口关闭 / 用户取消：下一次轮询前放弃（已经提交的任务无法撤回） */
  isCancelled?: () => boolean
}

/** 模型 key（与 PromptPanel、store 的 `modelKeyOf` 同一口径） */
export function modelKey(model: { uid?: string; id: string }): string {
  return String(model.uid ?? model.id)
}

/**
 * 提交前的余额闸：模型不在目录 / 余额不够都直接拒绝，绝不发请求。
 *
 * 放行时把 `estimate` 一起带出来（单价 + 通道 + 合计），弹窗据此在点下去之前
 * 就显示"这一步大概花多少"；`estimate.notice` 是 `walletGate` 的非阻塞提醒
 * （免费额度用完走半价兜底），`estimate.blockedMessage` 是阻塞原因。
 *
 * **`windowOpen` 必须传**：不传时 07:00 之前免费额度还没发放也会被算成
 * "半价兜底放行"，客户端照发请求，服务端 `charge_free` 抛
 * `FreeQuotaUnavailable('before_grant')` → 402，白提交一次。
 */
export type PresetPreflight =
  | { ok: true; estimate: ShotEstimate }
  | { ok: false; message: string }

function preflight(modelId: string): PresetPreflight {
  const state = useCanvasStore.getState()
  const model = state.models.find((item) => modelKey(item) === modelId)
  if (!model) {
    return { ok: false, message: '模型目录里找不到这个模型，先刷新页面再试' }
  }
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

/** 提交失败的中文说明：区分「服务端明确拒绝（没扣费）」与「结果未知（可能已扣费）」 */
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

/** 轮询到终态；`getTask` 偶发失败不当作终态，继续等（与 runMediaBatch 一致） */
async function waitForTask(
  taskId: string,
  options: Required<Pick<PresetRunOptions, 'pollMs' | 'timeoutMs'>> & Pick<PresetRunOptions, 'isCancelled'>,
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
      // 两条走向都有用例：`imagePresetsRun.test.ts` 的「轮询读结果抛异常」一组。
    }
    if (Date.now() >= deadline) return 'timeout'
    if (options.pollMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.pollMs))
    }
  }
}

/** 新节点还在吗（被删/被替换都算没了） */
function nodeExists(nodeId: string): boolean {
  return useCanvasStore.getState().nodes.some((node) => node.id === nodeId)
}

/**
 * 跑一次拍摄参数生成。
 *
 * 返回的 `status` 语义：
 * - `rejected`：**没有**发请求（上下文失效 / 模型缺失 / 余额不够 / 落库失败）；
 * - `failed`：请求发了，上游明确失败（积分一般已退回）；
 * - `timeout`：等太久，任务可能还在跑（提示用户去任务中心看）；
 * - `aborted`：节点被删或画布被换，**放弃回写**（任务可能已扣费）。
 */
export async function runImagePreset(
  input: PresetRunInput,
  options: PresetRunOptions = {},
): Promise<PresetRunResult> {
  const pollMs = options.pollMs ?? PRESET_POLL_MS
  const timeoutMs = options.timeoutMs ?? PRESET_TIMEOUT_MS

  // 1) 打开窗口时的上下文还成立吗（源图没被换、画布没被换、身份没变）
  const context = readGridSplitContext(input.nodeId)
  if (!context) {
    return { status: 'rejected', message: '这张图现在不能生成拍摄参数（可能正在生成或被替换），刷新后再试' }
  }

  // 2) 余额闸：宁可提前拦住，也不让用户白花一次钱
  const gate = preflight(input.modelId)
  if (!gate.ok) return { status: 'rejected', message: gate.message }
  const estimate = gate.estimate

  const store = useCanvasStore.getState()
  const source = store.nodes.find((node) => node.id === input.nodeId)
  if (!source) return { status: 'rejected', message: '源图节点已经不在了' }

  // 3) 建新节点（一次插入只留一条撤销历史），并立刻落库——否则服务端没有这个节点
  const newNodeId = store.addFilledNode(
    'image',
    { x: source.position.x + 360, y: source.position.y },
    {
      title: input.title,
      prompt: input.prompt,
      modelId: input.modelId,
      refAssetIds: [context.source.assetId],
    },
  )
  try {
    await useCanvasStore.getState().flushSave()
  } catch (error) {
    // 落库失败：把刚建的空节点收掉，避免画布上留一个永远生成不了的壳
    if (nodeExists(newNodeId)) useCanvasStore.getState().deleteNodes([newNodeId])
    return { status: 'rejected', message: submitFailureMessage(error) }
  }

  if (!isGridSplitContextLive(context)) {
    if (nodeExists(newNodeId)) useCanvasStore.getState().deleteNodes([newNodeId])
    return { status: 'rejected', message: '画布或身份已经变了，这次没有提交生成' }
  }

  // 4) 提交生成
  // 扣费前的两个钱包快照：「实际花了多少」只按回执余额变动算（不拿 credit_cost 猜）
  const walletBefore = {
    credits: useCanvasStore.getState().credits,
    freeCredits: useCanvasStore.getState().freeCredits,
  }
  let receipt: GenerateResult
  try {
    receipt = await generate(
      newNodeId,
      input.modelId,
      input.prompt,
      [context.source.assetId],
      input.size,
    )
  } catch (error) {
    const message = submitFailureMessage(error)
    if (nodeExists(newNodeId)) {
      useCanvasStore.getState().updateNodeData(newNodeId, { status: 'failed', taskId: undefined })
      // 节点上要能看到原因：这个弹窗一关，`message` 就只活在返回值里了
      setNodeFailure(newNodeId, { message })
    }
    return { status: 'failed', message, estimate }
  }

  // 提交成功：先记余额，再把任务挂到节点上
  const before = useCanvasStore.getState()
  const next = receiptBalances(receipt, { credits: before.credits, freeCredits: before.freeCredits })
  before.setBalances(next.credits, next.freeCredits)
  // 这一次扣掉多少：回执余额变动优先，结算后再用 billing.charged 覆盖
  const spend = describeShotSpend(walletBefore, receipt, estimate)
  // 任务通知：提交成功就挂一条，结算后把「实际扣多少」写回去。
  // 扣费这件事必须在界面上看得见，不能只写进日志（走查 §1.1 的原话）。
  useTaskStore.getState().add({
    id: receipt.task_id,
    nodeId: newNodeId,
    nodeTitle: input.title,
    modelId: useCanvasStore.getState().models.find((item) => modelKey(item) === input.modelId)?.display_name
      ?? input.modelId,
  })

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
    // 半价兜底/欠款这类"这次按多少结算"的提醒挂在节点上，任务跑的时候打开面板也能看到
    billingWarning: estimate.notice,
  })

  // 5) 轮询到终态
  const settled = await waitForTask(receipt.task_id, { pollMs, timeoutMs, isCancelled: options.isCancelled })

  if (settled === 'timeout') {
    // 通知里不能留一条"请稍候"骗人；已经预扣的金额交给弹窗里的结算行说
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
      message: '窗口已关闭，任务仍在后台继续，结果会自动落到新节点',
      nodeId: newNodeId,
      estimate,
      billing: shotBillingLine(spend),
    }
  }
  // 节点被删/画布被换：放弃回写（任务可能已扣费，如实说）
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
  clearNodeFailure(newNodeId)
  useCanvasStore.getState().updateNodeData(newNodeId, {
    status: 'succeeded',
    assetId: settled.asset_id,
    taskId: undefined,
    // 节点告警只放"这一张走了兜底/与预估不符"这类提醒：服务端的结算告警优先，
    // 没有就用本地算出的差异告警（半价兜底的服务端场景不产 warning）。
    // 「实际扣多少」不写进节点字段——`store/canvas.ts` 重载时会用服务端
    // `n.billing?.warning` 覆盖它，塞金额留不住；金额走通知与返回值
    billingWarning: settled.billing?.warning ?? billing.warning,
  })
  // 通知里带上实际扣费：带金额的通知不自动消失（`task/store.ts` 的 scheduleAutoDismiss
  // 只在没有 billingWarning 时自动关），用户读完自己点 × 关掉
  useTaskStore.getState().update(receipt.task_id, { status: 'succeeded', billingWarning: billing.text })
  return {
    status: 'succeeded',
    message: '生成完成，已放到原图右侧',
    nodeId: newNodeId,
    assetId: settled.asset_id,
    estimate,
    billing,
  }
}
