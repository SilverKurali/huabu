import { ApiError, generate, getTask, refreshBalances } from '@/api/client'
import { receiptBalances, walletGate, type GatedModel } from '@/canvas/balances'
import { useProjectStore } from '@/project/store'
import {
  balancesRevision, isSameBinding, useCanvasStore, type CanvasBinding, type CanvasGroup, type CanvasNode,
} from '@/store/canvas'
import { currentToken } from '@/store/identity'
import type { Edge } from '@xyflow/react'

import { clearNodeFailure, setNodeFailure } from '../nodeFailure'
import type { RunFailure, RunProgress } from '../runnerStore'

/**
 * 分镜批量（图片 / 视频）的**受护执行器内核**。
 *
 * 一份已确认的批次进来，只做四件事：串行提交选中节点、等每个任务的终态、
 * 把真实结果写回那个节点、把真实原因交给 runner 的进度条。
 *
 * 图片与视频只有"目标节点/快照/提交内容"不同，其余护栏**必须完全一致**，
 * 所以这里只有一份实现（R9 的图片批量也走它）：
 * - 只提交选中的目标节点；不新建/删除/移动节点、边、分组，不改提示词/模型/引用，
 *   不自动跑上游或其它类型节点；
 * - 每一镜在**轮到它之前**重新派生一次快照：参数/引用/成员/上游产物变了、
 *   或者目标节点已经在生成中，就跳过这一镜，绝不拿确认时的旧快照付费；
 * - 每个 await 之后、每次网络/节点/余额写入之前都复核一次完整上下文
 *   （画布绑定 + 导航目标 + token 原文 + 批次实例）：切图、同 ID 重载、换账号、
 *   reset 之后旧批次一律不再提交、不再写结果；
 * - 结果**没确认**（网络异常、5xx、2xx 但任务号畸形、轮询超时）时不重试、
 *   不伪造终态：保留可能仍在执行的状态与 taskId，停止后续镜头。
 */

/** 与整图 runner 相同的轮询节奏（这里不 import 值，避免运行时循环依赖） */
const POLL_MS = 2000
const TIMEOUT_MS = 300000

/** 执行器只依赖这份画布快照（由 runMediaBatch 现读注入，adapter 不自己读 store） */
export interface MediaBatchGraph {
  nodes: CanvasNode[]
  edges: Edge[]
  groups: CanvasGroup[]
}

export interface MediaBatchRunnerDeps {
  /** 更新运行条进度（由 runnerStore 提供并已绑定批次实例） */
  progress: (patch: Partial<RunProgress>) => void
  /** 用户点了"停止后续"或批次已作废 */
  cancelled: () => boolean
  /** 这个批次实例是否仍然有效（reset/新批次之后旧实例作废） */
  owns: () => boolean
}

export interface MediaBatchOutcome {
  done: number
  failed: string[]
  failureItems: RunFailure[]
  warnings: string[]
  /** 结果未确认（可能已提交）：既不是失败，也不能当已取消 */
  pending: string[]
  /** 非空表示批次提前结束的原因 */
  stopped: string
}

/** 已确认批次的完整上下文（图片/视频两份 plan 都满足这个形状） */
export interface MediaBatchPlanLike {
  binding: CanvasBinding
  token: string | null
  navigation: string | null
  items: readonly unknown[]
}

/**
 * 一种批量（图片 / 视频）与内核的接口。
 *
 * `targetNodeId` 必须返回**真正被 generate 的节点**：视频批次不能被当成图片批次
 * 糊弄过去，提交的 id 与节点类型在确认阶段已校验，执行阶段再由 derive 复核。
 */
/** 批次成员的最小形状（图片/视频的 plan item 都满足）：名字用于文案，快照用于对照 */
export interface MediaBatchItem<Snapshot> {
  name: string
  snapshot: Snapshot
}

export interface MediaBatchAdapter<Snapshot, Item extends MediaBatchItem<Snapshot>> {
  /** 「未生成任何图片 / 未生成任何视频」这类文案里的名词 */
  noun: string
  targetNodeId: (item: Item) => string
  derive: (
    item: Item,
    graph: MediaBatchGraph,
  ) => { ok: true; snapshot: Snapshot } | { ok: false; reason: string }
  compare: (expected: Snapshot, current: Snapshot) => string | null
  /** 目标节点已经在跑的跳过原因；空串表示不忙 */
  busyReason: (snapshot: Snapshot) => string
  /**
   * 原样交给 generate 的内容。
   *
   * `voice` 是可选的（R14 配音批次专用）：图片/视频批次不填，`generate` 也就不会
   * 带 `voice` 字段 —— 旧两批的请求体与计费语义一字未变。
   */
  payload: (item: Item) => {
    modelKey: string
    prompt: string
    referenceIds: string[]
    voice?: string
  }
  /** 钱包判定用的通道信息（按该节点选中模型的真实通道） */
  wallet: (item: Item) => GatedModel
}

