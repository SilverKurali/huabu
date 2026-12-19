import { useCallback, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { isDialogFocusCurrent, useDialogFocus } from '@/components/useDialogFocus'

import { applyAudioTransform } from './applyTransform'
import type { CanvasNode } from '@/store/canvas'

import './AudioTransformDialog.css'

type Mode = 'trim' | 'speed'

/**
 * 音频本地变换对话框：裁剪（起止时间）或变速（倍速 0.5~2.0）。
 *
 * 变速用重采样近似，音高会改变（快放变高、慢放变低），界面如实标注。
 */
export default function AudioTransformDialog({
  source,
  onClose,
}: {
  source: CanvasNode
  onClose: () => void
}) {
  const busyRef = useRef(false)
  const requestClose = useCallback(() => {
    if (!busyRef.current) onClose()
  }, [onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: requestClose })
  const [mode, setMode] = useState<Mode>('trim')
  const [start, setStart] = useState('0')
  const [duration, setDuration] = useState('')
  const [rate, setRate] = useState('1.5')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const apply = async () => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      const transform = mode === 'trim'
        ? { op: 'trim' as const, start: Number(start) || 0, duration: Number(duration) || 0 }
        : { op: 'speed' as const, rate: Number(rate) || 1 }

      if (mode === 'trim' && (Number(duration) || 0) <= 0) {
        setError('裁剪时长必须大于 0')
        busyRef.current = false
        setBusy(false)
        return
      }
      if (mode === 'speed' && (Number(rate) < 0.5 || Number(rate) > 2)) {
        setError('倍速必须在 0.5 到 2.0 之间')
        busyRef.current = false
        setBusy(false)
        return
      }

      const result = await applyAudioTransform(source, transform, mode === 'trim' ? '裁剪' : '变速')
      if (!result.ok) {
        setError(result.message ?? '变换失败')
        busyRef.current = false
        setBusy(false)
        return
      }
      busyRef.current = false
      setBusy(false)
      if (isDialogFocusCurrent(dialogFocus.ref)) onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '变换失败')
      busyRef.current = false
      setBusy(false)
    }
  }

  return createPortal(
    <div {...dialogFocus} className="at-modal" role="dialog" aria-modal="true" aria-label="音频裁剪/变速">
      <div className="at-card">
        <h2 className="at-title">音频裁剪 / 变速</h2>

        <div className="at-modes" role="tablist" aria-label="模式">
          <button
            type="button"
            className={`at-mode${mode === 'trim' ? ' at-mode--active' : ''}`}
            role="tab"
            aria-selected={mode === 'trim'}
            onClick={() => setMode('trim')}
          >
            裁剪
          </button>
          <button
            type="button"
            className={`at-mode${mode === 'speed' ? ' at-mode--active' : ''}`}
            role="tab"
            aria-selected={mode === 'speed'}
            onClick={() => setMode('speed')}
          >
            变速
          </button>
        </div>

        {mode === 'trim' ? (
          <div className="at-fields">
            <label className="at-field">
              <span className="at-label">开始时间（秒）</span>
              <input type="number" min={0} step={0.1} value={start} onChange={(e) => setStart(e.target.value)} aria-label="开始时间" />
            </label>
            <label className="at-field">
              <span className="at-label">裁剪时长（秒）</span>
              <input type="number" min={0.1} step={0.1} value={duration} onChange={(e) => setDuration(e.target.value)} placeholder="例如 5" aria-label="裁剪时长" />
            </label>
          </div>
        ) : (
          <div className="at-fields">
            <label className="at-field">
              <span className="at-label">倍速（0.5 ~ 2.0）</span>
              <input type="number" min={0.5} max={2} step={0.1} value={rate} onChange={(e) => setRate(e.target.value)} aria-label="倍速" />
            </label>
            <p className="at-hint">变速会改变音高：快放变高、慢放变低。</p>
          </div>
        )}

        {error && <div className="at-error" role="alert">{error}</div>}

        <div className="at-actions">
          <button type="button" className="at-btn at-btn--primary" onClick={() => void apply()} disabled={busy} aria-busy={busy}>
            {busy ? '正在处理…' : '应用'}
          </button>
          <button type="button" className="at-btn at-btn--quiet" onClick={requestClose} disabled={busy}>
            取消
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
