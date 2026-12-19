/**
 * 加载后任务对账：把"服务端已有终态、节点却还挂着排队/运行中"的节点救回来。
 *
 * 为什么需要它：waitTask（runnerStore）只轮询**本次批次**提交的任务；
 * PromptPanel 只在面板打开时轮询。页面刷新 / 重开应用 / 换设备后，节点上
 * 存着的 taskId 没有任何人对账——任务在服务端早已失败（worker 收割、上游
 * 报错），节点却永远显示"排队中"，而且被 runnerStore 的"已有任务在运行"
 * 检查挡住，连重跑都不行。runnerStore 里"记住任务 id：刷新后靠它恢复轮询"
 * 的承诺，由本模块兑现。
 *
 * 语义：
 * - succeeded → 回写产物与结算警告；
 * - failed    → 回写失败态并解锁重跑，同时把上游原因写进任务通知（见 `syncNotice`）；
 * - pending/running → 接管轮询直到终态（服务端 deadline + worker 回收保证终态），
 *   期间节点被别处解决（taskId 被清）或画布切换（节点不在了）就静默退出；
 * - 404 → 任务已不存在（换账号后的旧 taskId 等）：判失败，解锁重跑；
 * - 其它错误（网络抖动/401）→ 重试，连续 15 次仍失败就放弃（下次加载再对账）。
 */

import { ApiError, getTask, refreshBalances } from '@/api/client'
import { claimTaskPoll, releaseTaskPoll } from '@/task/taskPollLease'
import { useTaskStore } from '@/task/store'
import { clearNodeFailure, setNodeFailure, type NodeFailureInput } from './nodeFailure'
import {
  balancesRevision,
  canvasBinding,
  isSameBinding,
  useCanvasStore,
  type CanvasBinding,
} from '@/store/canvas'

const DEFAULT_POLL_MS = 2000
/** 连续请求失败上限：超过就放弃本轮对账（节点保持原状，下次加载再来） */
const MAX_CONSECUTIVE_ERRORS = 15

/** 进行中的对账循环（按 taskId 去重：并发挂载/重复 load 只起一个） */
const inFlight = new Set<string>()

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 节点还挂着这个任务吗？taskId 被清/被换、或节点已随画布切换消失，都算不再拥有。
 *
 * 光比 nodeId + taskId **不够**：对账循环可能跨越几秒到几分钟（退避最长 16s 一拍），
 * 这段时间里用户可能重新装载同一张图、切到别的画布、甚至换个账号登录。那些情况下
 * 节点 id 与 taskId 都可能原样还在（id 是节点自身 id，taskId 是"这条回执的身份"），
 * 于是装载**之前**发出的 getTask 回执会照样落到**之后**的画布上 —— 换账号时更是把
 * 上一个账号的产物写进新账号的画布。
 *
 * 所以这里与 `PromptPanel.pollTask` 用**同一套**归属判定：`canvasBinding()` +
 * `isSameBinding()`（会话、画布、保存世代、画布世代、token 原文四者齐全）。不另立
 * 第二个纪元 —— 两处口径一旦分叉，就会出现"面板判它过期、对账判它有效"的裂脑。
 * 发起时没有绑定（无画布/无身份，例如纯单测）就一直要求"仍然没有"，与面板一致。
 */
function stillOwns(nodeId: string, taskId: string, bind: CanvasBinding | null): boolean {
  const node = useCanvasStore.getState().nodes.find((n) => n.id === nodeId)
  if (!node || node.data.taskId !== taskId) return false
  return bind ? isSameBinding(bind) : canvasBinding() === null
}

/**
 * 本轮对账里是否已经发生过一次真正的写回（余额快照需要重取）。
 * 退款/补扣只可能发生在终态写回那一刻，所以"刷余额"跟着写回走，而不是每次轮询都刷。
 */
let balancesDirty = false

/**
 * 余额刷新合并：一批 20 个任务同轮收终态，只刷一次余额。
 *
 * 之前每个终态各刷一次 —— 服务端要按 20 个任务逐个重算钱包，前端则是 20 个并发请求。
 * 现在等**最后一个**任务的对账循环退出时统一刷一次（`inFlight` 空了就说明这一轮收完了）。
 */
function flushBalances(): void {
  if (!balancesDirty) return
  balancesDirty = false
  // `refreshBalances()` 只是个 GET：**它自己不写 store**。原来这里 `void
  // refreshBalances()` 等于把退款后的真实余额取回来又扔掉，界面停在旧数字上 ——
  // 这段"终态后刷余额"的代码此前从未执行过，所以没人发现它漏了最后一步。
  // 写法与 `PromptPanel.refreshBalance` 同口径：落库前比一次余额版本号，
  // 有更晚的余额写入就不把这份快照盖回去。
  const revision = balancesRevision()
  void refreshBalances()
    .then((snap) => {
      if (!snap) return
      if (balancesRevision() !== revision) return
      useCanvasStore.getState().setBalances(snap.credits, snap.freeCredits, snap.freeWallet)
    })
    .catch(() => {})
}