type WaitOutcome =
  | { kind: 'succeeded'; assetId: string | null; warning?: string }
  | { kind: 'failed'; error: string }
  | { kind: 'timeout' }

/** 上下文失效（切图/换账号/换服务器/批次作废）：不再继续跟踪这个任务 */
type WaitOutcomeWithLost = WaitOutcome | { kind: 'lost' }

/**
 * 等任务终态。
 *
 * 这里没有"取消就提前返回"的分支：批次的停止语义是**后续镜头不再提交**，当前镜头
 * 仍等真实终态。真正把在跑的任务取消掉的是 `runnerStore.cancel()` —— 它按节点 taskId
 * 调 `POST /api/tasks/{id}/cancel`，取消成功的那条节点会被清成待生成，本循环下一轮
 * 轮询就会因 404/终结态收尾，不需要在这里另开分支去猜。
 */
async function waitTask(taskId: string, allowed: () => boolean): Promise<WaitOutcomeWithLost> {
  const start = Date.now()
  while (Date.now() - start < TIMEOUT_MS) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    // 睡醒第一件事：上下文还在不在。切了服务器/账号之后绝不用新凭据继续轮询旧任务。
    if (!allowed()) return { kind: 'lost' }
    try {
      const task = await getTask(taskId)
      if (!allowed()) return { kind: 'lost' }
      if (task.status === 'succeeded') {
        return { kind: 'succeeded', assetId: task.asset_id ?? null, warning: task.billing?.warning ?? undefined }
      }
      if (task.status === 'failed') {
        return { kind: 'failed', error: task.error_message || task.error_code || '生成失败' }
      }
    } catch {
      /* 网络抖动：下一轮再试 */
    }
  }
  return { kind: 'timeout' }
}

type SubmitFailure =
  | { kind: 'rejected'; message: string }
  /** 服务端已有这个节点的任务：不是失败，是"去刷新恢复那个任务" */
  | { kind: 'in-progress' }
  /** 可能已经提交了：只能按"结果未确认"处理 */
  | { kind: 'unknown'; message: string }

/** 提交前就确定被拒绝的 HTTP 状态：这时候可以断言"本次没有提交" */
const REJECTED_STATUS = new Set([400, 402, 403, 404, 422])

/**
 * `generate` 抛错到底意味着什么。
 *
 * 只有"提交前就被服务端明确拒绝"才算没提交（402 额度不足、422 参数、400 模型不符…）。
 * 5xx / 网络异常 / 其它意外一律**未知**：请求可能已经提交、余额可能已经扣了。
 * 409 `task_in_progress` 是特例：服务端本来就有这个节点的一个任务在跑。
 */
function classifyGenerateFailure(error: unknown): SubmitFailure {
  if (error instanceof ApiError) {
    if (error.status === 409) {
      if (error.code === 'task_in_progress') return { kind: 'in-progress' }
      // 其它 409（目标被移走/替换）：事务回滚过，没有建任务、没有扣费
      return { kind: 'rejected', message: error.message || '节点状态已变化，本次未提交' }
    }
    if (REJECTED_STATUS.has(error.status)) {
      return { kind: 'rejected', message: error.message || '服务端拒绝了这次生成' }
    }
    return { kind: 'unknown', message: `服务端返回 ${error.status}：${error.message || '结果未确认'}` }
  }
  return { kind: 'unknown', message: error instanceof Error ? error.message : '网络异常' }
}

/** 现读一次画布快照：adapter 只读它，不自己取 store */
function currentGraph(): MediaBatchGraph {
  const state = useCanvasStore.getState()
  return { nodes: state.nodes, edges: state.edges, groups: state.groups }
}

