import type { CanvasNodeData } from '@huabu/shared'
import { useEffect, useState } from 'react'

import { ApiError, cancelTask, refreshBalances } from '@/api/client'
import { reconcileLoadedTasks } from '@/canvas/reconcileTasks'
import { FormDialog } from '@/components/FormDialog'
import { useCanvasStore } from '@/store/canvas'
import { useTaskStore } from '@/task/store'

/**
 * 取消结果提示在徽标行里停留多久。
 *
 * 取 8s：够读完「已提交给上游，取消不了，会正常结算」这种长句，又不至于
 * 把徽标行长期撑宽——徽标层是常驻层，不能变成一个越堆越长的消息栏。
 */
const STOP_NOTE_MS = 8000

type StopNoteTone = 'ok' | 'warn' | 'error'

/**
 * 状态文案：只说真实状态，不编造进度百分比。
 * 「排队中」与「生成中」是两件事——前者还在等 worker 领任务，后者上游已经开跑。
 */
export const STATUS_TEXT: Record<CanvasNodeData['status'], string> = {
  idle: '待生成',
  queued: '排队中',
  running: '生成中',
  succeeded: '已生成',
  failed: '生成失败',
}

/**
 * 生成中已用时（秒）。
 *
 * 服务端没有下发任务开始时间（`CanvasNodeData` 里只有 taskId），所以起点取
 * **本机第一次看到 running 的那一刻**：刷新页面后计数会从头开始，这是个粗略但
 * 诚实的口径——不假装知道服务端已经跑了多久。
 */
export function useElapsedSeconds(active: boolean): number {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    if (!active) {
      setSeconds(0)
      return
    }
    const startedAt = Date.now()
    setSeconds(0)
    const timer = window.setInterval(() => {
      setSeconds(Math.floor((Date.now() - startedAt) / 1000))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return seconds
}

/**
 * 节点卡第二层：状态徽标。
 *
 * 为什么单独成层：原先把状态塞在标题行右侧的 `.nc-live-status` 里，只有
 * 排队/生成两个状态才出现，一出现就把标题挤窄、消失后标题又跳回去；
 * 而「已生成 / 生成失败 / 待生成」在收起态只能靠摘要里的小 chip 才能看到。
 * 现在这一层常驻，位置固定在标题之下、作品之上，眼睛每次落到同一个地方。
 *
 * 节点级「取消」：走服务端 `POST /api/tasks/{id}/cancel`，只有**还没提交给上游**
 * 的任务能取消（预扣积分全额退回）。四种结果各自的处置：
 * - 200：清掉 taskId、状态回落、收掉任务通知，提示「已取消，退回 N 积分」；
 * - 409 `task_already_submitted`：上游已经开跑，取消不了——**taskId 必须留着**，
 *   状态继续跟随，否则用户会以为任务凭空消失了；
 * - 409 `task_not_cancellable` / 404：任务其实已经结束，交给加载期同款对账
 *   （`reconcileLoadedTasks`）把真实终态和产物补回来；
 * - 网络错误：什么都没发生，taskId 留着，提示重试。
 */
export function NodeStatusBadge({
  nodeId,
  status,
}: {
  nodeId?: string
  status: CanvasNodeData['status']
}) {
  const live = status === 'queued' || status === 'running'
  const seconds = useElapsedSeconds(status === 'running')
  const [stopOpen, setStopOpen] = useState(false)
  /** 取消结果的一次性轻提示：留在徽标行里，几秒后自己消失，不弹窗打断 */
  const [note, setNote] = useState<{ tone: StopNoteTone; text: string } | null>(null)
  /** 只订阅这一个字段：拖动画布时 nodes 每帧都在变，不要在这里订阅整个数组 */
  const taskId = useCanvasStore((s) =>
    nodeId ? s.nodes.find((node) => node.id === nodeId)?.data.taskId : undefined,
  )

  useEffect(() => {
    if (!note) return
    const timer = window.setTimeout(() => setNote(null), STOP_NOTE_MS)
    return () => window.clearTimeout(timer)
  }, [note])

  async function requestCancel() {
    if (!nodeId) return
    const state = useCanvasStore.getState()
    const node = state.nodes.find((item) => item.id === nodeId)
    const runningTaskId = node?.data.taskId
    if (!runningTaskId) return
    try {
      const result = await cancelTask(runningTaskId)
      const refunded = typeof result?.refunded === 'number' ? result.refunded : 0
      // 有产物就退回「已生成」，没有产物就是「待生成」——不凭感觉编一个中间态
      state.updateNodeData(nodeId, {
        status: node?.data.assetId ? 'succeeded' : 'idle',
        taskId: undefined,
      })
      // 任务通知也收掉：节点已经不再等它，留一条永远停在「排队中」的通知只会误导
      useTaskStore.getState().dismiss(runningTaskId)
      setNote({ tone: 'ok', text: refunded > 0 ? `已取消，退回 ${refunded} 积分` : '已取消' })
      // 退款动的是钱包：余额不跟着刷，顶栏胶囊会停在旧数字
      void refreshBalances()
    } catch (error) {
      const code = error instanceof ApiError ? error.code : ''
      const notFound = error instanceof ApiError && error.status === 404
      if (code === 'task_already_submitted') {
        setNote({ tone: 'warn', text: '已提交给上游，取消不了，会正常结算' })
      } else if (code === 'task_not_cancellable' || notFound) {
        setNote({ tone: 'warn', text: '任务已结束' })
        // 已结束的任务必须向服务端要真实终态：产物或失败原因都在任务记录里
        reconcileLoadedTasks()
      } else {
        setNote({ tone: 'error', text: '取消失败，请重试' })
      }
    }
  }

  return (
    <>
      <div className="nc-status-bar" data-testid="node-status-badge" data-status={status}>
        <span className="nc-status-dot" aria-hidden="true" />
        <span className="nc-status-text">
          {status === 'running' ? `${STATUS_TEXT.running} · ${seconds} 秒` : STATUS_TEXT[status]}
        </span>
        {note && (
          <span
            className="nc-stop-note"
            data-testid="node-stop-note"
            data-tone={note.tone}
            role="status"
          >
            {note.text}
          </span>
        )}
        {live && nodeId && taskId && (
          <button
            type="button"
            className="nc-stop nodrag"
            data-testid="node-stop"
            onClick={() => setStopOpen(true)}
            title="取消这条任务（排队阶段可取消，预扣积分全额退回）"
          >
            取消
          </button>
        )}
      </div>
      {stopOpen && (
        <FormDialog
          mode="confirm"
          title="取消这条生成任务？"
          description="任务还在服务端排队、尚未提交给上游：取消成功后本次预扣的积分会全额退回。已经交给上游的任务取消不了，会在服务端正常结算。"
          confirmLabel="取消任务"
          cancelLabel="继续等待"
          busyLabel="取消中…"
          errorFallback="取消失败，请重试"
          onClose={() => setStopOpen(false)}
          onSubmit={requestCancel}
        />
      )}
    </>
  )
}
