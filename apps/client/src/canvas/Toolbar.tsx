import { useReactFlow, useStore } from '@xyflow/react'
import { useEffect, useRef, useState } from 'react'

import { getTask, listOperators, operate, refreshBalances } from '@/api/client'
import { FormDialog } from '@/components/FormDialog'
import { useCanvasStore } from '@/store/canvas'
import { paidDebtHint, receiptBalances } from './balances'
import { clearNodeFailure, setNodeFailure } from './nodeFailure'
import {
  ContactSheetAction,
  type ContactSheetActionProps,
} from './contact-sheet/ContactSheetAction'
import { ExportAction } from './export/ExportAction'
import { applyImageTransform } from './transform/applyTransform'
import AudioTransformDialog from './transform/AudioTransformDialog'
import { scheduleAutoDismiss, useTaskStore } from '@/task/store'

import './Toolbar.css'

/** 算子固定走付费钱包：首帧及拉取失败时用本地兜底，挂载后从服务端 /api/operators 同步单源报价 */
const FALLBACK_OPERATORS = [
  { key: 'upscale', label: '高清', points: 10 },
  { key: 'angle', label: '多角度', points: 12 },
  { key: 'variation', label: '变体', points: 8 },
]
const HALF_WIDTH = 170

export function Toolbar() {
  const selectedNodes = useStore((s) => s.nodes.filter((n) => n.selected))
  const selected = selectedNodes[0]
  /**
   * 拼合入口用的还是这同一份 `selectedNodes`：入口能不能出现由它自己按"图片 + 有产物"
   * 判断。这里补一次类型断言而不是再取一次选中：React Flow 的 store 把 `data` 定型成
   * `Record<string, unknown>`，而这份 store 只装 `CanvasNode`；两份选中来源在
   * "点选 + 框选混合"时会出现一份有、一份没有的错位。
   */
  const sheetSelection = selectedNodes as unknown as ContactSheetActionProps['selected']
  const transform = useStore((s) => s.transform)
  const addNode = useCanvasStore((s) => s.addNode)
  const duplicateSelection = useCanvasStore((s) => s.duplicateSelection)
  const pasteClipboard = useCanvasStore((s) => s.pasteClipboard)
  const clipboard = useCanvasStore((s) => s.clipboard)
  const copySelection = useCanvasStore((s) => s.copySelection)
  const deleteNodes = useCanvasStore((s) => s.deleteNodes)
  const updateNodeData = useCanvasStore((s) => s.updateNodeData)
  const setBalances = useCanvasStore((s) => s.setBalances)
  const credits = useCanvasStore((s) => s.credits)
  const addNotice = useTaskStore((s) => s.add)
  const updateNotice = useTaskStore((s) => s.update)
  const anchorRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const [bounds, setBounds] = useState({ width: 0 })
  const [toolbarWidth, setToolbarWidth] = useState(HALF_WIDTH * 2)
  const [busy, setBusy] = useState(false)
  const [audioDialog, setAudioDialog] = useState(false)
  const [transformError, setTransformError] = useState<string | null>(null)
  const [operators, setOperators] = useState(FALLBACK_OPERATORS)
  /** 待确认的付费算子：点钮先问一句，确认后才真的扣费跑任务（计划书 C5） */
  const [pendingOp, setPendingOp] = useState<(typeof FALLBACK_OPERATORS)[number] | null>(null)

  useEffect(() => {
    let cancelled = false
    void listOperators()
      .then((rows) => {
        if (cancelled || !Array.isArray(rows) || rows.length === 0) return
        setOperators(rows.map((op) => ({ key: op.key, label: op.label, points: op.credit_rate })))
      })
      .catch(() => {
        /* 报价拉取失败时静默保留兜底值，不阻断工具栏使用 */
      })
    return () => {
      cancelled = true
    }
  }, [])

  /** 算子也会退款/扣费：终态后同步两个钱包的真实余额 */
  function refreshBalance() {
    void refreshBalances().then((snap) => {
      if (snap) setBalances(snap.credits, snap.freeCredits, snap.freeWallet)
    })
  }

  useEffect(() => {
    const el = anchorRef.current?.parentElement
    if (!el) return
    const measure = () => setBounds({ width: el.clientWidth })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const el = toolbarRef.current
    if (!el) return
    const measure = () => setToolbarWidth(el.getBoundingClientRect().width)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [selected?.id, selected?.data.assetId, selected?.data.kind])

  if (!selected) return <div ref={anchorRef} style={{ display: 'none' }} />

  const [tx, ty, zoom] = transform
  const nodeWidth = selected.measured?.width ?? 350
  const rawLeft = selected.position.x * zoom + tx + (nodeWidth * zoom) / 2
  const halfWidth = toolbarWidth / 2
  const left = bounds.width > 0
    ? toolbarWidth >= bounds.width - 16
      ? bounds.width / 2
      : Math.min(Math.max(rawLeft, halfWidth + 8), bounds.width - halfWidth - 8)
    : rawLeft
  const top = Math.max(selected.position.y * zoom + ty - 44, 8)
  const inDebt = credits < 0
  /** 算子只认付费钱包：图片节点有产物就能看到入口，欠费时置灰而不是消失 */
  const hasOperatorEntry = Boolean(selected.data.assetId) && selected.data.kind === 'image'
  /** 本地变换（不扣费）：图片有产物可旋转/镜像，音频有产物可裁剪/变速 */
  const hasLocalTransform = Boolean(selected.data.assetId)
    && (selected.data.kind === 'image' || selected.data.kind === 'audio')

  async function runImageTransform(label: string, transform: { op: 'rotate'; angle: 90 } | { op: 'mirror'; direction: 'h' | 'v' }) {
    if (!selected || busy) return
    setBusy(true)
    try {
      const result = await applyImageTransform(selected as never, transform, label)
      if (!result.ok) setTransformError(result.message ?? '变换失败')
    } catch {
      setTransformError('变换失败')
    } finally {
      setBusy(false)
    }
  }

  async function run(opKey: string, label: string) {
    if (!selected || busy) return
    const source = selected
    if (!source.data.assetId) return
    setBusy(true)
    try {
      const id = addNode('image', {
        x: source.position.x + (source.measured?.width ?? 350) + 60,
        y: source.position.y,
      })
      updateNodeData(id, { title: `${label} · ${source.data.title}` })
      await useCanvasStore.getState().flushSave()

      const res = await operate(id, opKey, source.id)
      // 算子是付费算子，回执里同时带付费与免费余额
      const now = useCanvasStore.getState()
      const next = receiptBalances(res, { credits: now.credits, freeCredits: now.freeCredits })
      setBalances(next.credits, next.freeCredits)
      updateNodeData(id, { status: 'queued', taskId: res.task_id })
      addNotice({
        id: res.task_id,
        nodeId: id,
        nodeTitle: `${label} · ${source.data.title}`,
        modelId: label,
      })

      // 轮询到完成为止
      const timer = window.setInterval(async () => {
        try {
          const task = await getTask(res.task_id)
          if (task.status === 'succeeded') {
            window.clearInterval(timer)
            updateNodeData(id, { status: 'succeeded', assetId: task.asset_id ?? undefined, taskId: undefined })
            updateNotice(res.task_id, { status: 'succeeded' })
            scheduleAutoDismiss(res.task_id)
            clearNodeFailure(id)
            setBusy(false)
            refreshBalance()
          } else if (task.status === 'failed') {
            window.clearInterval(timer)
            updateNodeData(id, { status: 'failed', taskId: undefined })
            updateNotice(res.task_id, {
              status: 'failed',
              errorCode: task.error_code ?? undefined,
              errorMessage: task.error_message ?? '算子执行失败',
            })
            setNodeFailure(id, { message: task.error_message, code: task.error_code }, '算子执行失败')
            setBusy(false)
            refreshBalance()
          }
        } catch {
          /* 轮询偶发失败继续 */
        }
      }, 2000)
    } catch {
      setBusy(false)
    }
  }

  return (
    <div ref={anchorRef} style={{ display: 'contents' }}>
      <div
        ref={toolbarRef}
        className="nt-bar"
        role="toolbar"
        aria-label="节点操作工具栏"
        style={{
          left,
          top,
          maxWidth: bounds.width > 0 ? Math.max(0, bounds.width - 16) : undefined,
        }}
      >
        {hasOperatorEntry &&
          operators.map((op) => (
            /*
             * 价格写在钮面上，不再藏在 title 里：这三个钮点一下就从付费钱包扣钱，
             * 花多少必须在点之前看得见（计划书 C5）。点完还要过一次轻确认。
             */
            <button
              key={op.key}
              type="button"
              className="nt-btn"
              data-testid={`operator-${op.key}`}
              disabled={busy || inDebt}
              onClick={() => setPendingOp(op)}
              title={`${op.label} · 付费算子 ${op.points} 积分（点击后确认，不会直接扣费）${inDebt ? `；${paidDebtHint(credits)}` : ''}`}
            >
              <span>{op.label}</span>
              <span className="nt-op-price">
                {op.points}
              </span>
            </button>
          ))}
        {hasLocalTransform && selected.data.kind === 'image' && (
          <>
            {hasOperatorEntry && <div className="nt-sep" aria-hidden="true" />}
            <button type="button" className="nt-btn" disabled={busy} onClick={() => void runImageTransform('旋转', { op: 'rotate', angle: 90 })} title="旋转 90°（本地变换，不扣积分）">
              旋转
            </button>
            <button type="button" className="nt-btn" disabled={busy} onClick={() => void runImageTransform('水平镜像', { op: 'mirror', direction: 'h' })} title="水平镜像（本地变换，不扣积分）">
              水平镜像
            </button>
            <button type="button" className="nt-btn" disabled={busy} onClick={() => void runImageTransform('垂直镜像', { op: 'mirror', direction: 'v' })} title="垂直镜像（本地变换，不扣积分）">
              垂直镜像
            </button>
          </>
        )}
        {hasLocalTransform && selected.data.kind === 'audio' && (
          <>
            <button type="button" className="nt-btn" disabled={busy} onClick={() => setAudioDialog(true)} title="裁剪起止时间 / 变速（本地变换，不扣积分）">
              裁剪/变速
            </button>
          </>
        )}
        {/* 拼合与导出入口：无 eligible 项时子组件返回 null，容器空则不显示额外分隔线 */}
        <div className="nt-extras">
          <ContactSheetAction selected={sheetSelection} />
          <ExportAction selected={sheetSelection} />
        </div>
        {(hasOperatorEntry || hasLocalTransform) && <div className="nt-sep" aria-hidden="true" />}
        <button
          type="button"
          className="nt-btn"
          onClick={() => copySelection(selectedNodes.map((node) => node.id))}
          title="复制选中节点（Ctrl+C），之后按 Ctrl+V 粘贴"
        >
          复制
        </button>
        <button
          type="button"
          className="nt-btn"
          onClick={() => duplicateSelection(selectedNodes.map((node) => node.id))}
          title="原位创建一份副本（Ctrl+D）"
        >
          创建副本
        </button>
        <button
          type="button"
          className="nt-btn"
          onClick={() => pasteClipboard()}
          disabled={!clipboard}
          title={clipboard ? '粘贴刚复制的节点与分组（Ctrl+V）' : '剪贴板是空的：先选中节点按 Ctrl+C'}
          data-testid="toolbar-paste"
        >
          粘贴
        </button>
        <div className="nt-sep" aria-hidden="true" />
        <button
          type="button"
          className="nt-btn nt-btn--danger"
          onClick={() => {
            // 走 store 的批删：正在生成的节点会被拦下并给出原因
            deleteNodes(selectedNodes.map((node) => node.id))
          }}
          title={selectedNodes.length > 1
            ? `删除选中的 ${selectedNodes.length} 个节点（Delete）`
            : '删除节点（Delete/Backspace）'}
        >
          {selectedNodes.length > 1 ? `删除 ${selectedNodes.length}` : '删除'}
        </button>
      </div>
      {audioDialog && selected && selected.data.kind === 'audio' && (
        <AudioTransformDialog source={selected as never} onClose={() => setAudioDialog(false)} />
      )}
      {pendingOp && (
        <FormDialog
          mode="confirm"
          title={`运行付费算子「${pendingOp.label}」？`}
          description={`会用当前图片生成一张新图，并从付费钱包扣除 ${pendingOp.points} 积分。算子失败时由服务端按结算规则退款。`}
          confirmLabel={`扣除 ${pendingOp.points} 积分并运行`}
          cancelLabel="取消"
          onClose={() => setPendingOp(null)}
          onSubmit={() => {
            const op = pendingOp
            setPendingOp(null)
            void run(op.key, op.label)
          }}
        />
      )}
      {transformError !== null && (
        <FormDialog
          mode="alert"
          title="变换失败"
          description={transformError}
          onClose={() => setTransformError(null)}
        />
      )}
    </div>
  )
}