export async function runMediaBatch<Snapshot, Item extends MediaBatchItem<Snapshot>>(
  plan: MediaBatchPlanLike & { items: readonly Item[] },
  deps: MediaBatchRunnerDeps,
  adapter: MediaBatchAdapter<Snapshot, Item>,
): Promise<MediaBatchOutcome> {
  const failed: string[] = []
  const failureItems: RunFailure[] = []
  const addFailure = (reason: string, nodeId?: string) => {
    failed.push(reason)
    failureItems.push({ reason, ...(nodeId ? { nodeId } : {}) })
  }
  const warnings: string[] = []
  const pending: string[] = []
  let done = 0
  let stopped = ''

  /** 确认那一刻的完整上下文：画布/会话/世代 + 导航目标 + token 原文 */
  const inContext = () => {
    if (currentToken() !== plan.token) return false
    // 导航目标先变、旧图还没卸载的间隙也算换了图（没设导航目标时不额外限制）
    if (plan.navigation) {
      const navigation = useProjectStore.getState().canvasId
      if (navigation !== plan.navigation) return false
    }
    return isSameBinding(plan.binding)
  }
  const canWrite = () => deps.owns() && inContext()
  /** 进度只在"这次批次 + 这个画布/账号"仍然成立时才写 */
  const report = (patch: Partial<RunProgress>) => {
    if (canWrite()) deps.progress(patch)
  }

  if (!deps.owns()) {
    return { done, failed, failureItems, warnings, pending, stopped: '批次已作废，已停止：未提交任何镜头' }
  }
  if (deps.cancelled()) {
    return { done, failed, failureItems, warnings, pending, stopped: '已停止：没有提交任何镜头' }
  }
  if (!inContext()) {
    return { done, failed, failureItems, warnings, pending, stopped: '画布或账号已变化，未提交任何生成' }
  }

  // 生成前必须真的落库：否则会基于未保存的拓扑提交任务
  try {
    await useCanvasStore.getState().flushSave()
  } catch (error) {
    addFailure(
      `画布未保存，未生成任何${adapter.noun}：${error instanceof Error ? error.message : '请重试'}`,
    )
    return { done, failed, failureItems, warnings, pending, stopped: '画布未保存，已停止' }
  }
  if (!deps.owns()) {
    return { done, failed, failureItems, warnings, pending, stopped: '批次已作废，已停止：未提交任何镜头' }
  }
  if (!inContext()) {
    return { done, failed, failureItems, warnings, pending, stopped: '画布或账号已变化，未提交任何生成' }
  }

  /** 单镜：返回"是否要停止整批"及原因 */
  async function submitOne(item: Item, name: string): Promise<string> {
    const targetId = adapter.targetNodeId(item)
    const live = adapter.derive(item, currentGraph())
    if (!live.ok) {
      addFailure(`${name}：${live.reason}，已跳过`)
      return ''
    }
    const drift = adapter.compare(item.snapshot, live.snapshot)
    if (drift) {
      addFailure(`${name}：${drift}，已跳过（未用确认时的旧参数提交）`)
      return ''
    }
    const busy = adapter.busyReason(live.snapshot)
    if (busy) {
      addFailure(`${name}：${busy}`)
      return ''
    }
    // 钱包用 fresh 该模型 + 最新余额；免费不足不拿付费顶替
    const store = useCanvasStore.getState()
    const gate = walletGate(adapter.wallet(item), {
      credits: store.credits, freeCredits: store.freeCredits,
    })
    if (gate.blocked) {
      addFailure(`${name}：${gate.message}`)
      return ''
    }
    if (!canWrite()) {
      return '画布或账号已变化，后续镜头未提交'
    }

    const payload = adapter.payload(item)
    useCanvasStore.getState().updateNodeData(targetId, { status: 'running' })
    let receipt
    try {
      receipt = await generate(
        targetId,
        payload.modelKey,
        payload.prompt,
        payload.referenceIds,
        '1024x1024',
        // 只有配音批次会带音色；图片/视频这里是 undefined，`generate` 不会写进请求体
        payload.voice,
      )
    } catch (error) {
      const failure = classifyGenerateFailure(error)
      if (failure.kind === 'rejected') {
        addFailure(`${name}：${failure.message}`, targetId)
        if (canWrite()) {
          useCanvasStore.getState().updateNodeData(targetId, {
            status: 'failed', taskId: undefined, billingWarning: undefined,
          })
          // 节点上留原因：批次汇总一关，这句话就只剩在弹窗里了
          setNodeFailure(targetId, { message: failure.message })
        }
        return ''
      }
      if (failure.kind === 'in-progress') {
        pending.push(
          `${name}：服务端已有这个节点的任务在运行（409 task_in_progress），本次没有重复提交；`
          + '请刷新画布或在任务中心恢复查看那个任务',
        )
        return '有镜头结果未确认，后续镜头未提交'
      }
      // 可能已经提交、已经扣费：绝不自动重试，也绝不伪造终态
      pending.push(
        `${name}：提交结果未确认（${failure.message}），不会自动重试；`
        + '请刷新画布或到任务中心查看是否已经开始生成',
      )
      return '有镜头结果未确认，后续镜头未提交'
    }

    const taskId = typeof receipt?.task_id === 'string' ? receipt.task_id.trim() : ''
    if (!taskId) {
      pending.push(
        `${name}：服务端已受理，但没有返回可跟踪的任务号，结果未确认（不会自动重试）；`
        + '请刷新画布或到任务中心查看',
      )
      return '有镜头结果未确认，后续镜头未提交'
    }

    if (!canWrite()) {
      pending.push(`${name}：任务 ${taskId} 已提交，但画布或账号已变化，结果不会再写回；刷新后可在该图查看`)
      return '画布或账号已变化，后续镜头未提交'
    }

    const afterReceipt = useCanvasStore.getState()
    afterReceipt.updateNodeData(targetId, {
      status: 'queued', taskId, billingWarning: undefined,
    })
    // 回执里两个钱包的真实余额（服务端字段与通道无关）
    const next = receiptBalances(receipt, {
      credits: afterReceipt.credits, freeCredits: afterReceipt.freeCredits,
    })
    afterReceipt.setBalances(next.credits, next.freeCredits)

    // 只把"上下文失效"传进去：用户点「停止后续」也照样等当前任务到终态
    const result = await waitTask(taskId, canWrite)

    if (result.kind === 'lost') {
      pending.push(
        `${name}：任务 ${taskId} 已提交，但画布或账号已变化，已停止跟踪（不会再用新凭据轮询）；`
        + '刷新后可在原图查看结果',
      )
      return '画布或账号已变化，后续镜头未提交'
    }

    // 终态后的真实余额（退款/补扣都会变）：响应回来时再判一次能不能写
    if (canWrite()) {
      // 迟到的余额响应不能覆盖更晚的余额写入（下一镜的回执会更快）
      const revision = balancesRevision()
      void refreshBalances().then((snap) => {
        if (!snap || !canWrite()) return
        if (balancesRevision() !== revision) return
        useCanvasStore.getState().setBalances(snap.credits, snap.freeCredits, snap.freeWallet)
      })
    }

    if (!canWrite()) {
      pending.push(`${name}：任务 ${taskId} 已提交，但画布或账号已变化，结果不会再写回；刷新后可在该图查看`)
      return '画布或账号已变化，后续镜头未提交'
    }

    if (result.kind === 'succeeded') {
      if (!result.assetId) {
        addFailure(`${name}：任务成功但没有返回产物`, targetId)
        useCanvasStore.getState().updateNodeData(targetId, {
          status: 'failed', taskId: undefined, billingWarning: undefined,
        })
        setNodeFailure(targetId, {}, '任务成功但没有返回产物')
        return ''
      }
      clearNodeFailure(targetId)
      useCanvasStore.getState().updateNodeData(targetId, {
        status: 'succeeded',
        assetId: result.assetId,
        taskId: undefined,
        billingWarning: result.warning,
      })
      if (result.warning) warnings.push(`${name}：${result.warning}`)
      return ''
    }
    if (result.kind === 'failed') {
      // 失败保留旧产物：不回滚、不清 assetId，也不碰别的镜的结果
      addFailure(`${name}：${result.error}`, targetId)
      useCanvasStore.getState().updateNodeData(targetId, {
        status: 'failed', taskId: undefined, billingWarning: undefined,
      })
      // `MediaBatchOutcome` 的失败分支只有一句人话，没有错误码，这里就只传 message
      setNodeFailure(targetId, { message: result.error })
      return ''
    }
    // 轮询超时：taskId 保留、状态不动，绝不把可能还在跑的任务说成已结束
    pending.push(
      `${name}：任务 ${taskId} 还没返回结果（轮询超时），taskId 已保留，结果未确认；`
      + '请刷新画布或到任务中心查看',
    )
    return '有镜头结果未确认，后续镜头未提交'
  }

  for (let index = 0; index < plan.items.length; index++) {
    const item = plan.items[index]
    const name = item.name
    if (deps.cancelled()) {
      stopped = '已停止：后续镜头未提交'
      break
    }
    if (!deps.owns()) {
      stopped = '批次已作废，后续镜头未提交'
      break
    }
    if (!inContext()) {
      stopped = '画布或账号已变化，后续镜头未提交'
      break
    }
    // 进度也必须有完整上下文 guard：切走画布/换账号之后，
    // 旧镜头的标题与"结果未确认"不能写到别的图上（普通切图不会 reset）。
    report({ current: name })
    const stopReason = await submitOne(item, name)
    done = index + 1
    report({
      done,
      current: name,
      failed: [...failed],
      failureItems: [...failureItems],
      warnings: [...warnings],
      pending: [...pending],
    })
    if (stopReason) {
      stopped = stopReason
      break
    }
  }

  return { done, failed, failureItems, warnings, pending, stopped }
}
