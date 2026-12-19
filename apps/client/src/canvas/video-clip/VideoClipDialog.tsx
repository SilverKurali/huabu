import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { fetchAssetBlobData, fetchLibraryCatalog, planClip, validateAssets, type ClipSegment } from '@/api/client'
import { isDialogFocusCurrent, useDialogFocus } from '@/components/useDialogFocus'
import { WaveformTimeline } from '@/canvas/waveform/WaveformTimeline'
import { extractWaveformFromBlob } from '@/canvas/waveform/waveform'
import { useCanvasStore } from '@/store/canvas'
import { openFilmBatch, readStudioToken } from '@/studios/session'

import { clipOperationBlocks, createClipOperationLock, type ClipOperation, type ClipOperationLock } from './clipOperation'
import {
  insertClipAsset,
  isClipContextLive,
  readClipContext,
  saveVideoClip,
  shiftClipSelection,
  type ClipContext,
} from './clipVideo'
import { adoptRoughCutDraft } from './roughCutBatch'
import { sendRoughCutToFilm } from './roughCutFilm'
import {
  clipReconcileCandidates,
  hasUnknownOutcome,
  MAX_SRT_FILE_BYTES,
  migrateRoughCutSaves,
  moveRoughCutSegment,
  readSrtPlanSegments,
  roughCutAdoptionBlockReason,
  roughCutFilmBlockReason,
  setRoughCutSegmentRemoved,
  summarizeRoughCutBatch,
  type SrtRoughCutItem,
} from './srtRoughCut'
import { SrtRoughCutPanel, type ReconcileState, type SrtResolveAction } from './SrtRoughCutPanel'

import './VideoClipDialog.css'

