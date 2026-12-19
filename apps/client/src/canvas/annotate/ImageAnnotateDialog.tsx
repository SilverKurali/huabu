import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { fetchAssetBlobData } from '@/api/client'
import { applyImageAnnotate } from '@/canvas/transform/applyTransform'
import { isDialogFocusCurrent, useDialogFocus } from '@/components/useDialogFocus'
import { readGridSplitContext } from '@/canvas/grid-split/saveGridSplit'
import { pointToNatural } from '@/canvas/stageBox'
import { useStageFit } from '@/canvas/useStageFit'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { composeAnnotatedBlob, drawStroke, type StrokeContext, type StrokePoint } from './annotate'

import './ImageAnnotateDialog.css'

const COLORS = ['#ef4444', '#f59e0b', '#22c55e', '#3b82f6', '#ffffff']
const WIDTHS = [3, 6, 10]

/**
 * 舞台高度上限：1366×768 下卡片 84vh ≈ 544px，减去固定内容
 * （标题 25 + 工具条 34 + 提示 18 + 动作行 34 + 间距与内边距 68 ≈ 179）后剩 365，取 360。
 */
const STAGE_CAP = 360

/** 图片标注弹窗：画笔涂抹 → 合并到原图 → 保存为新图片节点。 */
export function ImageAnnotateDialog({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const savingRef = useRef(false)
  const requestClose = useCallback(() => {
    if (!savingRef.current) onClose()
  }, [onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: requestClose })
  const [url, setUrl] = useState<string | undefined>(undefined)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [color, setColor] = useState(COLORS[0])
  const [width, setWidth] = useState(WIDTHS[1])
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const sourceBlobRef = useRef<Blob | null>(null)
  const strokesRef = useRef<StrokePoint[][]>([])
  const currentRef = useRef<StrokePoint[] | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const { frameRef, stageStyle, imgStyle, overlayStyle, onImgLoad } = useStageFit(STAGE_CAP)

  const [context] = useState(() => readGridSplitContext(nodeId))

  useEffect(() => {
    let cancelled = false
    let objectUrl: string | undefined
    if (!context) {
      setPhase('error')
      setError('画布或这个图片的状态已经变了，请重新打开标注窗口')
      return
    }
    ;(async () => {
      try {
        const { blob } = await fetchAssetBlobData(context.source.assetId)
        if (cancelled) return
        sourceBlobRef.current = blob
        objectUrl = URL.createObjectURL(blob)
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
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [context])

  // 画笔重绘（顶层透明 canvas，只画笔画）
  const redraw = () => {
    const canvas = canvasRef.current
    const stage = stageRef.current
    if (!canvas || !stage) return
    const img = stage.querySelector('img')
    const natW = img?.naturalWidth || 1
    const natH = img?.naturalHeight || 1
    if (canvas.width !== natW || canvas.height !== natH) {
      canvas.width = natW
      canvas.height = natH
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const strokeCtx: StrokeContext = ctx
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    for (const stroke of strokesRef.current) {
      drawStroke(strokeCtx, stroke, color, width)
    }
    if (currentRef.current) {
      drawStroke(strokeCtx, currentRef.current, color, width)
    }
  }

  const toCanvasPoint = (event: React.PointerEvent<HTMLCanvasElement>): StrokePoint | null => {
    const stage = stageRef.current
    const img = stage?.querySelector('img')
    const natural = { width: img?.naturalWidth ?? 0, height: img?.naturalHeight ?? 0 }
    const rect = canvasRef.current!.getBoundingClientRect()
    if (!natural.width || !natural.height || !rect.width || !rect.height) return null
    // 覆盖层盒子 === 图片盒子（见 useStageFit），所以这里两轴同一个比例
    return pointToNatural(
      { x: event.clientX - rect.left, y: event.clientY - rect.top },
      { width: rect.width, height: rect.height },
      natural,
    )
  }

  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const point = toCanvasPoint(event)
    if (!point) return
    currentRef.current = [point]
    event.currentTarget.setPointerCapture(event.pointerId)
    redraw()
  }

  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!currentRef.current) return
    const point = toCanvasPoint(event)
    if (!point) return
    currentRef.current.push(point)
    redraw()
  }

  const onPointerUp = () => {
    if (currentRef.current && currentRef.current.length > 0) {
      strokesRef.current.push(currentRef.current)
    }
    currentRef.current = null
    redraw()
  }

  const confirm = async () => {
    if (savingRef.current) return
    savingRef.current = true
    const node = useCanvasStore.getState().nodes.find((n) => n.id === nodeId) as CanvasNode | undefined
    const source = sourceBlobRef.current
    if (!node || !source) {
      setNotice('图片已经不在画布上了')
      return
    }
    if (strokesRef.current.length === 0) {
      setNotice('还没有画任何标注')
      return
    }
    setSaving(true)
    setNotice('')
    try {
      const blob = await composeAnnotatedBlob(source, strokesRef.current, color, width)
      const result = await applyImageAnnotate(node, blob, '标注')
      if (result.ok) {
        if (isDialogFocusCurrent(dialogFocus.ref)) onClose()
        return
      }
      setNotice(result.message ?? '标注失败')
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '标注失败')
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return createPortal(
    <div {...dialogFocus} className="ia-overlay" role="dialog" aria-modal="true" aria-label="图片标注">
      <div className="ia-dialog">
        <h2 className="ia-title">标注图片</h2>

        {phase === 'loading' && <div className="ia-state">正在加载图片…</div>}
        {phase === 'error' && <div className="ia-error">{error}</div>}

        {phase === 'ready' && url && (
          <>
            <div className="ia-frame" ref={frameRef}>
              <div ref={stageRef} className="ia-stage" style={stageStyle}>
                <img
                  className="ia-img"
                  src={url}
                  alt="标注预览"
                  draggable={false}
                  style={imgStyle}
                  onLoad={onImgLoad}
                />
                <canvas
                  ref={canvasRef}
                  className="ia-canvas"
                  style={overlayStyle}
                  data-testid="image-annotate-canvas"
                  onPointerDown={onPointerDown}
                  onPointerMove={onPointerMove}
                  onPointerUp={onPointerUp}
                  onPointerLeave={onPointerUp}
                />
              </div>
            </div>

            <div className="ia-tools" role="group" aria-label="画笔工具">
              <div className="ia-colors">
                {COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    className={`ia-swatch${color === c ? ' ia-swatch--on' : ''}`}
                    style={{ background: c }}
                    aria-label={`颜色 ${c}`}
                    aria-pressed={color === c}
                    onClick={() => setColor(c)}
                  />
                ))}
              </div>
              <div className="ia-widths">
                {WIDTHS.map((w) => (
                  <button
                    key={w}
                    type="button"
                    className={`ia-width${width === w ? ' ia-width--on' : ''}`}
                    aria-label={`笔宽 ${w}`}
                    aria-pressed={width === w}
                    onClick={() => setWidth(w)}
                  >
                    <span style={{ width: w, height: w }} />
                  </button>
                ))}
              </div>
            </div>

            <p className="ia-hint">在图片上按住拖动，用画笔涂抹标注</p>
            {notice && <div className="ia-notice" role="alert">{notice}</div>}

            <div className="ia-actions">
              <button type="button" className="ia-btn ia-btn--quiet" onClick={requestClose} disabled={saving}>
                取消
              </button>
              <button
                type="button"
                className="ia-btn ia-btn--primary"
                onClick={() => void confirm()}
                disabled={saving}
                data-testid="image-annotate-confirm"
              >
                {saving ? '保存中…' : '保存标注'}
              </button>
            </div>
          </>
        )}

        {phase === 'error' && (
          <div className="ia-actions">
            <button type="button" className="ia-btn ia-btn--quiet" onClick={requestClose} disabled={saving}>
              关闭
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
