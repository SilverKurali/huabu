import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { fetchAssetBlobData } from '@/api/client'
import { applyAudioSplit } from '@/canvas/transform/applyTransform'
import { isDialogFocusCurrent, useDialogFocus } from '@/components/useDialogFocus'
import { WaveformTimeline } from '@/canvas/waveform/WaveformTimeline'
import { extractWaveformFromBlob } from '@/canvas/waveform/waveform'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import './AudioSplitDialog.css'

function fmtSeconds(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${String(r).padStart(2, '0')}`
}

/** 音频分割弹窗：播放预览 + 分割点列表 + 确认分割成多段音频节点。 */
export function AudioSplitDialog({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const savingRef = useRef(false)
  const requestClose = useCallback(() => {
    if (!savingRef.current) onClose()
  }, [onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: requestClose })
  const [url, setUrl] = useState<string | undefined>(undefined)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [duration, setDuration] = useState(0)
  const [cutPoints, setCutPoints] = useState<number[]>([])
  const [input, setInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [peaks, setPeaks] = useState<number[]>([])
  const audioRef = useRef<HTMLAudioElement | null>(null)

  const node = useCanvasStore.getState().nodes.find((n) => n.id === nodeId) as CanvasNode | undefined
  const assetId = node?.data.assetId

  useEffect(() => {
    let cancelled = false
    let objectUrl: string | undefined
    if (!assetId) {
      setPhase('error')
      setError('这个音频节点还没有音频，先拿到一段音频再分割')
      return
    }
    ;(async () => {
      try {
        const { blob } = await fetchAssetBlobData(assetId)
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
        setError(err instanceof Error ? err.message : '音频加载失败')
      }
    })()
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [assetId])

  const onMetadata = () => {
    const audio = audioRef.current
    if (audio && Number.isFinite(audio.duration) && audio.duration > 0) setDuration(audio.duration)
  }

  const addPoint = () => {
    const value = Number(input)
    if (!Number.isFinite(value) || value <= 0 || value >= duration) {
      setNotice(`分割点需在 0 ~ ${duration.toFixed(1)} 秒之间`)
      return
    }
    setCutPoints((prev) => [...new Set([...prev, value])].sort((a, b) => a - b))
    setInput('')
    setNotice('')
  }

  const removePoint = (point: number) => {
    setCutPoints((prev) => prev.filter((p) => p !== point))
  }

  // 点击波形空白处添加分割点（ratio → 秒）
  const addPointAt = (ratio: number) => {
    const value = ratio * duration
    if (!Number.isFinite(value) || value <= 0 || value >= duration) return
    setCutPoints((prev) => [...new Set([...prev, value])].sort((a, b) => a - b))
  }

  // 拖拽分割点移动（id = 原时间点值）
  const movePoint = (id: string, ratio: number) => {
    const oldValue = Number(id)
    const newValue = ratio * duration
    if (!Number.isFinite(newValue) || newValue <= 0 || newValue >= duration) return
    setCutPoints((prev) => prev.map((p) => (p === oldValue ? newValue : p)).sort((a, b) => a - b))
  }

  const confirm = async () => {
    if (!node || savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setNotice('')
    try {
      const result = await applyAudioSplit(node, cutPoints, '分割')
      if (result.ok) {
        if (isDialogFocusCurrent(dialogFocus.ref)) onClose()
        return
      }
      setNotice(result.message ?? '分割失败')
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return createPortal(
    <div {...dialogFocus} className="as-overlay" role="dialog" aria-modal="true" aria-label="音频分割">
      <div className="as-dialog">
        <h2 className="as-title">分割音频</h2>
        <p className="as-hint">
          在波形上找一个位置，或者直接填秒数。切完每段会变成一个新的音频节点，原音频不动。
        </p>

        {phase === 'loading' && <div className="as-state">正在加载音频…</div>}
        {phase === 'error' && <div className="as-error">{error}</div>}

        {phase === 'ready' && url && (
          <>
            <audio
              ref={audioRef}
              className="as-audio"
              src={url}
              controls
              onLoadedMetadata={onMetadata}
              data-testid="audio-split-preview"
            />

            {peaks.length > 0 && (
              <WaveformTimeline
                peaks={peaks}
                progress={0}
                marks={[]}
                draggableMarks={
                  duration > 0
                    ? cutPoints.map((p) => ({ id: String(p), ratio: p / duration }))
                    : []
                }
                onClickAdd={addPointAt}
                onMarkMove={movePoint}
                onSeek={(ratio) => {
                  const audio = audioRef.current
                  if (audio && duration > 0) audio.currentTime = ratio * duration
                }}
              />
            )}

            <div className="as-duration">时长 {fmtSeconds(duration)}（{duration.toFixed(1)} 秒）</div>

            <p className="as-ask">在哪里切？</p>
            <div className="as-add">
              <input
                className="as-input"
                type="number"
                min={0}
                max={duration}
                step={0.1}
                value={input}
                placeholder={`秒数，0 ~ ${duration.toFixed(1)}`}
                aria-label="分割点"
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') addPoint()
                }}
              />
              <button type="button" className="as-btn as-btn--quiet" onClick={addPoint}>
                加一个切点
              </button>
            </div>

            <div className="as-points">
              {cutPoints.length === 0 ? (
                <span className="as-points-empty">还没有切点 —— 直接分割会把整段当成一个片段。</span>
              ) : (
                <>
                  <span className="as-points-head">会切成 {cutPoints.length + 1} 段</span>
                  <ul className="as-points-list" role="list">
                    {cutPoints.map((point) => (
                      <li key={point} className="as-point">
                        <span>{fmtSeconds(point)}（{point.toFixed(1)}s）</span>
                        <button
                          type="button"
                          className="as-btn as-btn--quiet"
                          onClick={() => removePoint(point)}
                          aria-label={`删除分割点 ${point.toFixed(1)}`}
                        >
                          删除
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>

            {notice && <div className="as-notice" role="alert">{notice}</div>}

            <div className="as-actions">
              <button type="button" className="as-btn as-btn--quiet" onClick={requestClose} disabled={saving}>
                取消
              </button>
              <button
                type="button"
                className="as-btn as-btn--primary"
                onClick={() => void confirm()}
                disabled={saving}
                data-testid="audio-split-confirm"
              >
                {saving ? '分割中…' : '确认分割'}
              </button>
            </div>
          </>
        )}

        {phase === 'error' && (
          <div className="as-actions">
            <button type="button" className="as-btn as-btn--quiet" onClick={requestClose} disabled={saving}>
              关闭
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
