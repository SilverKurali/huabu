import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'

import {
  checkSourceMetadata,
  captureVideoFrame,
  checkPngBlob,
  createFrameDraft,
  formatCaptureTime,
  FrameCaptureError,
  isFrameCaptureContextLive,
  readFrameCaptureContext,
  saveFrameAsImageNode,
  type FrameCaptureContext,
  type FrameDraftState,
  type FrameSnapshotDraft,
} from './frameCapture'
import { fetchAssetBlobData, validateAssets } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'

import './VideoFrameCaptureDialog.css'

type Notice = { tone: 'ok' | 'error'; text: string }
type Phase = 'loading' | 'ready' | 'error'

/** 焦点环：包含原生媒体控件 */
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), '
  + 'textarea:not([disabled]), audio[controls], video[controls], [tabindex]:not([tabindex="-1"])'

const CLOSED_MESSAGE = '画布、账号或这个视频已变化，截帧窗口已关闭（没有向画布写入任何内容）'

/**
 * 停掉一个真实媒体元素：暂停、清掉 src、再 load() 把已加载的缓冲丢掉。
 *
 * 只 revoke objectURL 不会停止已经加载进播放器的媒体：`<video>` 仍持有解码管线。
 * 之所以要能在 ref detach 时调用而不是只在 effect cleanup 里：React 卸载时会**先把
 * ref 置 null**（再跑 passive cleanup），那时 `videoRef.current` 已经是 null，
 * 拿不到元素就停不掉它。
 */
function detachMedia(el: HTMLVideoElement | null | undefined): void {
  if (!el) return
  try {
    el.pause()
  } catch {
    /* 还没就绪：没有可暂停的东西 */
  }
  try {
    el.removeAttribute('src')
    el.load()
  } catch {
    /* jsdom / 老浏览器没有完整媒体 API */
  }
}

/**
 * R12「视频截帧」窗口。
 *
 * 源视频按需加载（先归属校验，再带 auth 取 Blob），在本机浏览器里播放/选时刻，
 * 「截取当前画面」= 暂停 → 冻结当前时间 → 按视频本身尺寸 drawImage → toBlob(PNG)。
 * 保存走 `saveFrameAsImageNode`（uploadImage → fresh 归属 → insertLibraryAssets 单事务），
 * 只新增一个 image 节点：不生成、不扣积分、不加连线、不动原视频节点。
 *
 * 边界：
 * - 只承诺**当前浏览器可解码**的画面：未解码、seek 未完成、解码报错一律如实拒绝；
 * - 冻结快照后到 toBlob 落地之间画面被拖走，这一帧直接丢弃，不覆盖新快照；
 * - 每 await 之后重读上下文（绑定/世代/导航/身份/token/源节点），一变就关窗、零写入；
 * - 关窗/卸载时暂停媒体、清 src、释放所有 objectURL。
 */
