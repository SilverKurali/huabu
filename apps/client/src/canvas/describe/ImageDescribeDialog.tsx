import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { describeImage, fetchAssetBlobData } from '@/api/client'
import { readGridSplitContext } from '@/canvas/grid-split/saveGridSplit'
import { isDialogFocusCurrent, useDialogFocus } from '@/components/useDialogFocus'

import './ImageDescribeDialog.css'

/** 14px 描边星标图标，替代原生 emoji。 */
function SparkleIcon() {
  return (
    <svg
      className="id-btn-icon"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.2 9.4 6.6 13.8 8 9.4 9.4 8 13.8 6.6 9.4 2.2 8 6.6 6.6Z" />
    </svg>
  )
}

/** 图片 AI 描述弹窗：视觉模型读图 → 中文画面描述（可复制）。 */
export function ImageDescribeDialog({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const callingRef = useRef(false)
  const requestClose = useCallback(() => {
    if (!callingRef.current) onClose()
  }, [onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: requestClose })
  const [url, setUrl] = useState<string | undefined>(undefined)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [description, setDescription] = useState('')
  const [calling, setCalling] = useState(false)
  const [copied, setCopied] = useState(false)
  const objectUrlRef = useRef<string | undefined>(undefined)

  const [context] = useState(() => readGridSplitContext(nodeId))

  useEffect(() => {
    let cancelled = false
    if (!context) {
      setPhase('error')
      setError('画布或这个图片的状态已经变了，请重新打开描述窗口')
      return
    }
    ;(async () => {
      try {
        const { blob } = await fetchAssetBlobData(context.source.assetId)
        if (cancelled) return
        const objectUrl = URL.createObjectURL(blob)
        objectUrlRef.current = objectUrl
        setUrl(objectUrl)
        setPhase('ready')
      } catch (err) {
        if (cancelled) return
        setPhase('error')
        setError(err instanceof Error ? err.message : '图片加载失败')
      }
    })()
    return () => {
      cancelled = true
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current)
    }
  }, [context])

  const run = async () => {
    if (!context || callingRef.current) return
    callingRef.current = true
    setCalling(true)
    setError('')
    setDescription('')
    setCopied(false)
    try {
      const res = await describeImage(context.source.assetId)
      if (isDialogFocusCurrent(dialogFocus.ref)) setDescription(res.description)
    } catch (err) {
      if (isDialogFocusCurrent(dialogFocus.ref)) setError(err instanceof Error ? err.message : '描述失败')
    } finally {
      callingRef.current = false
      setCalling(false)
    }
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(description)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setError('复制失败，请手动选中文字')
    }
  }

  return createPortal(
    <div
      {...dialogFocus}
      className="id-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="图片 AI 描述"
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose()
      }}
    >
      <div className="id-dialog">
        <div className="id-head">
          <h2 className="id-title">图片 AI 描述</h2>
          <p className="id-sub">让视觉模型读取画面细节，整理成一段可直接复用的中文提示词。</p>
        </div>

        {phase === 'loading' && <div className="id-state">正在加载图片…</div>}
        {phase === 'error' && <div className="id-error">{error}</div>}

        {phase === 'ready' && url && (
          <>
            <div className="id-stage">
              <img className="id-img" src={url} alt="描述预览" draggable={false} />
            </div>

            <div className="id-actions">
              <button
                type="button"
                className="id-btn id-btn--primary"
                onClick={() => void run()}
                disabled={calling}
                data-testid="image-describe-run"
              >
                <SparkleIcon />
                <span>{calling ? '生成中…' : '生成描述'}</span>
              </button>
            </div>

            {description && (
              <div className="id-result">
                <div className="id-result-head">
                  <span className="id-result-label">画面描述</span>
                  <button type="button" className="id-btn id-btn--quiet" onClick={() => void copy()}>
                    {copied ? '已复制' : '复制'}
                  </button>
                </div>
                <p className="id-description" data-testid="image-describe-result">{description}</p>
              </div>
            )}

            {error && <div className="id-notice" role="alert">{error}</div>}
          </>
        )}

        <div className="id-actions id-actions--end">
          <button type="button" className="id-btn id-btn--quiet" onClick={requestClose} disabled={calling}>
            关闭
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