/**
 * 把终态写进任务通知（通知抽屉/浮层读的就是它）。
 *
 * 为什么对账也要写：面板轮询（`PromptPanel`）自己会写通知并在面板派生译文，
 * 但对账**可能先到或者独自在场** —— 用户关掉弹窗、或加载后直接展开一个排队节点时，
 * 对账先 claim 了任务，面板随后 `claimTaskPoll` 拿到 null 就不再轮询。此时如果对账
 * 只把节点状态从 queued 改成 failed，用户看到的就是光秃秃的"失败"两个字，看不到
 * 上游原因（"上游繁忙（排队已满）"这类）。所以失败信息必须由**写回的人**一起写。
 *
 * 通知只保存服务端原文；节点原因、Toast 与详情“可能的原因”在展示时统一翻译。
 *
 * 下面补通知时按 nodeId 回查节点，**不必再加存在性校验**：调用点只有 `writeBack`
 * 末尾一处，那里前面刚跑过 `stillOwns`（节点存在且 taskId 相等、绑定未变）与紧跟的
 * `nodes.find` 二次确认，**两者到此处之间没有 `await`**，JS 单线程不会插进别的写回，
 * 所以这里查到的必然是一个当场活着的节点。加一层校验只会把"为什么它成立"埋掉。
 */
function syncNotice(
  nodeId: string,
  taskId: string,
  patch: { status: 'succeeded' | 'failed'; billingWarning?: string; errorCode?: string; errorMessage?: string },
): void {
  const tasks = useTaskStore.getState()
  // 通知可能压根不存在（弹窗关了、或者这条任务是在别的设备上发起的）——
  // 那就先补一条，字段形状与 runnerStore 建通知时一致。
  if (!tasks.notices.some((n) => n.id === taskId)) {
    const canvas = useCanvasStore.getState()
    const node = canvas.nodes.find((n) => n.id === nodeId)
    const modelLabel = canvas.models.find(
      (m) => String(m.uid ?? m.id) === node?.data.modelId,
    )?.display_name ?? node?.data.modelId ?? ''
    tasks.add({
      id: taskId,
      nodeId,
      nodeTitle: node?.data.title || nodeId,
      modelId: modelLabel,
    })
  }
  useTaskStore.getState().update(taskId, {
    status: patch.status,
    billingWarning: patch.billingWarning,
    errorCode: patch.errorCode,
    errorMessage: patch.errorMessage,
  })
}

function writeBack(
  nodeId: string,
  taskId: string,
  patch: {
    status: 'succeeded' | 'failed'
    assetId?: string
    billingWarning?: string
    errorCode?: string
    errorMessage?: string
    /**
     * 失败原因（上游原文），只在 `status: 'failed'` 时用。
     *
     * 写回节点的人必须把原因一起写到节点上：`PromptPanel` 收起、或用户从来没展开过
     * 这个节点时，节点上原来只有"生成失败"四个字，而服务端 `errorMessage` 原文只进任务通知，
     * 3 秒后 toast 消失就什么都不剩了。
     */
    failure?: NodeFailureInput
  },
  bind: CanvasBinding | null,
): void {
  if (!stillOwns(nodeId, taskId, bind)) return
  const node = useCanvasStore.getState().nodes.find((n) => n.id === nodeId)
  if (!node) return
  const next = {
    status: patch.status,
    assetId: patch.assetId,
    // 终态后 taskId 必须清掉：它是"运行中"的判定依据，不清就无法重跑
    taskId: undefined as string | undefined,
    billingWarning: patch.billingWarning,
  }
  // 该守卫在本实现下**不可达**（不是"目前走不到"，是逻辑上不可能成立）：
  // 进入本函数的前提 `stillOwns` 要求 `node.data.taskId === taskId`（一个字符串），
  // 而下面 `unchanged` 的四项之一要求 `node.data.taskId === undefined` —— 两者互斥。
  // 保留它是因为将来若把"清 taskId"与"写状态"拆成两次写，这条会立刻承重；
  // **目前它不承担任何用户可见的差别**，删掉也不会有任何用例变红。
  const unchanged = node.data.status === next.status
    && node.data.assetId === next.assetId
    && node.data.taskId === undefined
    && node.data.billingWarning === next.billingWarning
  if (unchanged) return
  useCanvasStore.getState().updateNodeData(nodeId, next)
  syncNotice(nodeId, taskId, patch)
  // 节点上的理由与节点状态同源同刻：成功就抹掉旧理由，失败就写上这次的原因
  if (patch.status === 'succeeded') clearNodeFailure(nodeId)
  else if (patch.failure) setNodeFailure(nodeId, patch.failure)
  balancesDirty = true
}