export function VideoFrameCaptureDialog({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const [context] = useState<FrameCaptureContext | null>(() => readFrameCaptureContext(nodeId))
  const contextRef = useRef(context)

  const [closed, setClosed] = useState(false)
  const closedRef = useRef(false)
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const panelRef = useRef<HTMLDivElement>(null)
  /** 当前挂载的元素（React 卸载/重放时会置空） */
  const videoRef = useRef<HTMLVideoElement | null>(null)
  /**
   * 最近一个真实元素。**不随 ref 置空而清掉**：React 卸载时先 detach ref、再跑
   * passive cleanup，那时 `videoRef.current` 已经是 null，只有这里还留着元素对象，
   * 才能在卸载后真正 pause / 清 src / load（只 revoke URL 停不掉已加载的媒体）。
   */
  const videoElementRef = useRef<HTMLVideoElement | null>(null)
  /** 挂载轮次：StrictMode 的 setup → cleanup → setup 靠它区分"重放"与"真卸载" */
  const mountSeq = useRef(0)
  /**
   * 生命周期 token：effect setup 与 cleanup 都会 +1。
   *
   * 用来做"实例是否还在"的取消信号 —— 与 `closedRef` 互补：
   * - `closedRef` = 用户/上下文把窗口关了；
   * - `lifeSeq` = 组件卸载（父层卸载也算）。StrictMode 的挂载重放也会 +1，
   *   但那一刻还没有任何在飞的上传/保存，所以不会误取消真实工作。
   */
  const lifeSeq = useRef(0)
  const setVideoElement = useCallback((element: HTMLVideoElement | null) => {
    if (element) {
      videoRef.current = element
      videoElementRef.current = element
      return
    }
    // 这里不能停机：StrictMode 重放会对同一个元素 detach → attach 一次，
    // 此时清 src 会把一个仍在使用的元素打断（而且 React 不会把属性写回去）。
    videoRef.current = null
  }, [])
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  const sourceUrlRef = useRef<string | null>(null)
  const draftUrlRef = useRef<string | null>(null)
  /** 捕捉序号：每开始一次截取 +1，迟到的 toBlob 靠它判断自己是否已被替换 */
  const captureSeq = useRef(0)
  const draftRef = useRef<FrameSnapshotDraft | null>(null)
  const savingRef = useRef(false)

  const [sourcePhase, setSourcePhase] = useState<Phase>(context ? 'loading' : 'error')
  const [sourceError, setSourceError] = useState(context ? '' : '画布或这个视频的状态已经变了，请重新打开')
  const [sourceUrl, setSourceUrl] = useState<string | undefined>(undefined)
  const [reloadKey, setReloadKey] = useState(0)

  const [mediaPhase, setMediaPhase] = useState<Phase>('loading')
  const [duration, setDuration] = useState(0)
  const [time, setTime] = useState(0)
  const [seeking, setSeeking] = useState(false)
  const [capturing, setCapturing] = useState(false)
  const [saving, setSaving] = useState(false)

  const [draft, setDraft] = useState<FrameSnapshotDraft | null>(null)
  const [draftUrl, setDraftUrl] = useState<string | null>(null)
  const [draftState, setDraftState] = useState<FrameDraftState>('fresh')
  const [notice, setNotice] = useState<Notice | null>(null)

  const storeCanvasId = useCanvasStore((s) => s.canvasId)
  const liveNodes = useCanvasStore((s) => s.nodes)
  const navCanvasId = useProjectStore((s) => s.canvasId)

  const close = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    captureSeq.current++
    // 先真正停下媒体（暂停 + 清 src + load），再让 React 卸载元素
    detachMedia(videoRef.current)
    setClosed(true)
    onCloseRef.current()
  }, [])

  /** 上下文失效：不提示确认，直接关掉，并把原因留在画布的提示条上（弹窗已经不在了） */
  const forceClose = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    captureSeq.current++
    detachMedia(videoRef.current)
    useCanvasStore.getState().setConnectionNotice(CLOSED_MESSAGE)
    setClosed(true)
    onCloseRef.current()
  }, [])

  // 打开时收焦点、记住要还回去的元素；**真卸载**时作废在飞结果、停媒体、释放 URL
  useEffect(() => {
    mountSeq.current += 1
    const mine = mountSeq.current
    lifeSeq.current += 1
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panelRef.current?.focus()
    return () => {
      // 这里**不能**把 closedRef 置 true：main.tsx 用 StrictMode，挂载时 effect 会
      // setup → cleanup → setup，一旦在 cleanup 里标记"已关闭"，重放后的实例就永远
      // 处于关闭态（源加载被丢弃、关闭按钮直接 return）。
      captureSeq.current++
      // 卸载即取消：在飞的上传/保存凭这个 token 立刻停手（不是等下一次重渲染）
      lifeSeq.current += 1
      // 同样地：StrictMode 的重放会在**同一个任务里**立刻再 setup 一次（计数 +1）。
      // 只有"之后没有新的 setup"才是真的卸载，那时才停媒体/释放 URL/还焦点。
      // 用最近一次真实元素（videoElementRef）而不是已被 React 置空的 videoRef。
      setTimeout(() => {
        if (mountSeq.current !== mine) return
        detachMedia(videoElementRef.current)
        videoElementRef.current = null
        if (sourceUrlRef.current) {
          URL.revokeObjectURL(sourceUrlRef.current)
          sourceUrlRef.current = null
        }
        if (draftUrlRef.current) {
          URL.revokeObjectURL(draftUrlRef.current)
          draftUrlRef.current = null
        }
        const restore = restoreFocusRef.current
        restoreFocusRef.current = null
        if (restore && document.contains(restore)) restore.focus()
      }, 0)
    }
  }, [])

  // 切画布 / 源节点变了（产物替换、变忙、被删）/ 换身份：一律关窗，零写入
  useEffect(() => {
    if (closed) return
    const current = contextRef.current
    if (!current) return
    if (!isFrameCaptureContextLive(current)) forceClose()
  }, [storeCanvasId, navCanvasId, liveNodes, closed, forceClose])

  // 源视频：归属校验 → 带 auth 取 Blob → 体积/类型闸门 → objectURL
  useEffect(() => {
    const current = contextRef.current
    if (!current || closed) return
    let alive = true
    let created: string | null = null
    setSourcePhase('loading')
    setSourceError('')
    setMediaPhase('loading')
    setDuration(0)
    setTime(0)
    setSeeking(false)
    const lost = () => !alive || closedRef.current || !isFrameCaptureContextLive(current)
    const fail = (message: string) => {
      if (!alive) return
      setSourcePhase('error')
      setSourceError(message)
    }

    // 第一个请求之前也要复核：加载失败后若身份/服务地址被外部换掉（没有 store 事件
    // 触发重渲染），用户再点「重试加载」时绝不能拿新身份去请求旧 source。
    if (lost()) {
      forceClose()
      return
    }

    void (async () => {
      let proofs
      try {
        proofs = await validateAssets([current.source.assetId])
      } catch (error) {
        if (lost()) return
        fail(`没能确认原视频归属：${error instanceof Error ? error.message : '请求失败'}`)
        return
      }
      if (lost()) return
      if (!proofs.some((asset) => asset?.id === current.source.assetId && asset.kind === 'video')) {
        fail('原视频已不在你的素材库里或类型已变化，无法截帧')
        return
      }

      let data
      try {
        data = await fetchAssetBlobData(current.source.assetId)
      } catch (error) {
        if (lost()) return
        fail(`视频加载失败：${error instanceof Error ? error.message : '请求失败'}`)
        return
      }
      if (lost()) return
      const meta = checkSourceMetadata({ mime: data.mime, bytes: data.blob.size })
      if (!meta.ok) {
        fail(meta.reason)
        return
      }

      created = URL.createObjectURL(data.blob)
      if (sourceUrlRef.current && sourceUrlRef.current !== created) URL.revokeObjectURL(sourceUrlRef.current)
      sourceUrlRef.current = created
      setSourceUrl(created)
      setSourcePhase('ready')
    })()

    return () => {
      alive = false
      if (created) {
        URL.revokeObjectURL(created)
        if (sourceUrlRef.current === created) sourceUrlRef.current = null
      }
    }
  }, [reloadKey, closed])

  const busy = capturing || saving
  const mediaReady = mediaPhase === 'ready'
  const canCapture = mediaReady && !seeking && !busy && !closed
  const canSave = Boolean(draft) && draftState === 'fresh' && !busy && !closed

  function seekTo(seconds: number) {
    const video = videoRef.current
    if (!video || busy) return
    if (!Number.isFinite(seconds)) return
    const top = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : seconds
    const target = Math.max(0, Math.min(seconds, top))
    try {
      video.currentTime = target
    } catch {
      /* 媒体还没就绪：先记下目标，等 loadeddata 后由浏览器对齐 */
    }
    setTime(target)
    // 目标时刻的画面还没解码出来：在 seeked 之前一律当"跳转中"
    setSeeking(true)
  }

  async function capture() {
    const video = videoRef.current
    const current = contextRef.current
    if (!video || !current || closedRef.current || busy) return
    if (!mediaReady) {
      setNotice({ tone: 'error', text: '视频还没解码出画面，等它加载完再截取' })
      return
    }
    if (seeking || video.seeking) {
      setNotice({ tone: 'error', text: '视频还在跳到所选时刻，等这一帧显示出来再截取' })
      return
    }
    if (!isFrameCaptureContextLive(current)) {
      forceClose()
      return
    }

    const seq = ++captureSeq.current
    const lifeAtStart = lifeSeq.current
    const alive = () => !closedRef.current && lifeSeq.current === lifeAtStart
    setCapturing(true)
    setNotice(null)
    try {
      // 先暂停再读时间：冻结下来的时间与画下来的这一帧必须一一对应
      video.pause()
      const frozenTime = Number(video.currentTime)
      const frame = await captureVideoFrame({ video, frozenTime })
      if (seq !== captureSeq.current || !alive()) return
      // toBlob 期间换账号/换服务/切画布/源视频变了：这一帧不许再发布
      if (!isFrameCaptureContextLive(current)) {
        forceClose()
        return
      }

      const png = await checkPngBlob(frame.blob)
      if (seq !== captureSeq.current || !alive()) return
      if (!isFrameCaptureContextLive(current)) {
        forceClose()
        return
      }
      if (video.seeking || Math.abs(Number(video.currentTime) - frozenTime) > 1e-3) {
        setNotice({ tone: 'error', text: '截取期间画面被切走了，这一帧已丢弃，请重新截取' })
        return
      }
      if (!png.ok) {
        setNotice({ tone: 'error', text: png.reason })
        return
      }

      const next = createFrameDraft(
        { png: frame.blob, time: frozenTime, width: frame.width, height: frame.height },
        seq,
      )
      const url = URL.createObjectURL(frame.blob)
      if (draftUrlRef.current) URL.revokeObjectURL(draftUrlRef.current)
      draftUrlRef.current = url
      draftRef.current = next
      setDraft(next)
      setDraftUrl(url)
      setDraftState('fresh')
      setNotice({
        tone: 'ok',
        text: `已截取 ${formatCaptureTime(frozenTime)} 的画面（PNG），可以保存为图片节点`,
      })
    } catch (error) {
      if (closedRef.current || lifeSeq.current !== lifeAtStart) return
      setNotice({
        tone: 'error',
        text: error instanceof FrameCaptureError
          ? error.message
          : '截取失败，请重试',
      })
    } finally {
      if (!closedRef.current) setCapturing(false)
    }
  }

  async function save() {
    const current = contextRef.current
    const snapshot = draftRef.current
    if (!current || !snapshot || savingRef.current || closedRef.current) return
    if (draftState !== 'fresh') return

    const lifeAtStart = lifeSeq.current
    savingRef.current = true
    setSaving(true)
    setNotice(null)
    try {
      const result = await saveFrameAsImageNode({
        context: current,
        draft: snapshot,
        // 父层卸载时 closedRef 不会变（cleanup 不再标记它），必须靠生命周期 token：
        // 否则上传返回后还会继续 validate + insert，把图插进用户已经离开的画布。
        isCancelled: () => closedRef.current || lifeSeq.current !== lifeAtStart || draftRef.current !== snapshot,
      })
      // 快照状态由服务层改写（claim/release）：这里同步到 UI，按钮据此禁用
      setDraftState(snapshot.state)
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
  const elapsed = Number.isFinite(duration) ? duration : 0

  return createPortal(
    <div
      className="vfc-backdrop nokey"
      onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="视频截帧"
        aria-labelledby="vfc-title"
        data-testid="frame-capture-dialog"
        className="vfc-panel nokey"
        ref={panelRef}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <header className="vfc-head">
          <div className="vfc-head-main">
            <h3 className="vfc-title" id="vfc-title">视频截帧</h3>
            <p className="vfc-sub">
              {title ? `源视频：${title}` : '源视频'}
              {mediaReady ? ` · 原尺寸 ${videoRef.current?.videoWidth ?? 0}×${videoRef.current?.videoHeight ?? 0}` : ''}
              {mediaReady && elapsed > 0 ? ` · 时长 ${formatCaptureTime(elapsed)}` : ''}
            </p>
          </div>
          <button type="button" className="vfc-close" aria-label="关闭截帧窗口" onClick={close}>×</button>
        </header>

        <div className="vfc-body">
          {sourcePhase === 'loading' && (
            <div className="vfc-state" role="status">正在加载视频…</div>
          )}

          {sourcePhase === 'error' && (
            <div className="vfc-state vfc-state--error" role="alert">
              <div>{sourceError}</div>
              <button
                type="button"
                className="vfc-btn"
                onClick={() => setReloadKey((key) => key + 1)}
              >
                重试加载
              </button>
            </div>
          )}

          {sourcePhase === 'ready' && sourceUrl && (
            <>
              <video
                ref={setVideoElement}
                data-testid="frame-video"
                className="vfc-video"
                src={sourceUrl}
                controls
                playsInline
                preload="metadata"
                onLoadedMetadata={(event) => {
                  const video = event.currentTarget
                  if (Number.isFinite(video.duration)) setDuration(video.duration)
                  setTime(Number(video.currentTime) || 0)
                }}
                onLoadedData={() => {
                  const video = videoRef.current
                  if (!video || video.readyState < 2) return
                  setMediaPhase('ready')
                  if (Number.isFinite(video.videoWidth) && video.videoWidth > 0) {
                    setDuration(Number.isFinite(video.duration) ? video.duration : 0)
                  }
                }}
                onSeeking={() => setSeeking(true)}
                onSeeked={() => {
                  const video = videoRef.current
                  setSeeking(false)
                  if (video) setTime(Number(video.currentTime) || 0)
                }}
                onTimeUpdate={() => {
                  const video = videoRef.current
                  if (video && !busy) setTime(Number(video.currentTime) || 0)
                }}
                onError={() => {
                  setMediaPhase('error')
                  setNotice({
                    tone: 'error',
                    text: '当前浏览器无法解码这段视频（可能是编码不支持），换一个浏览器或重新导出一份 mp4 再截帧',
                  })
                }}
              />

              {mediaPhase === 'error' ? null : (
                <div className="vfc-controls">
                  <button
                    type="button"
                    className="vfc-btn"
                    disabled={busy}
                    onClick={() => seekTo(0)}
                  >
                    回到开头
                  </button>
                  <label className="vfc-range-label">
                    <span>当前时间 {formatCaptureTime(time)}</span>
                    <input
                      type="range"
                      aria-label="选择时刻（秒）"
                      className="vfc-range"
                      min={0}
                      max={elapsed > 0 ? elapsed : 0}
                      step={0.01}
                      value={Math.min(time, elapsed > 0 ? elapsed : time)}
                      disabled={busy || !mediaReady}
                      onChange={(event) => seekTo(Number(event.target.value))}
                    />
                  </label>
                  <button
                    type="button"
                    className="vfc-btn vfc-btn--primary"
                    disabled={!canCapture}
                    onClick={() => { void capture() }}
                  >
                    截取当前画面
                  </button>
                </div>
              )}

              {!mediaReady && mediaPhase !== 'error' && (
                <p className="vfc-hint" role="status">正在加载视频…（加载完才能截取当前画面）</p>
              )}
            </>
          )}

          {notice && (
            <div
              className={`vfc-notice vfc-notice--${notice.tone}`}
              role={notice.tone === 'error' ? 'alert' : 'status'}
            >
              {notice.text}
            </div>
          )}

          {draft && draftUrl && (
            <section className="vfc-draft" data-testid="frame-draft">
              <img
                className="vfc-draft-preview"
                data-testid="frame-draft-preview"
                src={draftUrl}
                alt={`${formatCaptureTime(draft.time)} 的截帧预览`}
              />
              <div className="vfc-draft-meta">
                <span>{formatCaptureTime(draft.time)}</span>
                <span>{draft.width}×{draft.height}</span>
                <span>PNG · {(draft.png.size / 1024).toFixed(0)}KB</span>
              </div>
              <p className="vfc-hint">
                截取的画面可作为后续镜头的参考图；不生成、不扣模型积分。保存后是新图片节点，原视频不变。
              </p>
            </section>
          )}
        </div>

        <footer className="vfc-foot">
          <span className="vfc-foot-hint">
            截取的画面可作为后续镜头的参考图：不生成、不扣模型积分；只承诺当前浏览器能解码的画面，不提供逐帧或末帧精度
          </span>
          <div className="vfc-actions">
            <button type="button" className="vfc-btn" onClick={close}>关闭</button>
            <button
              type="button"
              className="vfc-btn vfc-btn--primary"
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
