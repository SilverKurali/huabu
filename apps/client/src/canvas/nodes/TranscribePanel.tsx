import { useEffect, useMemo, useRef, useState } from 'react'

import { generate, getTask, refreshBalances, type ModelDto } from '@/api/client'
import { LibraryPicker } from '@/components/LibraryPicker'
import { Select } from '@/components/Select'
import { useCanvasStore } from '@/store/canvas'
import { scheduleAutoDismiss, useTaskStore } from '@/task/store'
import { BrowserAsrAction } from '../asr/BrowserAsrAction'
import { modelCreditLabel, receiptBalances, walletGate } from '../balances'
import { clearNodeFailure, setNodeFailure } from '../nodeFailure'
import { collectInputs } from '../inputs'
import { useRunner } from '../runnerStore'

/**
 * 转文字节点：输入音频 → 输出文本。
 * 音频来源两种：连上游音频节点，或直接上传本地文件。
 */
export function TranscribePanel({ nodeId }: { nodeId: string }) {
  const nodes = useCanvasStore((s) => s.nodes)
  const edges = useCanvasStore((s) => s.edges)
  const updateNodeData = useCanvasStore((s) => s.updateNodeData)
  const allModels = useCanvasStore((s) => s.models)
  const setBalances = useCanvasStore((s) => s.setBalances)
  const credits = useCanvasStore((s) => s.credits)
  const freeCredits = useCanvasStore((s) => s.freeCredits)
  const freeWallet = useCanvasStore((s) => s.freeWallet)
  const addNotice = useTaskStore((s) => s.add)
  const updateNotice = useTaskStore((s) => s.update)
  const nodeTitle = useCanvasStore((s) => s.nodes.find((n) => n.id === nodeId)?.data.title ?? '')

  const models = useMemo(
    () => allModels.filter((m) => m.kind === 'transcribe'),
    [allModels],
  )
  const data = nodes.find((n) => n.id === nodeId)?.data
  const [modelId, setModelId] = useState(data?.modelId ?? '')
  const batchRunning = useRunner((s) => s.running)

  // 模型是异步加载的，初始渲染时可能为空；等列表就绪后补上默认值
  useEffect(() => {
    if (modelId) return
    if (models.length > 0) {
      const next = String(models[0].uid ?? models[0].id)
      setModelId(next)
      updateNodeData(nodeId, { modelId: next })
    }
  }, [models, modelId, nodeId, updateNodeData])
  const [pickerOpen, setPickerOpen] = useState(false)
  /**
   * 只表示"这一次提交还在飞"。任务是否在跑由 polling 派生 ——
   * runner 可能比本地轮询更快拿到终态并清掉 taskId，
   * 用一个会被 effect 卡住的布尔量表达执行态会让按钮永远 disabled。
   */
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const timer = useRef<number | null>(null)
  const submitLock = useRef(false)

  // 上游音频节点（连线进来的）
  const upstreamAudio = useMemo(() => {
    for (const e of edges) {
      if (e.target !== nodeId) continue
      const src = nodes.find((n) => n.id === e.source)
      if (src?.data.kind === 'audio' && src.data.assetId) {
        return { id: src.data.assetId, name: src.data.title || '上游音频' }
      }
    }
    return null
  }, [edges, nodes, nodeId])

  const inputs = collectInputs(nodeId, nodes, edges)
  const audioSource = data?.refAssetIds?.[0]
    ? { id: data.refAssetIds[0], name: '已选音频素材' }
    : upstreamAudio
  useEffect(() => () => { if (timer.current) window.clearInterval(timer.current) }, [])

  /** 终态后余额可能因退款/补扣变化（免费/付费两个钱包都要刷） */
  function refreshBalance() {
    void refreshBalances().then((snap) => {
      if (snap) setBalances(snap.credits, snap.freeCredits, snap.freeWallet)
    })
  }

  function poll(taskId: string) {
    if (timer.current) window.clearInterval(timer.current)
    let stopped = false
    const stop = () => {
      stopped = true
      if (timer.current) {
        window.clearInterval(timer.current)
        timer.current = null
      }
    }
    const tick = async () => {
      if (stopped) return
      try {
        const task = await getTask(taskId)
        if (stopped) return
        if (task.status === 'succeeded') {
          stop()
          updateNodeData(nodeId, {
            status: 'succeeded',
            assetId: task.asset_id ?? undefined,
            taskId: undefined,
          })
          updateNotice(taskId, { status: 'succeeded' })
          scheduleAutoDismiss(taskId)
          clearNodeFailure(nodeId)
          refreshBalance()
        } else if (task.status === 'failed') {
          stop()
          updateNodeData(nodeId, { status: 'failed', taskId: undefined })
          updateNotice(taskId, {
            status: 'failed',
            errorCode: task.error_code ?? undefined,
            errorMessage: task.error_message ?? '识别失败',
          })
          setError(task.error_message ?? '识别失败')
          // 面板收起、或任务是对账救回来的：节点上得留下这次识别失败的原因
          setNodeFailure(nodeId, { message: task.error_message, code: task.error_code })
          refreshBalance()
        }
      } catch {
        /* 忽略轮询错误，下个周期再试 */
      }
    }
    // 刷新恢复时立刻查一次，不用空等一个周期
    void tick()
    timer.current = window.setInterval(() => void tick(), 2000)
  }

  /** 服务端仍在跑的任务：刷新或切走回来要接着轮询，而不是重新提交 */
  const activeTaskId = data?.taskId
  const resuming = Boolean(activeTaskId) && (data?.status === 'queued' || data?.status === 'running')
  /** 执行态从权威数据派生：taskId 一被清掉（本地或 runner 拿到终态）就立刻恢复可用 */
  const busy = submitting || resuming
  useEffect(() => {
    if (!activeTaskId || !resuming) return
    poll(activeTaskId)
    return () => {
      if (timer.current) {
        window.clearInterval(timer.current)
        timer.current = null
      }
    }
    // 只认任务 id 变化，状态变化不重启轮询
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTaskId])

  const gate = walletGate(models.find((m) => String(m.uid ?? m.id) === modelId), {
    credits, freeCredits,
    windowOpen: useCanvasStore.getState().freeWallet?.window_open,
  })

  async function run() {
    if (!audioSource || !modelId || busy || batchRunning || inputs.errors.length || gate.blocked) return
    if (activeTaskId || submitLock.current) return
    submitLock.current = true
    setSubmitting(true)
    setError('')
    updateNodeData(nodeId, { status: 'running' })
    try {
      await useCanvasStore.getState().flushSave()
      const res = await generate(nodeId, modelId, '', inputs.referenceIds)
      // 回执里两个钱包的真实余额（服务端字段与通道无关）
      const next = receiptBalances(res, { credits, freeCredits })
      setBalances(next.credits, next.freeCredits, freeWallet)
      updateNodeData(nodeId, { status: 'queued', taskId: res.task_id })
      addNotice({
        id: res.task_id,
        nodeId,
        nodeTitle: nodeTitle || '转文字',
        modelId: models.find((m) => String(m.uid ?? m.id) === modelId)?.display_name ?? modelId,
      })
      poll(res.task_id)
    } catch (e) {
      const message = e instanceof Error ? e.message : '提交失败'
      setError(message)
      updateNodeData(nodeId, { status: 'failed' })
      setNodeFailure(nodeId, { message })
    } finally {
      submitLock.current = false
      setSubmitting(false)
    }
  }

  return (
    <div className="nodrag nopan" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {/* 音频来源 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '7px 9px',
          borderRadius: 'var(--radius-control, 10px)',
          border: `1px solid ${audioSource ? 'color-mix(in srgb, var(--brand, #04caf6) 40%, transparent)' : 'var(--border-l1, #ffffff12)'}`,
          background: audioSource ? 'color-mix(in srgb, var(--brand, #04caf6) 8%, transparent)' : 'transparent',
          fontSize: 11,
        }}
      >
        <span style={{ color: 'var(--text-tertiary, #89949f)' }}>音频</span>
        <span
          style={{
            color: audioSource ? 'var(--text-primary, #f5f7fa)' : 'var(--text-tertiary, #89949f)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            flex: 1,
          }}
        >
          {audioSource ? audioSource.name : '未选择'}
        </span>
        <button
          onClick={() => setPickerOpen(true)}
          disabled={busy}
          style={{
            background: 'none',
            border: 'none',
            color: 'var(--brand-ink, var(--brand, #04caf6))',
            fontSize: 11,
            cursor: busy ? 'default' : 'pointer',
            padding: 0,
            flex: '0 0 auto',
          }}
        >
          {audioSource ? '换一个' : '选择'}
        </button>
      </div>

      {upstreamAudio && !data?.refAssetIds?.length && (
        <div style={{ fontSize: 'var(--fs-micro, 11px)', color: 'var(--text-tertiary, #89949f)' }}>
          已自动使用上游音频节点
        </div>
      )}

      {/*
        本地识别（浏览器原生 SpeechRecognition）：不花钱、不走服务端。
        挂在音频来源块下面 —— 它吃的是同一段音频，用户不需要再选一次。
        能力不支持的运行时里这个组件自己 return null（整块不渲染），
        所以这里不用再套条件。
        `nodeId` 是让它识别完把素材 `assetId` 写回**这个**节点 ——
        与服务端识别写的是同一个字段，下游连线才能取到文字。
      */}
      <BrowserAsrAction nodeId={nodeId} assetId={audioSource?.id} assetName={audioSource?.name} />

      {/* 模型 + 生成 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <Select
          ariaLabel="语音识别模型"
          value={modelId}
          onChange={(next) => {
            setModelId(next)
            updateNodeData(nodeId, { modelId: next })
          }}
          disabled={busy || models.length === 0}
          style={{ color: 'var(--text-secondary, #b2bbc5)', fontSize: 12, maxWidth: 150 }}
          options={
            models.length === 0
              ? [{ value: '', label: '无可用模型' }]
              : models.map((m: ModelDto) => ({
                  value: String(m.uid ?? m.id),
                  label: `${m.display_name} · ${modelCreditLabel(m)}`,
                }))
          }
        />
        <div style={{ flex: 1 }} />
        <button
          onClick={() => void run()}
          disabled={busy || batchRunning || Boolean(activeTaskId) || !audioSource || !modelId || inputs.errors.length > 0 || gate.blocked}
          aria-label="识别语音"
          title={!audioSource ? '先选择音频' : gate.blocked ? gate.message : '开始识别'}
          style={{
            width: 26,
            height: 26,
            display: 'grid',
            placeItems: 'center',
            border: 'none',
            borderRadius: 'var(--radius-control, 10px)',
            background:
              busy || !audioSource ? 'var(--controls-bg, #20262b)' : 'var(--brand, #04caf6)',
            color: busy || !audioSource ? 'var(--text-tertiary, #89949f)' : 'var(--on-brand, #000000)',
            cursor: busy || !audioSource ? 'default' : 'pointer',
          }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 12h14M13 6l6 6-6 6" />
          </svg>
        </button>
      </div>

      {pickerOpen && (
        <LibraryPicker
          kind="audio"
          onPick={(id) => updateNodeData(nodeId, { refAssetIds: [id] })}
          onClose={() => setPickerOpen(false)}
        />
      )}

      {gate.blocked && !error && (
        <div role="status" style={{ fontSize: 11, color: 'color-mix(in srgb, var(--warning, #f59e0b) 72%, var(--text-primary, #f5f7fa))' }}>{gate.message}</div>
      )}
      {error && <div style={{ fontSize: 11, color: 'color-mix(in srgb, var(--danger, #ef4444) 74%, var(--text-primary, #f5f7fa))' }}>{error}</div>}
      {inputs.errors.map((message) => <div role="status" key={message} style={{ fontSize: 11 }}>{message}</div>)}
      {busy && <div style={{ fontSize: 11, color: 'var(--brand-ink, var(--brand, #04caf6))' }}>识别中…</div>}
    </div>
  )
}
