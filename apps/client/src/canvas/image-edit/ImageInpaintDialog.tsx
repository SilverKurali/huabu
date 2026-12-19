import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { fetchAssetBlobData, type ModelDto } from '@/api/client'
import { composeAnnotatedBlob, drawStroke, type StrokeContext, type StrokePoint } from '@/canvas/annotate/annotate'
import { Select, type SelectOption } from '@/components/Select'
import { isDialogFocusCurrent, useDialogFocus } from '@/components/useDialogFocus'
import { modelCreditLabel } from '@/canvas/balances'
import { readGridSplitContext } from '@/canvas/grid-split/saveGridSplit'
import { pointToNatural } from '@/canvas/stageBox'
import { useStageFit } from '@/canvas/useStageFit'
import { IMAGE_SHOT_COUNT, estimateImageShot, type ShotWallet } from '@/canvas/image-presets/imageShotCost'
import { ImageShotPrice } from '@/canvas/image-presets/ImageShotPrice'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { INPAINT_GUIDE_COLOR, composeMaskBlob, type InpaintDimensions } from './imageInpaint'
import { modelKey, runInpaint } from './imageInpaintRun'

import './ImageInpaintDialog.css'

/** 画笔粗细（原图像素）：按短边比例另有一档自动值，这里给三档手选 */
const WIDTHS = [8, 20, 40]

function imageModels(models: readonly ModelDto[]): ModelDto[] {
  return models
    .filter((model) => model.kind === 'image')
    .slice()
    .sort((a, b) => (a.credit_rate - b.credit_rate) || a.id.localeCompare(b.id))
}

/**
 * 钱包快照（付费 / 免费 / 免费通道窗口）。
 *
 * `windowOpen` 必须带上：不带的话 07:00 之前免费额度还没发放也会被算成
 * "半价兜底放行"，报价比服务端乐观，点下去只拿到 402。
 */
function readWallet(): ShotWallet {
  const state = useCanvasStore.getState()
  return {
    credits: state.credits,
    freeCredits: state.freeCredits,
    windowOpen: state.freeWallet?.window_open,
  }
}

/**
 * 舞台高度上限：1366×768 下卡片 86vh ≈ 557px，减去固定内容
 * （标题 25 + 两行提示 36 + 工具条 34 + 画笔宽度行 34 + 动作行 34 + 间距与内边距 ≈ 92）后剩 302，取 300。
 * 「重绘要求」与模型下拉在舞台下方、卡片本身可滚，所以不占这份预算。
 */
const STAGE_CAP = 300

/**
 * 局部重绘弹窗（涂色参考 + 本地蒙版合成）。
 *
 * 为什么不是原生 mask：国内图片 API 基本没有 `mask` 参数，所以这里走两步——
 * 1. 提交时额外给一张**红色涂抹标注图**当第二张参考图，用提示词说明「红色只表示选区」；
 * 2. 结果回来后在本地 canvas 上 `destination-in` 叠蒙版、`destination-over` 叠原图，
 *    把选区外的像素**逐像素还原**成原图，再上传。
 */