async function reconcileNode(
  nodeId: string,
  taskId: string,
  pollMs: number,
  bind: CanvasBinding | null,
): Promise<void> {
  if (inFlight.has(taskId)) return
  // 已经有人盯着这个任务（节点面板展开时它自己 2s 一拍）就让位：面板写回时还要
  // 顺手刷新余额、写结算警告、翻译上游错误，对账抢先写回会把这几件事一起吃掉 ——
  // 表现是"余额停在旧数字"，而不是任何一行报错。见 `task/taskPollLease.ts`。
  const lease = claimTaskPoll(taskId)
  if (!lease) return
  inFlight.add(taskId)
  try {
    let errors = 0
    let polls = 0
    for (;;) {
      let task
      try {
        task = await getTask(taskId)
        errors = 0
      } catch (error) {
        // 任务已不存在（典型：换账号后残留的旧 taskId）：判死并解锁重跑
        if (error instanceof ApiError && error.status === 404) {
          // 这不是上游报错，是"服务端已经查不到这个任务"（被清理、或换了账号）：
          // 规则表里没有这种情形，所以显式给一句人话 + 一条出路（去任务中心看历史），
          // 别让用户对着"生成失败"四个字发呆。
          writeBack(nodeId, taskId, {
            status: 'failed',
            failure: {
              message: '这个任务在服务端已经查不到了（可能被清理，或换了账号登录）',
              // 同一句话当第一行：这不是上游报错，规则表里没有条目，兜底句也太笼统
              fallback: '这个任务在服务端已经查不到了（可能被清理，或换了账号登录）',
              action: '到「任务中心」看看这条任务的记录；需要的话重新生成一次。',
            },
          }, bind)
          return
        }
        // 401/403：token 无效或过期，写状态没有意义，直接放弃本轮
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return
        if (++errors >= MAX_CONSECUTIVE_ERRORS) return
        await sleep(pollMs)
        continue
      }
      // 空回执（服务端 204、中间层吞了 body、桩件没配）：当成一次偶发失败走退避，
      // 别让 `task.status` 直接抛成 unhandled rejection 把整轮对账炸掉。
      if (!task || typeof task.status !== 'string') {
        if (++errors >= MAX_CONSECUTIVE_ERRORS) return
        await sleep(pollMs)
        continue
      }
      if (!stillOwns(nodeId, taskId, bind)) return
      if (task.status === 'succeeded') {
        writeBack(nodeId, taskId, {
          status: 'succeeded',
          assetId: task.asset_id ?? undefined,
          billingWarning: task.billing?.warning ?? undefined,
        }, bind)
        return
      }
      if (task.status === 'failed') {
        writeBack(nodeId, taskId, {
          status: 'failed',
          errorCode: task.error_code ?? undefined,
          errorMessage: task.error_message ?? undefined,
          // 原文 + 码都给：有的行只有 code（`video_queue_full`），有的只有长句
          failure: { message: task.error_message, code: task.error_code },
        }, bind)
        return
      }
      // 还没终态：退避轮询（长任务别一直打 2 秒一拍）
      await sleep(polls < 10 ? pollMs : polls < 40 ? pollMs * 3 : pollMs * 8)
      polls++
      if (!stillOwns(nodeId, taskId, bind)) return
    }
  } finally {
    inFlight.delete(taskId)
    releaseTaskPoll(taskId, lease)
    // 这一轮（同一次扫描拉起的若干个任务）全部收完了，才统一刷一次余额
    if (inFlight.size === 0) flushBalances()
  }
}

/**
 * 仅测试：把"这一轮要不要刷余额"的标记清掉。
 *
 * 不清 `inFlight` —— 那是正在飞的真实请求，测试里清掉会让同一个任务被重复轮询，
 * 掩盖"两个人同时盯一个任务"这类真问题。余额标记则相反：它是**跨用例泄漏源**
 * （上一个用例写过终态就会置 true），留着会让"只刷一次"的断言在别的用例里失真。
 */
export function resetReconcileState(): void {
  balancesDirty = false
}

/**
 * 扫描当前画布里"挂着 taskId 且状态仍是 queued/running"的节点，逐个对账。
 * 在 loadFromServer 之后调用（fire-and-forget，不阻塞画布渲染）。
 */
export function reconcileLoadedTasks(options?: { pollMs?: number }): void {
  const pollMs = options?.pollMs ?? DEFAULT_POLL_MS
  // 一次扫描只取一次凭据：这一轮里所有任务的对账都归属"扫描发生时的这个画布/会话"，
  // 之后任何一次重新装载/切图/换账号都会让 `isSameBinding` 失效，写回随之作废。
  const bind = canvasBinding()
  for (const node of useCanvasStore.getState().nodes) {
    const taskId = node.data.taskId
    if (!taskId) continue
    if (node.data.status !== 'queued' && node.data.status !== 'running') continue
    void reconcileNode(node.id, taskId, pollMs, bind)
  }
}
