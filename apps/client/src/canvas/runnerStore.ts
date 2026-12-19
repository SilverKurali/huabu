import { create, type StoreApi } from 'zustand'

import {
  ApiError, cancelTask, generate, getTask, refreshBalances,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import {
  balancesRevision, canvasBinding, isSameBinding, useCanvasStore,
} from '@/store/canvas'
import { currentToken } from '@/store/identity'
import { scheduleAutoDismiss, useTaskStore } from '@/task/store'

import { receiptBalances, walletGate } from './balances'
import { generationRequestParams } from './generationParams'
import { clearNodeFailure, setNodeFailure } from './nodeFailure'
import { canRun, skipReason, topoOrder } from './runner'
import { collectInputs } from './inputs'
import { promptBlockReason } from './runGuards'
import { friendlyUpstreamError } from './upstreamErrors'
import type { AudioBatchPlan } from './storyboard-table/audioBatch'
import type { ImageBatchPlan } from './storyboard-table/imageBatch'
import type { VideoBatchPlan } from './storyboard-table/videoBatch'
import { runAudioBatch } from './storyboard-table/runAudioBatch'
import { runImageBatch } from './storyboard-table/runImageBatch'
import { runVideoBatch } from './storyboard-table/runVideoBatch'
import type {
  MediaBatchOutcome, MediaBatchPlanLike, MediaBatchRunnerDeps,
} from './storyboard-table/runMediaBatch'

/** 本次运行是谁发起的：整图运行 / 分镜批量出图 / 出视频 / 出配音（只影响运行条文案） */
export type RunMode = 'canvas' | 'images' | 'videos' | 'audios'

export interface RunFailure {
  reason: string
  nodeId?: string
}

export interface RunProgress {
  running: boolean
  total: number
  done: number
  current: string
  failed: string[]
  failureItems: RunFailure[]
  /** 成功但结算有欠款等警告：不是失败，但要告诉用户 */
  warnings: string[]
  /**
   * 本轮**没被带走**的节点数（没选模型、内容节点不需要生成、提示词被防呆闸拦下）。
   * 它不是失败，但用户看到「本轮 1/1」时会以为画布上只有一个节点 —— 所以单独计数，
   * 让运行条能写「本轮 1/1 · 1 个没跑」。
   */
  skipped: number
  /**
   * 结果未确认的项（可能已提交但没拿到终态）。既不是失败，也不能当已取消 ——
   * 界面上要明确"去刷新/任务中心看"，绝不伪造终态。
   */
  pending: string[]
  /**
   * 本轮**提前结束**的运行器级原因（用户停止后续、有结果未确认、批次作废）。
   * 空串 = 正常跑完。它既不是失败也不是成功：界面上要单独说一句，
   * 否则「本轮 1/5」看起来像正常结束（C1：失败/停止原因不能只活在 store 里）。
   */
  stopped: string
  mode: RunMode
}

interface RunnerStore extends RunProgress {
  cancelFlag: boolean
  run: (only?: string[]) => Promise<void>
  /** 分镜表选中的图片批量生成（与 run 共用同一把 running 锁） */
  runStoryboardImages: (plan: ImageBatchPlan) => Promise<void>
  /** 分镜表选中的视频批量生成（与 run / 图片批次共用同一把 running 锁） */
  runStoryboardVideos: (plan: VideoBatchPlan) => Promise<void>
  /** 分镜表选中的配音批量生成（与上面三种运行共用同一把 running 锁） */
  runStoryboardAudios: (plan: AudioBatchPlan) => Promise<void>
  cancel: () => void
  reset: () => void
}

const EMPTY = {
  running: false, total: 0, done: 0, current: '',
  failed: [] as string[], failureItems: [] as RunFailure[],
  warnings: [] as string[], skipped: 0, pending: [] as string[],
  stopped: '',
  mode: 'canvas' as RunMode,
}

/**
 * 批量「停止后续」的第二半：服务端已经支持取消**还没提交给上游**的任务
 * （`POST /api/tasks/{id}/cancel`，`app/task_cancel.py`），所以停止时不能再只翻本地标志 ——
 * 那会让已排队的任务继续跑完并照常扣费，用户点了停止却还在花钱。
 *
 * 只处理「有 taskId 且状态是 queued/running」的节点，并对四种应答分别处置：
 * - 200：已退款 → 节点回到「待生成」/（有产物才）「已生成」，清掉 taskId，收掉任务通知
 * - 409 `task_already_submitted`：上游已经接手，会正常结算 —— **保留 taskId**，让它跑完
 * - 409 `task_not_cancellable` / 404：其实已经结束 → 交给加载期对账去拿真实终态
 * - 其它错误：保持现状（不猜终态，任务通知会继续显示真实进度）
 *
 * 返回给运行条的一句话；没有可取消的任务就返回空串。
 */
async function cancelInFlightTasks(): Promise<string> {
  const targets = useCanvasStore.getState().nodes.filter((item) => {
    const { taskId, status } = item.data
    return Boolean(taskId) && (status === 'queued' || status === 'running')
  })
  let cancelled = 0
  let refunded = 0
  let submitted = 0
  for (const target of targets) {
    const taskId = target.data.taskId
    if (!taskId) continue
    try {
      const result = await cancelTask(taskId)
      if (typeof result?.refunded === 'number') refunded += result.refunded
      useCanvasStore.getState().updateNodeData(target.id, {
        status: target.data.assetId ? 'succeeded' : 'idle',
        taskId: undefined,
      })
      // 节点已经不等它了，留一条停在「排队中」的通知只会误导
      useTaskStore.getState().dismiss(taskId)
      cancelled += 1
    } catch (error) {
      const code = error instanceof ApiError ? error.code : ''
      if (code === 'task_already_submitted') submitted += 1
    }
  }
  if (cancelled > 0) void refreshBalances()
  if (cancelled === 0) return ''
  const head = refunded > 0
    ? `已取消 ${cancelled} 个还没提交上游的任务，退回 ${refunded} 积分`
    : `已取消 ${cancelled} 个还没提交上游的任务`
  return submitted > 0
    ? `${head}；另有 ${submitted} 个已交给上游，会跑到结束并正常结算`
    : head
}

function runnerFailures(reasons: string[]): Pick<RunProgress, 'failed' | 'failureItems'> {
  return { failed: reasons, failureItems: reasons.map((reason) => ({ reason })) }
}

const POLL_MS = 2000
const TIMEOUT_MS = 300000

/**
 * 运行世代：每一次 run / runStoryboardImages 递增，`reset()` 也递增。
 *
 * 为什么需要它：登出/重置会清掉 running 锁，但**旧实例的 await 还在飞**。
 * 没有世代时，旧回执与旧的最终 `set` 会把新批次（或新账号）的进度、余额写回去。
 * 有了世代，旧实例在每一个 await 之后都能立刻发现自己已经不属于当前运行。
 */
let runSeq = 0

interface WaitResult {
  assetId: string | null
  /** 后端 error_message / error_code 原样带出，失败提示不能只有"失败了" */
  error?: string
  /** 服务端稳定错误码（任务详情"可能的原因"靠它索引） */
  errorCode?: string
  /** 成功但有结算警告（例如结算后余额为负） */
  warning?: string
}

/**
 * 等待任务终态。
 *
 * 这里没有「取消就立刻返回」的分支：服务端没有取消接口，任务还在跑，
 * 客户端提前放手只会让节点状态和真实情况脱节。停止由外层负责——当前任务
 * 等完终态，后续任务不再提交。
 */
async function waitTask(taskId: string): Promise<WaitResult> {
  const start = Date.now()
  while (Date.now() - start < TIMEOUT_MS) {
    await new Promise((r) => setTimeout(r, POLL_MS))
    try {
      const t = await getTask(taskId)
      if (t.status === 'succeeded') {
        return { assetId: t.asset_id ?? null, warning: t.billing?.warning ?? undefined }
      }
      if (t.status === 'failed') {
        return {
          assetId: null,
          error: t.error_message || t.error_code || '生成失败',
          errorCode: t.error_code ?? undefined,
        }
      }
    } catch {
      /* 网络抖动，下轮再试 */
    }
  }
  return { assetId: null, error: '等待任务结果超时' }
}

/**
 * 批量运行：按拓扑序依次生成，上游产物自动作为下游参考。
 * 单节点失败不中断——依赖它的下游会因为拿不到输入而失败，用户能看出断点在哪。
 */
/** 终态后同步两个钱包的真实余额（退款/补扣/免费桶都会变，提交时的回执会过期） */
function refreshBalance(allow: () => boolean) {
  // 迟到的余额响应不能覆盖更晚的余额写入（另一镜回执/另一钱包结算）
  const revision = balancesRevision()
  void refreshBalances().then((snap) => {
    if (!snap || !allow()) return
    if (balancesRevision() !== revision) return
    useCanvasStore.getState().setBalances(snap.credits, snap.freeCredits, snap.freeWallet)
  })
}

type RunnerSet = StoreApi<RunnerStore>['setState']
type RunnerGet = StoreApi<RunnerStore>['getState']

/**
 * 分镜批量的**公共启动器**（图片 / 视频 / 配音都走这里）。
 *
 * 三件事必须由它统一持有，绝不能各写一份：
 * 1. **同一把 `running` 锁**：在任何 await 之前判定并持有，双击、图片与视频批次
 *    并发、整图运行插队都不会发生；
 * 2. **同一个 `runSeq` 世代**：reset/新批次之后旧实例的进度与收尾一律丢弃；
 * 3. **同一套上下文校验**：token 原文 + 导航目标 + 画布绑定，三者一致才写运行条。
 */
async function startBatch<P extends MediaBatchPlanLike>(
  set: RunnerSet,
  get: RunnerGet,
  plan: P,
  mode: RunMode,
  runner: (plan: P, deps: MediaBatchRunnerDeps) => Promise<MediaBatchOutcome>,
): Promise<void> {
  if (get().running) return
  const myRun = ++runSeq
  const owns = () => runSeq === myRun
  /** 确认那一刻的完整上下文：进度/收尾也只认它 */
  const inContext = () => {
    if (currentToken() !== plan.token) return false
    if (plan.navigation) {
      const nav = useProjectStore.getState().canvasId
      if (nav !== plan.navigation) return false
    }
    return isSameBinding(plan.binding)
  }
  set({
    running: true, cancelFlag: false, mode,
    total: plan.items.length, done: 0, current: '', failed: [], failureItems: [], warnings: [], skipped: 0, pending: [],
    stopped: '',
  })
  let outcome: MediaBatchOutcome | undefined
  try {
    outcome = await runner(plan, {
      progress: (patch) => {
        // 普通导航切图不会 reset：这里也必须拦，否则 A 图的标题/未确认记录
        // 会被写到 B 图的运行条上
        if (owns() && inContext()) set((s) => ({ ...s, ...patch }))
      },
      cancelled: () => get().cancelFlag || !owns(),
      owns,
    })
  } catch (error) {
    const reason = `批量生成异常中断：${error instanceof Error ? error.message : '未知错误'}`
    outcome = {
      done: 0,
      failed: [reason],
      failureItems: [{ reason }],
      warnings: [],
      pending: [],
      stopped: '批次异常结束',
    }
  } finally {
    // reset/新批次已经把这次运行作废：绝不能再写回运行条、更不能解掉新批次的锁
    if (!owns()) return
    if (!inContext()) {
      // 所属批次已经不在这个画布/账号上：只安全释放自己那把旧锁并清条
      set({
        running: false, mode: 'canvas', total: 0, done: 0, current: '',
        failed: [], failureItems: [], warnings: [], skipped: 0, pending: [], stopped: '',
      })
      return
    }
    set((s) => ({
      running: false,
      current: '',
      done: outcome?.done ?? s.done,
      failed: outcome?.failed ?? s.failed,
      failureItems: outcome?.failureItems ?? s.failureItems,
      warnings: outcome?.warnings ?? s.warnings,
      skipped: 0,
      pending: outcome?.pending ?? s.pending,
      // 批次提前结束的原因必须上屏：runMediaBatch 会给出「已停止：后续镜头未提交」
      // 「有镜头结果未确认，后续镜头未提交」这类运行器级原因，不能只留在返回值里
      stopped: outcome?.stopped ?? '',
    }))
  }
}

export const useRunner = create<RunnerStore>((set, get) => ({
  ...EMPTY,
  cancelFlag: false,

  run: async (only) => {
    if (get().running) return
    // 在任何 await 之前取得这一次运行的世代
    const myRun = ++runSeq
    const owns = () => runSeq === myRun
    /** 只写"仍然属于这次运行"的进度：reset/新实例之后旧的写一律丢弃 */
    const write = (patch: Partial<RunProgress>) => {
      if (owns()) set((s) => ({ ...s, ...patch }))
    }
    const store = useCanvasStore.getState()
    const { nodes, edges, updateNodeData, flushSave, setBalances } = useCanvasStore.getState()
    const originCanvas = store.canvasId
    // 完整上下文必须在**任何 await 之前**捕获：runnable/快照都是这一刻冻结的。
    // 若放到 flushSave 之后再取，同 ID 重新装载（canvasEpoch++）会被当成"原上下文"，
    // 于是那些已经过期的 prompt/model 照样被提交并扣费。
    const bind = canvasBinding()
    const token = currentToken()
    const navigation = useProjectStore.getState().canvasId
    /** 切到别的画布/换账号/同 ID 重新装载/批次作废之后：不再调度、也不再写状态 */
    const stillSame = () => {
      if (!owns()) return false
      if (currentToken() !== token) return false
      const now = useCanvasStore.getState()
      if (!originCanvas) return true
      if (now.canvasId !== originCanvas) return false
      if (!bind) return true
      if (!isSameBinding(bind)) return false
      const nav = useProjectStore.getState().canvasId
      return !navigation || nav === navigation
    }
    const scope = only && only.length > 0 ? new Set(only) : null
    const order = topoOrder(nodes, edges)
    if (!order) {
      write({ ...EMPTY, ...runnerFailures(['画布存在循环连线，无法确定执行顺序']) })
      return
    }

    const runnable = order.filter((n) => canRun(n, edges) && (!scope || scope.has(n.id)))
    // 没被带走的节点也要有一句人话，否则用户以为"点了运行没反应"。
    // 典型：短剧模板落下的剧本节点（内容已在里面、不需要模型）。
    const idleWarnings = order
      .filter((n) => !canRun(n, edges) && (!scope || scope.has(n.id)))
      .map((n) => {
        const why = skipReason(n, edges)
        return why ? `没跑「${n.data.title || n.id}」：${why}` : ''
      })
      .filter(Boolean)
    if (runnable.length === 0) {
      write({
        ...EMPTY,
        ...runnerFailures([
          // 一句原因，后面接"每个节点各为什么"——不拆成多条失败，
          // 否则一个节点会被数成两个失败（失败计数会骗人）。
          ['没有可执行的节点（需要先选模型并填写提示词）', ...idleWarnings].join('；'),
        ]),
      })
      return
    }

    // 防呆闸：占位/空提示词的节点本轮跳过（不标失败、不提交、不扣费），
    // 原因进警告区。全部被拦时直接结束，一个任务都不发。
    const blocked: string[] = []
    const allowed = runnable.filter((n) => {
      const reason = promptBlockReason(
        n.data,
        edges.some((e) => e.target === n.id),
      )
      if (reason) {
        blocked.push(`已跳过「${n.data.title || n.id}」：${reason}`)
        return false
      }
      return true
    })
    if (allowed.length === 0) {
      write({
        ...EMPTY,
        ...runnerFailures(blocked.length ? blocked : ['没有可执行的节点（需要先选模型并填写提示词）']),
      })
      return
    }
    const skippedWarnings = blocked.map((b) => `跳过 · ${b}`)

    // 已经有一个手动/上一轮任务在跑时再批量提交 = 重复提交 + 重复扣费
    const busyOnes = allowed.filter(
      (n) => n.data.taskId || n.data.status === 'queued' || n.data.status === 'running',
    )
    if (busyOnes.length > 0) {
      write({
        ...EMPTY,
        ...runnerFailures([
          `有 ${busyOnes.length} 个节点正在生成中（${busyOnes
            .map((n) => n.data.title || n.id)
            .join('、')}），请等它结束后再运行全部，避免重复提交与重复扣费`,
        ]),
      })
      return
    }

    set({
      running: true, cancelFlag: false, mode: 'canvas',
      total: allowed.length, done: 0, current: '', failed: [], failureItems: [], warnings: [...idleWarnings, ...skippedWarnings], skipped: idleWarnings.length + blocked.length, pending: [],
      stopped: '',
    })
    try {
      await flushSave()
    } catch (error) {
      write({
        ...EMPTY,
        ...runnerFailures([`画布未保存，已停止运行：${error instanceof Error ? error.message : '请重试'}`]),
      })
      return
    }
    // 保存期间同 ID 重新装载/换账号也要立刻停：快照已经不属于现在这张图
    if (!stillSame()) {
      write({
        ...EMPTY,
        ...runnerFailures(['画布或账号已变化，已停止运行（没有提交任何任务）']),
      })
      return
    }

    const failed: string[] = []
    const failureItems: RunFailure[] = []
    const addNodeFailure = (nodeId: string, reason: string) => {
      failed.push(reason)
      failureItems.push({ reason, nodeId })
    }
    // 起点就带上"这一轮没跑谁"：批次跑完时会用这个数组整体覆盖 initWarnings，
    // 原来这里从空数组起，等于把刚才算出来的跳过原因全丢了（用户只看到「本轮 1/1」）。
    const warnings: string[] = [...idleWarnings, ...skippedWarnings]
    let done = 0

    /** 本轮提前结束的原因（停止后续）：同样要上屏，不能只留一个"本轮 2/5" */
    let stoppedReason = ''
    for (let i = 0; i < allowed.length; i++) {
      // 停止（或已切画布/批次作废）后剩余节点一律不提交
      if (get().cancelFlag || !stillSame()) {
        stoppedReason = get().cancelFlag
          ? '已停止：后续节点不再提交，正在取消还没交给上游的任务'
          : '画布或账号已变化：后续节点未提交'
        break
      }
      const node = allowed[i]
      const title = node.data.title || node.id
      write({ current: title })
      try {
        // 上一节点完成后读最新状态，同时保留本轮未执行的已有素材。
        const current = useCanvasStore.getState()
        const inputs = collectInputs(node.id, current.nodes, current.edges)
        if (inputs.errors.length) throw new Error(inputs.errors.join('；'))
        if (node.data.kind === 'transcribe' && !inputs.referenceIds.length) throw new Error('请连接音频节点或选择音频素材')
        if (node.data.taskId || node.data.status === 'running' || node.data.status === 'queued') {
          throw new Error('该节点已有任务在运行，已跳过以免重复提交')
        }
        // 按**该节点选中的模型**判定钱包：付费欠款不拖累免费节点，
        // 免费用完时按服务端规则半价转付费兜底（窗口未开/双不足才拦）
        const chosen = useCanvasStore.getState().models.find(
          (m) => String(m.uid ?? m.id) === node.data.modelId,
        )
        const gate = walletGate(chosen, {
          credits: useCanvasStore.getState().credits,
          freeCredits: useCanvasStore.getState().freeCredits,
          windowOpen: useCanvasStore.getState().freeWallet?.window_open,
        })
        if (gate.blocked) throw new Error(gate.message)
        if (gate.notice) warnings.push(`${title}：${gate.notice}`)
        updateNodeData(node.id, { status: 'running' })
        const requestParams = generationRequestParams(node.data, chosen)
        const res = await generate(
          node.id,
          node.data.modelId!,
          node.data.prompt ?? '',
          inputs.referenceIds,
          requestParams.size,
          node.data.voice,
          requestParams.duration,
        )
        // 记住任务 id：刷新后靠它恢复轮询，节点不会变成"永远运行中"
        // 新一轮任务开始：清掉上一轮遗留的结算警告
        if (stillSame()) {
          useCanvasStore.getState().updateNodeData(node.id, {
            status: 'queued', taskId: res.task_id, billingWarning: undefined,
          })
          clearNodeFailure(node.id)
          // 任务通知：批量路径此前不建通知，「1 个失败」点开任务详情是空的
          const modelLabel = useCanvasStore.getState().models.find(
            (m) => String(m.uid ?? m.id) === node.data.modelId,
          )?.display_name ?? node.data.modelId ?? ''
          useTaskStore.getState().add({
            id: res.task_id,
            nodeId: node.id,
            nodeTitle: node.data.title || node.id,
            modelId: modelLabel,
          })
          // 回执里两个钱包的真实余额（服务端字段与通道无关）
          const now = useCanvasStore.getState()
          const next = receiptBalances(res, { credits: now.credits, freeCredits: now.freeCredits })
          setBalances(next.credits, next.freeCredits)
        }
        const result = await waitTask(res.task_id)
        refreshBalance(stillSame)
        if (result.assetId) {
          if (stillSame()) {
            useCanvasStore.getState().updateNodeData(node.id, {
              status: 'succeeded',
              assetId: result.assetId,
              taskId: undefined,
              billingWarning: result.warning,
            })
            useTaskStore.getState().update(res.task_id, {
              status: 'succeeded', billingWarning: result.warning,
            })
            scheduleAutoDismiss(res.task_id)
            clearNodeFailure(node.id)
          }
          if (result.warning) warnings.push(`${title}：${result.warning}`)
        } else {
          const humanError = friendlyUpstreamError(result.error, '未返回产物')
          addNodeFailure(node.id, `${title}：${humanError}`)
          if (stillSame()) {
            useCanvasStore.getState().updateNodeData(node.id, {
              status: 'failed', taskId: undefined, billingWarning: undefined,
            })
            useTaskStore.getState().update(res.task_id, {
              status: 'failed',
              errorCode: result.errorCode ?? undefined,
              errorMessage: result.error,
            })
            // 节点上也要留下原因：批量跑完用户看到的是节点，不是 toast
            setNodeFailure(node.id, { message: result.error, code: result.errorCode }, '未返回产物')
          }
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : '未知错误'
        addNodeFailure(node.id, `${title}：${message}`)
        // 用户已经切走画布/批次已作废：不要把这些状态写到别的画布的节点上
        if (stillSame()) {
          useCanvasStore.getState().updateNodeData(node.id, {
            status: 'failed', taskId: undefined, billingWarning: undefined,
          })
          setNodeFailure(node.id, { message })
        }
      }

      done = i + 1
      write({ done, failed: [...failed], failureItems: [...failureItems] })
    }

    if (!stillSame()) {
      // 画布/账号已经换了：不要把这张图的标题、失败项写到运行条上
      write({
        running: false, total: 0, done: 0, current: '', failed: [], failureItems: [],
        warnings: [], skipped: 0, pending: [], stopped: '', mode: 'canvas',
      })
      return
    }
    write({
      running: false, done, current: '', failed, failureItems, warnings, stopped: stoppedReason,
      // 没跑的那几个在收尾时也要留痕：否则「本轮 1/1」看起来像画布只有一个节点
      skipped: idleWarnings.length + blocked.length,
    })
  },

  /**
   * 分镜表 → 批量出图。
   *
   * 与 `run` **共用同一把 `running` 锁与同一个世代**，批次本体由 `runImageBatch`
   * 执行（受护内核见 `runMediaBatch`），这里只把"是图片批次"这件事告诉启动器。
   */
  runStoryboardImages: async (plan) => startBatch(set, get, plan, 'images', runImageBatch),

  /**
   * 分镜表 → 批量出视频。
   *
   * 与整图运行、图片批次**共用同一套锁/世代/停止语义**：任何时刻只有一处在跑，
   * 停止只停后续镜头，当前已提交的任务仍等真实终态。
   */
  runStoryboardVideos: async (plan) => startBatch(set, get, plan, 'videos', runVideoBatch),

  /**
   * 分镜表 → 批量生成配音。
   *
   * 与整图运行、图片/视频批次**共用同一套锁/世代/停止语义**：任何时刻只有一处在跑，
   * 停止只停后续镜头，当前已提交的任务仍等真实终态。
   */
  runStoryboardAudios: async (plan) => startBatch(set, get, plan, 'audios', runAudioBatch),

  /**
   * 停止后续：先翻本地标志让运行循环不再提交新节点，同时向服务端逐条取消
   * 已经在跑/排队但**还没交给上游**的任务（能取消就退款）。
   *
   * 运行条的收尾文字先由循环写「正在取消…」，等这张取消清单落地后再覆盖成具体条数 ——
   * 它是本轮提前结束的唯一事实来源，不能只留一个「本轮 2/5」。
   */
  cancel: () => {
    set({ cancelFlag: true })
    void cancelInFlightTasks().then((note) => {
      if (note) set((s) => ({ ...s, stopped: note }))
    })
  },
  reset: () => {
    // 让所有在飞的旧实例失效：它们的 await 回来时不再能写进度或余额
    runSeq++
    set({ ...EMPTY })
  },
}))
