import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'

import { fetchAssetBlobData, validateAssets } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'

import {
  checkSourceImageDimensions,
  checkSourceImageMetadata,
  clearSelection,
  createGridPreview,
  DEFAULT_GRID_SIZE,
  decodeGridSource,
  fitImageDisplay,
  gridCells,
  GridSplitError,
  isGridSize,
  isPreviewCurrent,
  normalizeSelection,
  renderSelectedCells,
  selectAllCells,
  stageHeightCap,
  toggleCell,
  type DecodedGridSource,
  type DisplayFit,
  type GridPreviewDraft,
  type GridPreviewState,
  type GridSize,
} from './gridSplit'
import {
  isGridSplitContextLive,
  readGridSplitContext,
  saveGridCellsAsNodes,
  type GridSaveResult,
  type GridSplitContext,
} from './saveGridSplit'

import './ImageGridSplitDialog.css'

type Notice = { tone: 'ok' | 'error'; text: string }
type Phase = 'loading' | 'ready' | 'error'

/** 焦点环：包含原生控件 */
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), '
  + 'textarea:not([disabled]), audio[controls], video[controls], [tabindex]:not([tabindex="-1"])'

const CLOSED_MESSAGE = '画布、账号或这张图片已变化，宫格切分窗口已关闭（没有向画布写入任何内容）'

/**
 * 卡片左侧的格型图标：一个正方形 + 内部 n-1 条分割线，15px 描边 SVG。
 * 纯装饰（aria-hidden），文字仍然是按钮的唯一可访问名。
 */
function GridGlyph({ size }: { size: GridSize }) {
  const marks = Array.from({ length: size - 1 }, (_, index) => ((index + 1) * 15) / size + 4.5)
  return (
    <svg
      className="igs-glyph"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="4.5" y="4.5" width="15" height="15" rx="1" />
      {marks.map((at) => (
        <line key={`v-${at}`} x1={at} y1="4.5" x2={at} y2="19.5" />
      ))}
      {marks.map((at) => (
        <line key={`h-${at}`} x1="4.5" y1={at} x2="19.5" y2={at} />
      ))}
    </svg>
  )
}

/**
 * R13「图片宫格切分」窗口。
 *
 * 源图按需加载（先归属校验，再带 auth 取 Blob），只接受 png/jpeg/webp、<=10MiB、
 * 单边 <=8192、总像素 <=16,777,216 的**解码后正常朝向**图。展示等分编号网格，
 * 默认全选，可逐格取消/全选/清空。「预览切分」只在本地按整数边界生成所选格的
 * 真实 PNG（格号 + 真实尺寸），不上传、不生成、不扣积分。
 *
 * 保存走 `saveGridCellsAsNodes`（顺序 uploadImage → fresh 归属 → 一次 insertLibraryAssets）：
 * 只新增 image 节点，原图/边/分组/参数完全不变。
 *
 * 边界：
 * - 每 await 之后重读上下文（绑定/世代/导航/身份/token/源节点），一变就关窗、零写入；
 * - 选择或格型一变，旧预览立刻作废（迟到的 toBlob 结果直接丢弃）；
 * - 关窗/卸载时释放源与所有预览 objectURL，并立刻停掉在飞的上传/渲染。
 */