function fmtSeconds(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${String(r).padStart(2, '0')}`
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record }
  delete next[key]
  return next
}

/**
 * 视频剪辑弹窗：手动选区与 SRT 粗剪草稿，均保存为新视频素材/节点。
 *
 * 所有会碰草稿或往服务端写的入口（手动剪辑 / 生成方案 / 批量采用 / 送 FilmCraft / 对账）
 * 共用一把**同步锁**：按钮禁用只是表象，入口函数开头的 guard 才是准绳。
 */
export function VideoClipDialog({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const requestClose = useCallback(() => {
    if (!clipOperationBlocks(lockRef.current!.current(), 'close')) onClose()
  }, [onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: requestClose })
  const [context] = useState<ClipContext | null>(() => readClipContext(nodeId))
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>(context ? 'loading' : 'error')
  const [error, setError] = useState(context ? '' : '画布或这个视频的状态已经变了，请重新打开剪辑窗口')
  const [url, setUrl] = useState<string | undefined>(undefined)
  const [duration, setDuration] = useState(0)
  const [start, setStart] = useState(0)
  const [end, setEnd] = useState(0)
  const [notice, setNotice] = useState('')
  // 剪辑条交互（对标 LibTV videoClipBar）：整数秒吸附 / 选区循环播放 / 精确模式
  const [snap, setSnap] = useState(true)
  const [loop, setLoop] = useState(false)
  const [precise, setPrecise] = useState(false)
  // 波形时间轴：峰值包络 + 播放头
  const [peaks, setPeaks] = useState<number[]>([])
  const [progress, setProgress] = useState(0)
  // AI 智能剪辑：描述 → 片段方案
  const [aiPrompt, setAiPrompt] = useState('')
  const [aiSegments, setAiSegments] = useState<ClipSegment[]>([])
  const [srtText, setSrtText] = useState<string | null>(null)
  const [srtFileName, setSrtFileName] = useState('')
  const [srtPlanReady, setSrtPlanReady] = useState(false)
  const [srtDraft, setSrtDraft] = useState<SrtRoughCutItem[]>([])
  /** 每段"结果未知"的对账进度，按段 id 存 */
  const [reconcile, setReconcile] = useState<Record<string, ReconcileState>>({})
  /** 当前进行的操作（给按钮渲染用）；判定以 `lockRef` 里的同步状态为准 */
  const [operation, setOperation] = useState<ClipOperation | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const srtReadSeqRef = useRef(0)
  const closedRef = useRef(false)
  /** 异步回调里读最新草稿用（闭包里的 state 会过期） */
  const srtDraftRef = useRef(srtDraft)
  srtDraftRef.current = srtDraft
  const lockRef = useRef<ClipOperationLock | null>(null)
  lockRef.current ??= createClipOperationLock((current) => {
    if (!closedRef.current) setOperation(current)
  })

  // 窗口离开（取消、被外部关闭、节点没了）：在飞的批量不再开始新的段。
  // StrictMode（开发模式）会把 effect 按「挂载 → 清理 → 再挂载」跑一遍：清理里置的"已关闭"
  // 必须在挂载时复位，否则窗口刚打开就被当成关了，所有异步回调在第一个 await 之后全部提前返回。
  useEffect(() => {
    closedRef.current = false
    return () => { closedRef.current = true }
  }, [])

  // 加载源视频（先归属校验，再带 auth 取 blob）；波形来自视频音轨，无音轨则空波形
  useEffect(() => {
    let cancelled = false
    if (!context) return
    let objectUrl: string | undefined
    ;(async () => {
      try {
        const { blob } = await fetchAssetBlobData(context.source.assetId)
        if (cancelled) return
        objectUrl = URL.createObjectURL(blob)
        setUrl(objectUrl)
        try {
          const wf = await extractWaveformFromBlob(blob, 200)
          if (!cancelled) setPeaks(wf)
        } catch {
          if (!cancelled) setPeaks([])
        }
        if (!cancelled) setPhase('ready')
      } catch (err) {
        if (cancelled) return
        setPhase('error')
        setError(err instanceof Error ? err.message : '素材加载失败')
      }
    })()
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [context])

  // 读到时长后把选区初始化为整段
  const onMetadata = useCallback(() => {
    const video = videoRef.current
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return
    setDuration(video.duration)
    setStart(0)
    setEnd(video.duration)
  }, [])

  // 选区循环播放：播到出点自动跳回入点；顺带更新波形播放头
  const onTimeUpdate = useCallback(() => {
    const video = videoRef.current
    if (!video) return
    if (duration > 0) setProgress(video.currentTime / duration)
    if (loop && end > start && video.currentTime >= end) {
      video.currentTime = start
    }
  }, [loop, start, end, duration])

  // 无 SRT 保留旧的点选选区；有 SRT 是可排序、可删除的批量草稿。
  /**
   * 请求 AI 方案。
   *
   * - **新方案成功之前不动旧草稿**：请求失败时，已摆好的顺序和已有的保存记录都还在。
   * - SRT 模式的响应必须带整数毫秒与字幕条目，否则整份拒收（不回退到 AI 猜的秒数）。
   * - 换方案时按"字幕 + 毫秒区间"迁移保存记录，相同的段不会重复采用；
   *   有结果未知的段时拒绝换方案（先对账）。
   * - 迟到的响应（窗口已关闭、或期间移除了 SRT）不会让方案出现：关闭由 `closedRef`
   *   挡住；移除后 `srtText` 为空，方案面板以它为准不渲染，下次选字幕时草稿会被清掉。
   *   生成期间**换**字幕被互斥锁挡住（文件输入禁用），所以不需要请求序号。
   */
  const generatePlan = async () => {
    const desc = aiPrompt.trim()
    if (!desc || duration <= 0) return
    const release = lockRef.current!.tryAcquire('plan')
    if (!release) return
    const selectedSrt = srtText
    try {
      if (selectedSrt !== null && hasUnknownOutcome(srtDraftRef.current)) {
        setNotice('有片段结果未知：请先对账，再重新生成方案')
        return
      }
      setNotice('')
      const res = selectedSrt === null
        ? await planClip(desc, duration)
        : await planClip(desc, duration, selectedSrt)
      if (closedRef.current) return
      if (selectedSrt === null) {
        setAiSegments(res.segments)
      } else {
        const segments = readSrtPlanSegments(res.segments)
        if (!segments) {
          setNotice('AI 返回的字幕方案缺少精确的毫秒时间或字幕条目，没有采用这份方案；原有方案保持不变')
          return
        }
        const migrated = migrateRoughCutSaves(srtDraftRef.current, segments)
        if (!migrated) {
          setNotice('有片段结果未知：请先对账，再重新生成方案')
          return
        }
        setAiSegments([])
        setReconcile({})
        setSrtDraft(migrated)
        setSrtPlanReady(true)
      }
      if (res.segments.length === 0) setNotice('AI 没有给出有效片段')
    } catch (err) {
      if (closedRef.current) return
      setNotice(messageOf(err, '生成方案失败'))
    } finally {
      release()
    }
  }

  const chooseSrt = async (file: File | undefined) => {
    if (!file) return
    if (hasUnknownOutcome(srtDraftRef.current)) {
      setNotice('有片段结果未知：请先对账，认领素材或确认没有生成后再更换 SRT')
      return
    }
    // 体量上限与服务端一致：整个文件会发给文本模型，也在请求里同步解析
    if (file.size > MAX_SRT_FILE_BYTES) {
      setNotice(`SRT 文件过大（上限 ${MAX_SRT_FILE_BYTES / 1024} KB），请精简后再选择`)
      return
    }
    const release = lockRef.current!.tryAcquire('reading')
    if (!release) return
    const seq = ++srtReadSeqRef.current
    setSrtText(null)
    setSrtFileName('')
    setSrtPlanReady(false)
    setSrtDraft([])
    setAiSegments([])
    setReconcile({})
    if (!/\.srt$/i.test(file.name)) {
      setNotice('请选择 .srt 文件')
      release()
      return
    }
    setNotice('')
    try {
      const text = await file.text()
      if (seq !== srtReadSeqRef.current) return
      setSrtText(text)
      setSrtFileName(file.name)
    } catch (err) {
      if (seq === srtReadSeqRef.current) setNotice(messageOf(err, 'SRT 文件读取失败'))
    } finally {
      release()
    }
  }

  const clearSrt = () => {
    if (hasUnknownOutcome(srtDraftRef.current)) {
      setNotice('有片段结果未知：请先对账，认领素材或确认没有生成后再移除 SRT')
      return
    }
    srtReadSeqRef.current += 1
    setSrtText(null)
    setSrtFileName('')
    setSrtPlanReady(false)
    setSrtDraft([])
    setReconcile({})
    setNotice('')
  }

  const srtUnknown = hasUnknownOutcome(srtDraft)
  const srtAdoptionBlockReason = roughCutAdoptionBlockReason(srtDraft)
  const srtFilmBlockReason = roughCutFilmBlockReason(srtDraft)

  const adoptSrtPlan = async () => {
    if (!context || srtAdoptionBlockReason) return
    const release = lockRef.current!.tryAcquire('adopt')
    if (!release) return
    if (!isClipContextLive(context)) {
      setNotice('画布或账号已变化，请重新打开剪辑窗口')
      release()
      return
    }
    setNotice('')
    try {
      const result = await adoptRoughCutDraft(context, srtDraftRef.current, {
        save: saveVideoClip,
        isLive: () => isClipContextLive(context),
        cancelled: () => closedRef.current,
        // 每一步都是新数组：进度逐段刷新
        onChange: setSrtDraft,
      })
      if (closedRef.current) return
      setSrtDraft(result)
      setNotice(summarizeRoughCutBatch(result))
    } finally {
      release()
    }
  }

  /**
   * 解决一段悬而未决的片段（见 `SrtResolveAction`）。
   * 认领与重新采用都只改这一段的记录；素材是不是那一段由用户核对后决定。
   */
  const resolveSrtItem = async (id: string, action: SrtResolveAction, assetId?: string) => {
    if (action === 'dismiss') {
      setSrtDraft((current) => current.map((item) => (item.id === id ? { ...item, save: undefined } : item)))
      setReconcile((current) => withoutKey(current, id))
      return
    }
    const release = lockRef.current!.tryAcquire(action === 'search' ? 'reconcile' : 'claim')
    if (!release || !context) return
    try {
      if (!isClipContextLive(context)) {
        setNotice('画布或账号已变化，请重新打开剪辑窗口')
        return
      }
      if (action === 'search') {
        setReconcile((current) => ({ ...current, [id]: { status: 'searching' } }))
        try {
          // 截取出来的素材文件名固定是「<源文件名> · 剪辑」：按这个后缀搜，再按时间筛
          const page = await fetchLibraryCatalog({ q: '· 剪辑', kind: 'video', page: 1 })
          if (closedRef.current) return
          const item = srtDraftRef.current.find((candidate) => candidate.id === id)
          if (item) {
            const candidates = clipReconcileCandidates(srtDraftRef.current, item, page.items)
            setReconcile((current) => ({ ...current, [id]: { status: 'found', candidates } }))
          }
        } catch (err) {
          if (closedRef.current) return
          setReconcile((current) => ({ ...current, [id]: { status: 'failed', message: messageOf(err, '请求失败') } }))
        }
        return
      }
      if (!assetId) return
      setNotice('')
      const result = await insertClipAsset(context, assetId)
      if (closedRef.current) return
      setSrtDraft((current) => current.map((item) => (item.id === id ? { ...item, save: result } : item)))
      setReconcile((current) => withoutKey(current, id))
      setNotice(result.message)
    } finally {
      release()
    }
  }

  const sendSrtPlanToFilm = async () => {
    if (!context || srtFilmBlockReason) return
    const release = lockRef.current!.tryAcquire('film')
    if (!release) return
    const tokenAtSubmit = readStudioToken()
    setNotice('')
    try {
      const result = await sendRoughCutToFilm(srtDraftRef.current, {
        readNodes: () => useCanvasStore.getState().nodes,
        binding: context.binding,
        token: tokenAtSubmit,
        validateAssets,
        fetchAssetBlobData,
        checkAlive: () => {
          if (!isClipContextLive(context)) return '画布或账号已变化：这次没有打开 FilmCraft'
          if (readStudioToken() !== tokenAtSubmit) return '账号凭证已变化：这次没有打开 FilmCraft'
          return null
        },
        openFilmBatch,
      })
      if (!result.ok) {
        setNotice(result.message)
        return
      }
      if (isDialogFocusCurrent(dialogFocus.ref)) {
        closedRef.current = true
        onClose()
      }
    } finally {
      release()
    }
  }

  // 整数秒吸附：开启时对齐整数秒，关闭保留 0.1s 粒度
  const step = snap ? 1 : 0.1

  const confirm = async () => {
    if (!context) return
    const release = lockRef.current!.tryAcquire('manual')
    if (!release) return
    try {
      if (!isClipContextLive(context)) {
        setNotice('画布或账号已变化，请重新打开剪辑窗口')
        return
      }
      if (start >= end) {
        setNotice('入点必须小于出点')
        return
      }
      setNotice('')
      const result = await saveVideoClip(context, start, end)
      if (closedRef.current) return
      if (result.status === 'saved') {
        if (isDialogFocusCurrent(dialogFocus.ref)) {
          closedRef.current = true
          onClose()
        }
        return
      }
      setNotice(result.message)
    } finally {
      release()
    }
  }

  return createPortal(
    <div {...dialogFocus} className="vc-overlay" role="dialog" aria-modal="true" aria-label="视频剪辑">
      <div className="vc-dialog">
        <h2 className="vc-title">剪辑视频</h2>

        {phase === 'loading' && <div className="vc-state">正在加载视频…</div>}
        {phase === 'error' && <div className="vc-error">{error}</div>}

        {phase === 'ready' && url && (
          <>
            <video
              ref={videoRef}
              className="vc-video"
              src={url}
              controls
              onLoadedMetadata={onMetadata}
              onTimeUpdate={onTimeUpdate}
              data-testid="video-clip-preview"
            />

            {peaks.length > 0 && (
              <WaveformTimeline
                peaks={peaks}
                progress={progress}
                marks={[]}
                selection={
                  duration > 0
                    ? { start: Math.max(0, start / duration), end: Math.min(1, end / duration) }
                    : undefined
                }
                onSeek={(ratio) => {
                  const video = videoRef.current
                  if (video && duration > 0) video.currentTime = ratio * duration
                }}
                onSelectionChange={(s, e) => {
                  setStart(s * duration)
                  setEnd(e * duration)
                }}
              />
            )}

            <div className="vc-toolbar" role="group" aria-label="剪辑条工具">
              <button
                type="button"
                className={`vc-toggle${snap ? ' vc-toggle--on' : ''}`}
                aria-pressed={snap}
                onClick={() => setSnap((v) => !v)}
                data-testid="video-clip-snap"
              >
                {snap ? '整数秒吸附：开' : '整数秒吸附：关'}
              </button>
              <button
                type="button"
                className={`vc-toggle${loop ? ' vc-toggle--on' : ''}`}
                aria-pressed={loop}
                onClick={() => setLoop((v) => !v)}
                data-testid="video-clip-loop"
              >
                {loop ? '循环选区：开' : '循环选区：关'}
              </button>
              <button
                type="button"
                className={`vc-toggle${precise ? ' vc-toggle--on' : ''}`}
                aria-pressed={precise}
                onClick={() => setPrecise((v) => !v)}
                data-testid="video-clip-precise"
              >
                {precise ? '精确模式' : '快速调整'}
              </button>
            </div>

            <div className="vc-ai" role="group" aria-label="AI 智能剪辑">
              <div className="vc-srt-file-row">
                <label htmlFor="vc-srt-file">SRT 字幕（可选）</label>
                <input
                  id="vc-srt-file"
                  type="file"
                  accept=".srt"
                  disabled={clipOperationBlocks(operation, 'choose-srt')}
                  onChange={(event) => void chooseSrt(event.target.files?.[0])}
                  data-testid="video-clip-srt"
                />
                {srtText !== null && (
                  <button
                    type="button"
                    className="vc-btn vc-btn--quiet"
                    disabled={clipOperationBlocks(operation, 'close')}
                    onClick={clearSrt}
                  >
                    移除 SRT
                  </button>
                )}
              </div>
              {srtFileName && <span className="vc-srt-file-name" data-testid="video-clip-srt-name">已选择：{srtFileName}</span>}
              {operation === 'reading' && <span className="vc-srt-file-name">正在读取 SRT 文本…</span>}
              <div className="vc-ai-row">
                <input
                  className="vc-ai-input"
                  value={aiPrompt}
                  placeholder="描述想剪成什么效果（如：保留开场 2 秒和中间高潮）"
                  aria-label="剪辑描述"
                  onChange={(e) => setAiPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void generatePlan()
                  }}
                />
                <button
                  type="button"
                  className="vc-btn vc-btn--quiet"
                  onClick={() => void generatePlan()}
                  disabled={clipOperationBlocks(operation, 'plan') || srtUnknown || !aiPrompt.trim() || duration <= 0}
                  data-testid="video-clip-plan"
                >
                  {operation === 'plan' ? '生成中…' : '生成方案'}
                </button>
              </div>
              {aiSegments.length > 0 && (
                <div className="vc-ai-segments">
                  {aiSegments.map((seg, i) => (
                    <button
                      key={i}
                      type="button"
                      className="vc-ai-seg"
                      title={seg.note || undefined}
                      onClick={() => {
                        setStart(seg.start)
                        setEnd(seg.end)
                      }}
                    >
                      {fmtSeconds(seg.start)}–{fmtSeconds(seg.end)}
                      {seg.note ? ` · ${seg.note}` : ''}
                    </button>
                  ))}
                </div>
              )}
              {srtPlanReady && srtText !== null && (
                <SrtRoughCutPanel
                  items={srtDraft}
                  operation={operation}
                  adoptionBlockReason={srtAdoptionBlockReason}
                  filmBlockReason={srtFilmBlockReason}
                  reconcile={reconcile}
                  onMove={(id, direction) => setSrtDraft((current) => moveRoughCutSegment(current, id, direction))}
                  onSetRemoved={(id, removed) => setSrtDraft((current) => setRoughCutSegmentRemoved(current, id, removed))}
                  onAdopt={() => void adoptSrtPlan()}
                  onFilm={() => void sendSrtPlanToFilm()}
                  onResolve={(id, action, assetId) => void resolveSrtItem(id, action, assetId)}
                />
              )}
            </div>

            <div className="vc-timeline">
              <div className="vc-timeline-labels">
                <span>入点 {fmtSeconds(start)}</span>
                <span>出点 {fmtSeconds(end)}</span>
                <span className="vc-timeline-length">选中 {fmtSeconds(end - start)}</span>
              </div>
              {precise ? (
                <div className="vc-precise">
                  <label className="vc-precise-field">
                    入点（秒）
                    <input
                      type="number"
                      min={0}
                      max={duration}
                      step={0.1}
                      value={Number(start.toFixed(1))}
                      onChange={(e) => setStart(Math.min(Number(e.target.value), end - 0.1))}
                      aria-label="入点精确值"
                      data-testid="video-clip-start-num"
                    />
                  </label>
                  <label className="vc-precise-field">
                    出点（秒）
                    <input
                      type="number"
                      min={0}
                      max={duration}
                      step={0.1}
                      value={Number(end.toFixed(1))}
                      onChange={(e) => setEnd(Math.max(Number(e.target.value), start + 0.1))}
                      aria-label="出点精确值"
                      data-testid="video-clip-end-num"
                    />
                  </label>
                </div>
              ) : (
                <>
                  <input
                    type="range"
                    min={0}
                    max={duration}
                    step={step}
                    value={start}
                    onChange={(e) => setStart(Math.min(Number(e.target.value), end - 0.1))}
                    aria-label="入点"
                    data-testid="video-clip-start"
                  />
                  <input
                    type="range"
                    min={0}
                    max={duration}
                    step={step}
                    value={end}
                    onChange={(e) => setEnd(Math.max(Number(e.target.value), start + 0.1))}
                    aria-label="出点"
                    data-testid="video-clip-end"
                  />
                  <div className="vc-shift">
                    <button
                      type="button"
                      className="vc-btn vc-btn--quiet"
                      onClick={() => {
                        const next = shiftClipSelection(start, end, duration, -step)
                        setStart(next.start)
                        setEnd(next.end)
                      }}
                      aria-label="向左平移选区"
                      data-testid="video-clip-shift-left"
                    >
                      ◀ 平移
                    </button>
                    <span className="vc-shift-label">移动选区（保持长度）</span>
                    <button
                      type="button"
                      className="vc-btn vc-btn--quiet"
                      onClick={() => {
                        const next = shiftClipSelection(start, end, duration, step)
                        setStart(next.start)
                        setEnd(next.end)
                      }}
                      aria-label="向右平移选区"
                      data-testid="video-clip-shift-right"
                    >
                      平移 ▶
                    </button>
                  </div>
                </>
              )}
            </div>

            {notice && <div className="vc-notice" role="alert">{notice}</div>}

            <div className="vc-actions">
              <button
                type="button"
                className="vc-btn vc-btn--quiet"
                onClick={requestClose}
                disabled={clipOperationBlocks(operation, 'close')}
              >
                取消
              </button>
              <button
                type="button"
                className="vc-btn vc-btn--primary"
                onClick={() => void confirm()}
                disabled={clipOperationBlocks(operation, 'manual') || start >= end}
                data-testid="video-clip-confirm"
              >
                {operation === 'manual' ? '剪辑中…' : '确认剪辑'}
              </button>
            </div>
          </>
        )}

        {phase === 'error' && (
          <div className="vc-actions">
            <button type="button" className="vc-btn vc-btn--quiet" onClick={requestClose}>
              关闭
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
