import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { fetchAssetBlob } from '@/api/client'
import { applyImageCrop } from '@/canvas/transform/applyTransform'
import { isDialogFocusCurrent, useDialogFocus } from '@/components/useDialogFocus'
import { readGridSplitContext, isGridSplitContextLive } from '@/canvas/grid-split/saveGridSplit'
import { pointToNatural } from '@/canvas/stageBox'
import { useStageFit } from '@/canvas/useStageFit'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import './ImageCropDialog.css'

/** 容器坐标上的选区（0–1 归一化后乘原图宽高，避免显示缩放影响） */
interface NormRect {
  x: number
  y: number
  w: number
  h: number
}

/**
 * 舞台高度上限：1366×768 下卡片 84vh ≈ 544px，减去舞台上下的固定内容
 * （标题 25 + 提示 18 + 动作行 34 + 间距与内边距 56 ≈ 133）后还剩 411，取 400。
 * 上限只是封顶：宽窗口下图片仍随可用宽度长大。
 */
const STAGE_CAP = 400

/** 图片裁剪弹窗：预览 + 拖拽框选 + 确认裁剪成新图片节点。 */
export function ImageCropDialog({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const savingRef = useRef(false)
  const requestClose = useCallback(() => {
    if (!savingRef.current) onClose()
  }, [onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: requestClose })
  const [url, setUrl] = useState<string | undefined>(undefined)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [rect, setRect] = useState<NormRect | null>(null)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const stageRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{ startX: number; startY: number } | null>(null)
  const { frameRef, stageStyle, imgStyle, overlayStyle, onImgLoad } = useStageFit(STAGE_CAP)

  const [context] = useState(() => readGridSplitContext(nodeId))

  // 加载图片
  useEffect(() => {
    let cancelled = false
    let objectUrl: string | undefined
    if (!context) {
      setPhase('error')
      setError('画布或这个图片的状态已经变了，请重新打开裁剪窗口')
      return
    }
    ;(async () => {
      try {
        const assetUrl = await fetchAssetBlob(context.source.assetId)
        if (cancelled) {
          URL.revokeObjectURL(assetUrl)
          return
        }
        objectUrl = assetUrl
        setUrl(assetUrl)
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

  /**
   * 指针 → 归一化选区坐标。
   *
   * 分母取**图片盒子**（= 舞台盒子），不是卡片宽度：修好之后两者重合，
   * 竖图也不会再把「图片里的 40%」算成「卡片里的 40%」。原图尺寸未知时返回 null。
   */
  const toFraction = (event: React.PointerEvent<HTMLDivElement>) => {
    const stage = stageRef.current
    const img = stage?.querySelector('img')
    const natural = { width: img?.naturalWidth || 0, height: img?.naturalHeight || 0 }
    if (!stage || !natural.width || !natural.height) return null
    const box = stage.getBoundingClientRect()
    if (!box.width || !box.height) return null
    const point = pointToNatural(
      { x: event.clientX - box.left, y: event.clientY - box.top },
      { width: box.width, height: box.height },
      natural,
    )
    return { x: point.x / natural.width, y: point.y / natural.height }
  }

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const point = toFraction(event)
    if (!point) return
    dragRef.current = { startX: point.x, startY: point.y }
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    const point = toFraction(event)
    if (!drag || !point) return
    const x = point.x
    const y = point.y
    const left = Math.max(0, Math.min(drag.startX, x))
    const top = Math.max(0, Math.min(drag.startY, y))
    const right = Math.min(1, Math.max(drag.startX, x))
    const bottom = Math.min(1, Math.max(drag.startY, y))
    setRect({ x: left, y: top, w: right - left, h: bottom - top })
  }

  const onPointerUp = () => {
    dragRef.current = null
  }

  const confirm = async () => {
    if (!context || !rect || savingRef.current) return
    if (!isGridSplitContextLive(context)) {
      setNotice('画布或账号已变化，请重新打开裁剪窗口')
      return
    }
    const node = useCanvasStore.getState().nodes.find(
      (n) => n.id === nodeId,
    ) as CanvasNode | undefined
    if (!node) {
      setNotice('这个图片节点已经不在画布上了')
      return
    }
    // 归一化选区 → 像素矩形（图片自然尺寸）；至少 1 像素，避免空选区
    const img = stageRef.current?.querySelector('img')
    const natW = img?.naturalWidth || 1
    const natH = img?.naturalHeight || 1
    const px = {
      x: rect.x * natW,
      y: rect.y * natH,
      w: Math.max(1, rect.w * natW),
      h: Math.max(1, rect.h * natH),
    }
    savingRef.current = true
    setSaving(true)
    setNotice('')
    try {
      const result = await applyImageCrop(node, px, '裁剪')
      if (result.ok) {
        if (isDialogFocusCurrent(dialogFocus.ref)) onClose()
        return
      }
      setNotice(result.message ?? '裁剪失败')
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return createPortal(
    <div {...dialogFocus} className="ic-overlay" role="dialog" aria-modal="true" aria-label="图片裁剪">
      <div className="ic-dialog">
        <h2 className="ic-title">裁剪图片</h2>

        {phase === 'loading' && <div className="ic-state">正在加载图片…</div>}
        {phase === 'error' && <div className="ic-error">{error}</div>}

        {phase === 'ready' && url && (
          <>
            <div className="ic-frame" ref={frameRef}>
              <div
                ref={stageRef}
                className="ic-stage"
                style={stageStyle}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerLeave={onPointerUp}
                data-testid="image-crop-stage"
              >
                <img
                  className="ic-img"
                  src={url}
                  alt="裁剪预览"
                  draggable={false}
                  style={imgStyle}
                  onLoad={onImgLoad}
                />
                <div className="ic-layer" style={overlayStyle} data-testid="image-crop-layer">
                  {rect && rect.w > 0.005 && rect.h > 0.005 && (
                    <div
                      className="ic-selection"
                      style={{
                        left: `${rect.x * 100}%`,
                        top: `${rect.y * 100}%`,
                        width: `${rect.w * 100}%`,
                        height: `${rect.h * 100}%`,
                      }}
                      data-testid="image-crop-selection"
                    />
                  )}
                </div>
              </div>
            </div>

            <p className="ic-hint">在图片上按住并拖动，框选要保留的区域</p>
            {notice && <div className="ic-notice" role="alert">{notice}</div>}

            <div className="ic-actions">
              <button type="button" className="ic-btn ic-btn--quiet" onClick={requestClose} disabled={saving}>
                取消
              </button>
              <button
                type="button"
                className="ic-btn ic-btn--primary"
                onClick={() => void confirm()}
                disabled={saving || !rect || rect.w <= 0.005 || rect.h <= 0.005}
                data-testid="image-crop-confirm"
              >
                {saving ? '裁剪中…' : '确认裁剪'}
              </button>
            </div>
          </>
        )}

        {phase === 'error' && (
          <div className="ic-actions">
            <button type="button" className="ic-btn ic-btn--quiet" onClick={requestClose} disabled={saving}>
              关闭
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