export function ImageGridSplitDialog({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const [context] = useState<GridSplitContext | null>(() => readGridSplitContext(nodeId))
  const contextRef = useRef(context)

  const [closed, setClosed] = useState(false)
  const closedRef = useRef(false)
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const panelRef = useRef<HTMLDivElement>(null)
  /** 挂载轮次：StrictMode 的 setup → cleanup → setup 靠它区分"重放"与"真卸载" */
  const mountSeq = useRef(0)
  /**
   * 生命周期 token：effect setup 与 cleanup 都会 +1。
   * 父层卸载时 `closedRef` 不会变，只有它能立刻取消在飞的上传/保存。
   */
  const lifeSeq = useRef(0)
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  const decodedRef = useRef<DecodedGridSource | null>(null)
  const draftRef = useRef<GridPreviewDraft | null>(null)
  const draftUrlsRef = useRef<string[]>([])
  /** 预览序号：每换一次选择/格型或开始新预览 +1，迟到的 toBlob 靠它判断自己已过期 */
  const previewSeq = useRef(0)
  const previewingRef = useRef(false)
  const savingRef = useRef(false)
  /** 用户主动关窗（而非上下文失效）：关窗后在飞保存的最终结果要发到画布提示条 */
  const closedByUserRef = useRef(false)
  const stageRef = useRef<HTMLDivElement | null>(null)
  /** 预览结果区：草稿一出现就把它滚进视野，用户点完「预览切分」要立刻看到格子 */
  const previewRef = useRef<HTMLElement | null>(null)

  const [size, setSize] = useState<GridSize>(DEFAULT_GRID_SIZE)
  const [selection, setSelection] = useState<number[]>(() => selectAllCells(DEFAULT_GRID_SIZE))

  const [sourcePhase, setSourcePhase] = useState<Phase>(context ? 'loading' : 'error')
  const [sourceError, setSourceError] = useState(context ? '' : '画布或这张图片的状态已经变了，请重新打开')
  const [source, setSource] = useState<{ url: string; width: number; height: number } | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  /** 源图实际显示的矩形（整数像素）：`<img>` 与选格叠层共用这一个盒子 */
  const [fit, setFit] = useState<DisplayFit | null>(null)
  const [viewportHeight, setViewportHeight] = useState(() => (
    typeof window === 'undefined' ? 0 : window.innerHeight
  ))

  const [previewing, setPreviewing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [draft, setDraft] = useState<GridPreviewDraft | null>(null)
  const [previewUrls, setPreviewUrls] = useState<string[]>([])
  const [draftState, setDraftState] = useState<GridPreviewState>('fresh')
  const [notice, setNotice] = useState<Notice | null>(null)

  const storeCanvasId = useCanvasStore((s) => s.canvasId)
  const liveNodes = useCanvasStore((s) => s.nodes)
  const navCanvasId = useProjectStore((s) => s.canvasId)

  const clearDraft = useCallback(() => {
    for (const url of draftUrlsRef.current) URL.revokeObjectURL(url)
    draftUrlsRef.current = []
    draftRef.current = null
    setPreviewUrls([])
    setDraft(null)
    setDraftState('fresh')
    setProgress(null)
  }, [])

  const close = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    closedByUserRef.current = true
    previewSeq.current += 1
    setClosed(true)
    onCloseRef.current()
  }, [])

  /** 上下文失效：不提示确认，直接关掉，并把原因留在画布的提示条上（弹窗已经不在了） */
  const forceClose = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    previewSeq.current += 1
    useCanvasStore.getState().setConnectionNotice(CLOSED_MESSAGE)
    setClosed(true)
    onCloseRef.current()
  }, [])

  // 打开时收焦点；**真卸载**时作废在飞结果、释放所有 URL
  useEffect(() => {
    mountSeq.current += 1
    const mine = mountSeq.current
    lifeSeq.current += 1
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panelRef.current?.focus()
    return () => {
      // 这里**不能**把 closedRef 置 true：StrictMode 的 setup → cleanup → setup 会把窗口
      // 永久标记成关闭态（源加载被丢弃、关闭按钮直接 return）。
      previewSeq.current += 1
      lifeSeq.current += 1
      setTimeout(() => {
        if (mountSeq.current !== mine) return
        if (draftUrlsRef.current.length > 0) {
          for (const url of draftUrlsRef.current) URL.revokeObjectURL(url)
          draftUrlsRef.current = []
        }
        const restore = restoreFocusRef.current
        restoreFocusRef.current = null
        if (restore && restore !== document.body && document.contains(restore)) restore.focus()
      }, 0)
    }
  }, [])

  // 切画布 / 源节点变了（产物替换、变忙、被删）/ 换身份：一律关窗，零写入
  useEffect(() => {
    if (closed) return
    const current = contextRef.current
    if (!current) return
    if (!isGridSplitContextLive(current)) forceClose()
  }, [storeCanvasId, navCanvasId, liveNodes, closed, forceClose])

  // 选择或格型一变：旧预览立即作废（在飞渲染也靠 previewSeq 立刻停手）
  const selectionKey = selection.join(',')
  useEffect(() => {
    previewSeq.current += 1
    if (draftRef.current || draftUrlsRef.current.length > 0) clearDraft()
  }, [size, selectionKey, clearDraft])

  // 草稿一出来就把预览滚进视野：源图区高，预览块必然落在折叠线以下，
  // 不滚过去等于"点了预览却看不到"。（jsdom 没有 scrollIntoView，可选调用即可）
  const revealPreview = useCallback(() => {
    previewRef.current?.scrollIntoView?.({ block: 'end' })
  }, [])
  useEffect(() => {
    if (!draft || previewUrls.length === 0) return
    revealPreview()
  }, [draft, previewUrls.length, revealPreview])

  // 源图：归属校验 → 带 auth 取 Blob → 类型/体积闸门 → 解码（EXIF 正常朝向）
  useEffect(() => {
    const current = contextRef.current
    if (!current || closed) return
    let alive = true
    const lost = () => !alive || closedRef.current || !isGridSplitContextLive(current)
    const fail = (message: string) => {
      if (!alive) return
      setSourcePhase('error')
      setSourceError(message)
      setSource(null)
    }
    setSourcePhase('loading')
    setSourceError('')

    void (async () => {
      let proofs
      try {
        proofs = await validateAssets([current.source.assetId])
      } catch (error) {
        if (lost()) return
        fail(`没能确认原图归属：${error instanceof Error ? error.message : '请求失败'}`)
        return
      }
      if (lost()) return
      if (!proofs.some((asset) => asset?.id === current.source.assetId && asset.kind === 'image')) {
        fail('原图已不在你的素材库里或类型已变化，无法切分')
        return
      }

      let data
      try {
        data = await fetchAssetBlobData(current.source.assetId)
      } catch (error) {
        if (lost()) return
        fail(`图片加载失败：${error instanceof Error ? error.message : '请求失败'}`)
        return
      }
      if (lost()) return
      const meta = checkSourceImageMetadata({ mime: data.mime, bytes: data.blob.size })
      if (!meta.ok) {
        fail(meta.reason)
        return
      }

      let decoded: DecodedGridSource
      try {
        decoded = await decodeGridSource(data.blob)
      } catch (error) {
        if (lost()) return
        fail(error instanceof Error ? error.message : '这张图片无法解码，换一张图再试')
        return
      }
      if (lost()) {
        decoded.release()
        return
      }
      decodedRef.current?.release()
      decodedRef.current = decoded
      setSource({ url: decoded.image.src, width: decoded.width, height: decoded.height })
      setSourcePhase('ready')
    })()

    return () => {
      alive = false
      decodedRef.current?.release()
      decodedRef.current = null
    }
  }, [reloadKey, closed])

  // 源图实际显示的矩形：舞台可用宽度 × 高度上限，按图像自身比例等比适配
  useLayoutEffect(() => {
    if (sourcePhase !== 'ready' || !source) {
      setFit(null)
      return
    }
    const imageWidth = source.width
    const imageHeight = source.height
    const measure = () => {
      const element = stageRef.current
      if (!element) return
      // clientWidth 不含边框：适配矩形要的是可用内容宽；无布局环境（jsdom）退回 rect
      const rect = element.getBoundingClientRect()
      const containerWidth = element.clientWidth || rect.width || 0
      const next = fitImageDisplay({
        containerWidth,
        containerHeight: stageHeightCap(window.innerHeight),
        imageWidth,
        imageHeight,
      })
      setFit((prev) => (prev && prev.width === next.width && prev.height === next.height ? prev : next))
      setViewportHeight((prev) => (prev === window.innerHeight ? prev : window.innerHeight))
    }
    measure()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    if (observer && stageRef.current) observer.observe(stageRef.current)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [sourcePhase, source])

  /**
   * 用户主动关窗后，在飞保存的最终结果必须让人看得见：把 core 的最终 message
   * （已上传保留数量 / 未知结果 / 0 上传）发到画布提示条。
   *
   * 只在**同一身份、同一绑定、同一导航目标、源节点仍是原图**时发布：换账号/换服务/
   * 换画布之后既不泄露旧批信息，也不会把旧批提示写到新画布上。
   * 取消守卫一点没放宽：保存服务本身仍然立刻停手、零插入，这里只是补上"可见性"。
   */
  function publishClosedSaveResult(result: GridSaveResult) {
    if (!closedByUserRef.current) return
    const current = contextRef.current
    if (!current || !isGridSplitContextLive(current)) return
    const store = useCanvasStore.getState()
    if (result.status === 'busy') return
    if (result.status === 'aborted' && result.uploadedCount === 0) {
      store.setConnectionNotice('已关闭宫格切分：这批格子没有上传，画布未改变')
      return
    }
    store.setConnectionNotice(result.message)
  }

  const busy = previewing || saving
  const dimsCheck = source ? checkSourceImageDimensions({ width: source.width, height: source.height, size }) : null
  const dimsOk = dimsCheck?.ok ?? false
  const cells = source && dimsOk ? gridCells(source.width, source.height, size) : []
  const canPreview = sourcePhase === 'ready' && dimsOk && selection.length > 0 && !busy && !closed
  const canSave = Boolean(draft) && draftState === 'fresh' && !busy && !closed
    && Boolean(draft && isPreviewCurrent(draft, { size, selection }))

  function chooseSize(next: GridSize) {
    if (busy || next === size) return
    setSize(next)
    // 换格型后按新格型重新全选（旧选择在新格型里没有意义）
    setSelection(selectAllCells(next))
  }

  function toggle(index: number) {
    if (busy) return
    setSelection((current) => toggleCell(current, index, size))
  }

  function selectAll() {
    if (busy) return
    setSelection(selectAllCells(size))
  }

  function selectNone() {
    if (busy) return
    setSelection(clearSelection())
  }

  async function preview() {
    const current = contextRef.current
    const decoded = decodedRef.current
    if (!current || !decoded || closedRef.current) return
    if (previewingRef.current || savingRef.current) return
    if (!isGridSize(size)) return
    const picked = normalizeSelection(selection, size)
    if (picked.length === 0) {
      setNotice({ tone: 'error', text: '至少选择一格再预览切分' })
      return
    }
    if (!isGridSplitContextLive(current)) {
      forceClose()
      return
    }

    const seq = ++previewSeq.current
    const lifeAtStart = lifeSeq.current
    const alive = () => !closedRef.current && lifeSeq.current === lifeAtStart && previewSeq.current === seq
    previewingRef.current = true
    setPreviewing(true)
    setNotice(null)
    setProgress({ done: 0, total: picked.length })
    try {
      const result = await renderSelectedCells({
        source: { image: decoded.image, width: decoded.width, height: decoded.height },
        size,
        selection: picked,
        isCancelled: () => !alive(),
        onProgress: (done, total) => {
          if (alive()) setProgress({ done, total })
        },
      })
      if (!alive()) return
      // toBlob 期间换账号/换服务/切画布/源图变了：这批预览不许发布
      if (!isGridSplitContextLive(current)) {
        forceClose()
        return
      }
      if (!result.ok) {
        if (!result.cancelled) setNotice({ tone: 'error', text: result.reason })
        return
      }

      const urls = result.cells.map((cell) => URL.createObjectURL(cell.blob))
      // 换新草稿：先回收上一批 URL
      for (const old of draftUrlsRef.current) URL.revokeObjectURL(old)
      draftUrlsRef.current = urls
      const next = createGridPreview({ size, selection: picked, cells: result.cells, seq })
      draftRef.current = next
      setDraft(next)
      setPreviewUrls(urls)
      setDraftState('fresh')
      setNotice({
        tone: 'ok',
        text: `已生成 ${result.cells.length} 格预览（PNG，按格号顺序），可以保存为图片节点`,
      })
    } catch (error) {
      if (!alive()) return
      setNotice({
        tone: 'error',
        text: error instanceof GridSplitError ? error.message : '预览失败，请重试',
      })
    } finally {
      previewingRef.current = false
      if (!closedRef.current && lifeSeq.current === lifeAtStart) {
        setPreviewing(false)
        setProgress(null)
      }
    }
  }

  async function save() {
    const current = contextRef.current
    const decoded = decodedRef.current
    const batch = draftRef.current
    if (!current || !decoded || !batch || savingRef.current || closedRef.current) return
    if (draftState !== 'fresh') return

    const lifeAtStart = lifeSeq.current
    savingRef.current = true
    setSaving(true)
    setNotice(null)
    try {
      const result = await saveGridCellsAsNodes({
        context: current,
        preview: batch,
        dimensions: { width: decoded.width, height: decoded.height },
        // 父层卸载时 closedRef 不会变：必须靠生命周期 token，否则回执回来还会插进用户已离开的画布
        isCancelled: () => closedRef.current || lifeSeq.current !== lifeAtStart || draftRef.current !== batch,
      })
      if (closedRef.current || lifeSeq.current !== lifeAtStart) {
        // 关窗/卸载：不写 React 状态；用户主动关的、且上下文仍可信时把结果发到提示条
        publishClosedSaveResult(result)
        return
      }
      // 草稿状态由服务层改写（claim/release）：这里同步到 UI，按钮据此禁用
      setDraftState(batch.state)
      if (result.status === 'busy') return
      setNotice({ tone: result.status === 'saved' ? 'ok' : 'error', text: result.message })
    } finally {
      savingRef.current = false
      if (!closedRef.current && lifeSeq.current === lifeAtStart) setSaving(false)
    }
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      // portal 里的 React 事件仍沿组件树冒泡，不拦住会把 Esc 递给节点卡（那里是"收起参数"）
      event.stopPropagation()
      event.preventDefault()
      close()
      return
    }
    if (event.key !== 'Tab') return
    const panel = panelRef.current
    const focusables = panel?.querySelectorAll<HTMLElement>(FOCUSABLE)
    if (!focusables || focusables.length === 0) return
    const list = Array.from(focusables)
    const first = list[0]
    const last = list[list.length - 1]
    if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  if (closed) return null

  const title = context?.source.title ?? ''
  const stageCap = stageHeightCap(viewportHeight)
  const fitted = fit && fit.width > 0 ? fit : null

  /*
   * 「当前框到哪几格」用一句人话写出来（不是一串计数）：格号只在**部分选中**时出现，
   * 全选就说"整张图都会切"。右边的「已选 N / M 格」只是副信息，留给需要对数的人。
   */
  const pickedNumbers = selection.map((index) => index + 1)
  const allPicked = size > 0 && selection.length === size * size
  const selectionSay = selection.length === 0
    ? '至少选择一格再预览切分'
    : allPicked
      ? `整张图都会切，一共 ${size * size} 块`
      : `只切第 ${pickedNumbers.slice(0, 6).join('、')} 格${pickedNumbers.length > 6 ? ' 等' : ''}`
  /** 保存后画布上会多出几个图片节点：有草稿就以草稿为准，没草稿就看当前选择 */
  const plannedCount = draft ? draft.cells.length : selection.length

  return createPortal(
    <div
      className="igs-backdrop nokey"
      onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="图片宫格切分"
        aria-labelledby="igs-title"
        data-testid="grid-split-dialog"
        className="igs-panel nokey"
        ref={panelRef}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <header className="igs-head">
          <div className="igs-head-main">
            <h3 className="igs-title" id="igs-title">图片宫格切分</h3>
            <p className="igs-lede">把这张图切成几块，每块存成一张新图片</p>
            <p className="igs-meta">
              {title ? `源图：${title}` : '源图'}
              {source ? ` · 原尺寸 ${source.width}×${source.height}` : ''}
            </p>
          </div>
          <button type="button" className="igs-close" aria-label="关闭宫格切分窗口" onClick={close}>×</button>
        </header>

        <div className="igs-body">
          {sourcePhase === 'loading' && (
            <div className="igs-state" role="status">正在加载图片…</div>
          )}

          {sourcePhase === 'error' && (
            <div className="igs-state igs-state--error" role="alert">
              <div>{sourceError}</div>
              <button
                type="button"
                className="igs-btn"
                onClick={() => setReloadKey((key) => key + 1)}
              >
                重试加载
              </button>
            </div>
          )}

          {sourcePhase === 'ready' && source && (
            <>
              <div
                className="igs-stage"
                ref={stageRef}
                style={{
                  // 上限与下限都以量出来的矩形为准：min 永远不大于 max，不会出现一帧自相矛盾
                  maxHeight: `${Math.max(stageCap, fitted ? fitted.height : 0)}px`,
                  // 源图区高度下限 = 量出来的显示矩形：内容再多也不许被压扁裁掉格子
                  minHeight: fitted ? `${fitted.height}px` : undefined,
                }}
              >
                {/* 显示矩形 = 图像本体：叠层 inset:0 跟着它，所以格线永远落在图上，不落在留白上 */}
                <div
                  className="igs-frame"
                  data-testid="grid-frame"
                  /* 量出来的显示矩形与源尺寸一起暴露出去：浏览器里可直接核对叠层/图/格子是否同框 */
                  data-fit-width={fitted ? String(fitted.width) : undefined}
                  data-fit-height={fitted ? String(fitted.height) : undefined}
                  data-source-width={String(source.width)}
                  data-source-height={String(source.height)}
                  style={fitted ? { width: `${fitted.width}px`, height: `${fitted.height}px` } : undefined}
                >
                  <img
                    className="igs-source"
                    data-testid="grid-source-image"
                    src={source.url}
                    alt={`${title || '源图'}（${source.width}×${source.height}）`}
                    style={fitted
                      ? { width: '100%', height: '100%' }
                      : { maxWidth: '100%', maxHeight: `${stageCap}px` }}
                  />
                  {dimsOk && fitted && (
                  <div
                    className="igs-grid"
                    style={{
                      gridTemplateColumns: `repeat(${size}, 1fr)`,
                      gridTemplateRows: `repeat(${size}, 1fr)`,
                    }}
                  >
                    {cells.map((cell) => {
                      const on = selection.includes(cell.index)
                      return (
                        <button
                          key={cell.index}
                          type="button"
                          data-testid={`grid-cell-${cell.number}`}
                          aria-label={`第 ${cell.number} 格`}
                          aria-pressed={on}
                          disabled={busy}
                          className={on ? 'igs-cell is-on' : 'igs-cell'}
                          onClick={() => toggle(cell.index)}
                        >
                          <span className="igs-cell-number">{cell.number}</span>
                        </button>
                      )
                    })}
                  </div>
                  )}
                </div>
              </div>

              {!dimsOk && dimsCheck && !dimsCheck.ok && (
                <div className="igs-state igs-state--error" role="alert">{dimsCheck.reason}</div>
              )}

              {/* 参数一律问句：问的是"切成几块"，不摆一张行列/边距的表 */}
              <div className="igs-pick">
                <span className="igs-ask-q">切成几块？</span>
                <div className="igs-sizes" role="group" aria-label="格型">
                  <button
                    type="button"
                    data-testid="grid-size-2"
                    aria-pressed={size === 2}
                    disabled={busy}
                    className={size === 2 ? 'igs-size-card is-active' : 'igs-size-card'}
                    onClick={() => chooseSize(2)}
                  >
                    <span className="igs-size-top">
                      <GridGlyph size={2} />
                      <span className="igs-size-name">四宫格（2×2）</span>
                      <span
                        className={size === 2 ? 'igs-size-check' : 'igs-size-check is-idle'}
                        aria-hidden="true"
                      >
                        ✓
                      </span>
                    </span>
                    <span className="igs-size-desc" aria-hidden="true">切成 4 块</span>
                  </button>
                  <button
                    type="button"
                    data-testid="grid-size-3"
                    aria-pressed={size === 3}
                    disabled={busy}
                    className={size === 3 ? 'igs-size-card is-active' : 'igs-size-card'}
                    onClick={() => chooseSize(3)}
                  >
                    <span className="igs-size-top">
                      <GridGlyph size={3} />
                      <span className="igs-size-name">九宫格（3×3）</span>
                      <span
                        className={size === 3 ? 'igs-size-check' : 'igs-size-check is-idle'}
                        aria-hidden="true"
                      >
                        ✓
                      </span>
                    </span>
                    <span className="igs-size-desc" aria-hidden="true">切成 9 块</span>
                  </button>
                </div>
              </div>

              {/* 「当前框到哪几格」先说人话；右侧的 N / M 格只是给要对数的人看的副信息 */}
              <div className="igs-selection">
                <span className="igs-selection-say" role="status">{selectionSay}</span>
                <span className="igs-count">
                  {`已选 ${selection.length} / ${size * size} 格`}
                </span>
                <button type="button" className="igs-btn igs-btn--quiet" disabled={busy} onClick={selectAll}>全选</button>
                <button type="button" className="igs-btn igs-btn--quiet" disabled={busy} onClick={selectNone}>清空</button>
                <button
                  type="button"
                  className="igs-btn igs-btn--go"
                  disabled={!canPreview}
                  onClick={() => { void preview() }}
                >
                  预览切分
                </button>
                {previewing && (
                  <span className="igs-progress" role="status">
                    {progress ? `正在生成预览 ${progress.done}/${progress.total}…` : '正在生成预览…'}
                  </span>
                )}
                {saving && <span className="igs-progress" role="status">正在保存…</span>}
              </div>

              {/* 次要说明收进 details：折叠的是视觉，DOM 照常渲染（可展开、可读屏、测试照旧） */}
              <details className="igs-more">
                <summary>它是怎么切的？</summary>
                <p className="igs-hint">
                  按等分网格切分，不自动识别边框；每格按原像素切出、不缩放。切换格型或选择会作废旧预览。
                </p>
              </details>
            </>
          )}

          {/* 结果预览：一句话 + 一条链路 + 一次性后果，替代"再读一遍参数" */}
          {sourcePhase === 'ready' && source && plannedCount > 0 && (
            <div className="igs-result">
              <div className="igs-result-main">
                <span className="igs-result-title">{`保存后画布上会出现 ${plannedCount} 个图片节点`}</span>
                <span className="igs-chain">
                  <span className="igs-chain-node">你的原图</span>
                  <span className="igs-chain-arrow" aria-hidden="true">→</span>
                  <span className="igs-chain-node igs-chain-node--last">{`图片节点 × ${plannedCount}`}</span>
                </span>
              </div>
              <span className="igs-result-note">插入只是把节点摆到画布上：不提交任务、不扣费，随时可撤销。</span>
            </div>
          )}

          {notice && (
            <div
              className={`igs-notice igs-notice--${notice.tone}`}
              data-testid="grid-notice"
              role={notice.tone === 'error' ? 'alert' : 'status'}
            >
              {notice.text}
            </div>
          )}

          {draft && previewUrls.length > 0 && (
            <section
              className="igs-preview"
              data-testid="grid-preview"
              aria-label="切分预览"
              ref={previewRef}
            >
              {draft.cells.map((cell, index) => (
                <figure key={cell.index} className="igs-preview-cell" data-testid={`grid-preview-${cell.number}`}>
                  <img
                    className="igs-preview-img"
                    src={previewUrls[index]}
                    alt={`第 ${cell.number} 格预览`}
                    /* 图解码完成后高度才定稿，此时再对一次位，避免只滚了半截 */
                    onLoad={revealPreview}
                  />
                  <figcaption>
                    {`第 ${cell.number} 格 · ${cell.width}×${cell.height}`}
                  </figcaption>
                </figure>
              ))}
            </section>
          )}
        </div>

        <footer className="igs-foot">
          <span className="igs-foot-hint">
            切分只新增图片节点：不生成、不扣模型积分；原图、连线、分组与参数都不变
          </span>
          <div className="igs-actions">
            <button type="button" className="igs-btn igs-btn--quiet" onClick={close}>关闭</button>
            <button
              type="button"
              className="igs-cta"
              disabled={!canSave}
              onClick={() => { void save() }}
            >
              保存为图片节点
            </button>
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  )
}