export function ImageInpaintDialog({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const requestClose = useCallback(() => {
    if (!submitLock.current) onClose()
  }, [onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: requestClose })
  const [context] = useState(() => readGridSplitContext(nodeId))
  const [url, setUrl] = useState<string | undefined>(undefined)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [width, setWidth] = useState(WIDTHS[1])
  const [prompt, setPrompt] = useState('')
  const [models, setModels] = useState<ModelDto[]>([])
  const [modelId, setModelId] = useState('')
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  // 提交后实际扣了多少（扣费那一刻就要看见，不能只写进日志）
  const [spend, setSpend] = useState('')
  const [wallet, setWallet] = useState<ShotWallet>(readWallet)
  const [strokeCount, setStrokeCount] = useState(0)
  const sourceBlobRef = useRef<Blob | null>(null)
  const strokesRef = useRef<StrokePoint[][]>([])
  const currentRef = useRef<StrokePoint[] | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const { frameRef, stageStyle, imgStyle, overlayStyle, onImgLoad } = useStageFit(STAGE_CAP)
  const cancelledRef = useRef(false)
  // 连点锁：`saving` 是状态，同一批事件里还是旧值，挡不住第二次提交（照抄 PromptPanel 的 ref 锁）
  const submitLock = useRef(false)

  useEffect(() => {
    const list = imageModels(useCanvasStore.getState().models)
    setModels(list)
    setModelId((current) => current || (list[0] ? modelKey(list[0]) : ''))
  }, [])

  useEffect(() => {
    let cancelled = false
    let objectUrl: string | undefined
    if (!context) {
      setPhase('error')
      setError('画布或这张图的状态已经变了，请重新打开局部重绘窗口')
      return
    }
    void (async () => {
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

  useEffect(() => {
    return () => {
      cancelledRef.current = true
    }
  }, [])

  const selectedModel = useMemo(
    () => models.find((model) => modelKey(model) === modelId) ?? null,
    [models, modelId],
  )

  const modelOptions = useMemo<SelectOption[]>(
    () =>
      models.length === 0
        ? [{ value: '', label: '（没有可用的图片模型）', disabled: true }]
        : models.map((model) => ({
            value: modelKey(model),
            label: `${model.display_name || model.id} · ${modelCreditLabel(model)}`,
          })),
    [models],
  )

  // 点下去之前先把「这一步大概花多少」算出来（单价 / 通道 / 合计 / 兜底提醒）
  const estimate = useMemo(
    () => estimateImageShot(selectedModel, wallet, IMAGE_SHOT_COUNT),
    [selectedModel, wallet],
  )

  const dims = (): InpaintDimensions | undefined => {
    const img = stageRef.current?.querySelector('img')
    const width = img?.naturalWidth ?? 0
    const height = img?.naturalHeight ?? 0
    if (!width || !height) return undefined
    return { width, height }
  }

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
      drawStroke(strokeCtx, stroke, INPAINT_GUIDE_COLOR, width)
    }
    if (currentRef.current) {
      drawStroke(strokeCtx, currentRef.current, INPAINT_GUIDE_COLOR, width)
    }
  }

  const toCanvasPoint = (event: React.PointerEvent<HTMLCanvasElement>): StrokePoint | null => {
    const stage = stageRef.current
    const img = stage?.querySelector('img')
    const natural = { width: img?.naturalWidth ?? 0, height: img?.naturalHeight ?? 0 }
    const rect = canvasRef.current!.getBoundingClientRect()
    if (!natural.width || !natural.height || !rect.width || !rect.height) return null
    // 覆盖层盒子 === 图片盒子（见 useStageFit）：涂抹点才不会朝舞台左上角甩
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
      setStrokeCount(strokesRef.current.length)
    }
    currentRef.current = null
    redraw()
  }

  const clearStrokes = () => {
    strokesRef.current = []
    currentRef.current = null
    setStrokeCount(0)
    redraw()
  }

  const confirm = async () => {
    // ref 锁先拦一道：同一批事件里连点，`saving` 还没重新渲染，光靠它挡不住
    if (submitLock.current) return
    const node = useCanvasStore.getState().nodes.find((item) => item.id === nodeId) as CanvasNode | undefined
    const source = sourceBlobRef.current
    const dimensions = dims()
    if (!node || !source || !dimensions) {
      setNotice('图片已经不在画布上了，请重新打开窗口')
      return
    }
    // 空蒙版绝不发请求：一次生成就要扣钱
    if (strokesRef.current.length === 0) {
      setNotice('还没有涂抹任何区域：先用画笔标出要修改的地方，再开始重绘')
      return
    }
    if (!modelId) {
      setNotice('没有可用的图片模型，先刷新页面再试')
      return
    }
    submitLock.current = true
    setSaving(true)
    setNotice('')
    setSpend('')
    try {
      const guide = await composeAnnotatedBlob(source, strokesRef.current, INPAINT_GUIDE_COLOR, width)
      const mask = await composeMaskBlob(dimensions, strokesRef.current, width)
      // 引导图与蒙版都由原图同一批笔迹生成，尺寸天然一致；
      // 真正的尺寸一致性由 runInpaint 的 checkInpaintSizes 与 composeInpaintBlob 双重把关。
      const result = await runInpaint(
        {
          nodeId,
          title: `${context?.source.title ?? '图片'} · 局部重绘`,
          prompt,
          modelId,
          guide,
          mask: mask.blob,
          sizes: { original: dimensions, mask: dimensions, guide: dimensions },
          maskEmpty: mask.empty,
        },
        {
          isCancelled: () => cancelledRef.current,
          // 收尾清理：成功失败都把大 blob 与笔迹放掉
          onCleanup: () => {
            sourceBlobRef.current = null
            strokesRef.current = []
            currentRef.current = null
          },
        },
      )
      if (result.billing) setSpend(result.billing.text)
      if (result.status === 'succeeded') {
        if (isDialogFocusCurrent(dialogFocus.ref)) onClose()
        return
      }
      setNotice(result.message)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '局部重绘失败')
    } finally {
      submitLock.current = false
      setSaving(false)
      // 扣过费之后余额变了，报价块要跟着刷新
      setWallet(readWallet())
    }
  }

  return createPortal(
    <div
      {...dialogFocus}
      className="ii-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="局部重绘"
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose()
      }}
    >
      <div className="ii-dialog">
        <div className="ii-head">
          <h2 className="ii-title">局部重绘</h2>
          <p className="ii-hint">
            用画笔涂出要改的区域（红色只作选区标记，不会画进成图）。选区外像素逐像素保留原图，结果另存为新节点。
          </p>
        </div>

        {phase === 'loading' && <div className="ii-state">正在加载图片…</div>}
        {phase === 'error' && <div className="ii-error">{error}</div>}

        {phase === 'ready' && url && (
          <>
            <div className="ii-frame" ref={frameRef}>
              <div ref={stageRef} className="ii-stage" style={stageStyle}>
                <img
                  className="ii-img"
                  src={url}
                  alt="重绘预览"
                  draggable={false}
                  style={imgStyle}
                  onLoad={onImgLoad}
                />
                <canvas
                  ref={canvasRef}
                  className="ii-canvas"
                  style={overlayStyle}
                  data-testid="image-inpaint-canvas"
                  onPointerDown={onPointerDown}
                  onPointerMove={onPointerMove}
                  onPointerUp={onPointerUp}
                  onPointerLeave={onPointerUp}
                />
              </div>
            </div>

            <div className="ii-tools" role="group" aria-label="画笔工具">
              <div className="ii-widths">
                {WIDTHS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={`ii-width${width === value ? ' ii-width--on' : ''}`}
                    aria-label={`笔宽 ${value}`}
                    aria-pressed={width === value}
                    data-testid={`image-inpaint-width-${value}`}
                    onClick={() => setWidth(value)}
                  >
                    <span style={{ width: Math.max(6, value / 2), height: Math.max(6, value / 2) }} />
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="ii-btn ii-btn--quiet"
                onClick={clearStrokes}
                data-testid="image-inpaint-clear"
              >
                清空涂抹
              </button>
              <span className="ii-count" data-testid="image-inpaint-count">
                已涂 {strokeCount} 笔
              </span>
            </div>

            <label className="ii-field">
              <div className="ii-field__head">
                <span className="ii-field__label">想把涂红的地方改成什么？</span>
                <span className="ii-field__hint">中文即可，越具体越好</span>
              </div>
              <textarea
                value={prompt}
                rows={3}
                placeholder="例如：把杯子换成玻璃水杯，保持桌面的光一致"
                data-testid="image-inpaint-prompt"
                onChange={(event) => setPrompt(event.target.value)}
              />
            </label>

            <div className="ii-field">
              <div className="ii-field__head">
                <span className="ii-field__label">用哪个模型来重绘？</span>
              </div>
              <Select
                value={modelId}
                options={modelOptions}
                onChange={setModelId}
                ariaLabel="用哪个模型来重绘？"
                testId="image-inpaint-model"
                disabled={saving || models.length === 0}
                className="ii-select"
              />
            </div>

            <ImageShotPrice estimate={estimate} testIdPrefix="image-inpaint" />

            {notice && (
              <div className="ii-notice" role="alert" data-testid="image-inpaint-notice">
                {notice}
              </div>
            )}

            {spend && (
              <div className="ii-notice" role="status" data-testid="image-inpaint-spend">
                {spend}
              </div>
            )}

            <div className="ii-actions">
              <button type="button" className="ii-btn ii-btn--quiet" onClick={requestClose} disabled={saving}>
                取消
              </button>
              <button
                type="button"
                className="ii-btn ii-btn--primary"
                onClick={() => void confirm()}
                disabled={saving || Boolean(estimate?.blockedMessage)}
                data-testid="image-inpaint-confirm"
              >
                {saving ? '重绘中…' : '开始重绘'}
              </button>
            </div>
          </>
        )}

        {phase === 'error' && (
          <div className="ii-actions">
            <button type="button" className="ii-btn ii-btn--quiet" onClick={requestClose} disabled={saving}>
              关闭
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
