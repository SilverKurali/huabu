import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'

import { fetchAssetBlobData, validateAssets } from '@/api/client'
import { formatCaptureTime } from '@/canvas/frame-capture/frameCapture'
import { FormDialog } from '@/components/FormDialog'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'

import {
  AUDIO_DECODE_BUSY_MESSAGE,
  AudioExtractError,
  EXTRACT_METADATA_TIMEOUT_MS,
  canExtractFromVideo,
  checkExtractSourceMetadata,
  checkSourceDuration,
  extractVideoAudio,
  isAudioDecodeBusy,
  isAudioDraftTerminal,
  canStartAudioExtraction,
  isAudioExtractContextLive,
  readAudioExtractContext,
  withAudioTimeout,
  type AudioDecoder,
  type AudioDraftState,
  type AudioExtractContext,
  type AudioExtractionDraft,
} from './audioExtract'
import { saveExtractedAudioNode } from './saveExtractedAudio'
import './VideoAudioExtractDialog.css'

type Notice = { tone: 'ok' | 'error'; text: string }
type Phase = 'loading' | 'ready' | 'error'

/** 焦点环：包含原生媒体控件 */
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), '
  + 'textarea:not([disabled]), audio[controls], video[controls], [tabindex]:not([tabindex="-1"])'

const CLOSED_MESSAGE = '画布、账号或这个视频已变化，提取音频窗口已关闭（没有向画布写入任何内容）'
const METADATA_TIMEOUT_MESSAGE = '读取视频信息超时了，请重试'
const METADATA_ERROR_MESSAGE = '当前浏览器无法解码这段视频（可能是编码不支持），换一份 mp4 再试'

/**
 * 停掉一个真实媒体元素：暂停、清掉 src、再 load() 把已加载的缓冲丢掉。
 *
 * 只 revoke objectURL 不会停止已经加载进播放器的媒体：元素仍持有解码管线。
 * ref detach 时也要能调用，因为 React 卸载会**先把 ref 置 null**。
 */
function detachMedia(el: HTMLMediaElement | null | undefined): void {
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

/** 120 秒以内、有限值时用 m:ss.SS；其它给「—」 */
function durationText(seconds: number): string {
  return Number.isFinite(seconds) && seconds > 0 ? formatCaptureTime(seconds) : '—'
}

function channelText(channels: number): string {
  return channels === 1 ? '单声道' : channels === 2 ? '立体声' : `${channels} 声道`
}

export interface VideoAudioExtractDialogProps {
  nodeId: string
  onClose: () => void
  /** 测试/无 Web Audio 环境的注入口；生产走内核默认解码 */
  decode?: AudioDecoder
  /** 元数据超时；测试可缩短，生产默认 15 秒 */
  metadataTimeoutMs?: number
}

/**
 * R16「提取音频」窗口。
 *
 * 源视频按需加载（先归属校验，再带 auth 取 Blob），先读 `<video>` 元数据把时长闸门过掉，
 * 用户**显式**点「提取音频」才解码整条默认音轨 → PCM16 WAV → 原生 `<audio>` 试听 →
 * 用户再点「保存为音频节点」才 uploadAudio + 现 `insertLibraryAssets` 单事务。
 *
 * 边界：
 * - 只承诺当前浏览器能解出的默认音轨：无音轨 / 编码不支持一律如实报错，不产出静音伪成功；
 * - 整轨导出，不按播放时间裁剪；导出的是解码后的 PCM16 副本（实际采样率写头），不是无损原音轨；
 * - 解码不可硬取消：关窗只丢弃结果，占用要等 decode 真正 settle 才释放（跨窗口单占用）；
 * - 每 await 之后重读上下文（绑定/世代/导航/身份/token/源节点），一变就关窗、零写入；
 * - 关窗/卸载时暂停媒体、清 src、释放所有 objectURL；StrictMode 重放不做破坏性清理。
 */
export function VideoAudioExtractDialog({
  nodeId,
  onClose,
  decode,
  metadataTimeoutMs,
}: VideoAudioExtractDialogProps) {
  const [context] = useState<AudioExtractContext | null>(() => readAudioExtractContext(nodeId))
  const contextRef = useRef(context)

  const [closed, setClosed] = useState(false)
  const closedRef = useRef(false)
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const panelRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const videoElementRef = useRef<HTMLVideoElement | null>(null)
  const audioElementRef = useRef<HTMLAudioElement | null>(null)
  const mountSeq = useRef(0)
  const lifeSeq = useRef(0)
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  const sourceUrlRef = useRef<string | null>(null)
  const draftUrlRef = useRef<string | null>(null)
  const sourceBlobRef = useRef<Blob | null>(null)
  const metadataRef = useRef<{ resolve: (seconds: number) => void; reject: (error: unknown) => void } | null>(null)
  const draftRef = useRef<AudioExtractionDraft | null>(null)
  const savingRef = useRef(false)
  const extractSeq = useRef(0)

  const [sourcePhase, setSourcePhase] = useState<Phase>(context ? 'loading' : 'error')
  const [sourceError, setSourceError] = useState(context ? '' : '画布或这个视频的状态已经变了，请重新打开提取窗口')
  const [sourceUrl, setSourceUrl] = useState<string | undefined>(undefined)
  const [reloadKey, setReloadKey] = useState(0)

  const [durationPhase, setDurationPhase] = useState<Phase>('loading')
  const [duration, setDuration] = useState(0)
  const [decodePhase, setDecodePhase] = useState<'idle' | 'decoding'>('idle')

  const [draft, setDraft] = useState<AudioExtractionDraft | null>(null)
  const [draftUrl, setDraftUrl] = useState<string | null>(null)
  const [draftState, setDraftState] = useState<AudioDraftState>('fresh')
  const [notice, setNotice] = useState<Notice | null>(null)
  const [saving, setSaving] = useState(false)
  const [closeConfirmation, setCloseConfirmation] = useState<'saving' | 'fresh' | null>(null)

  const storeCanvasId = useCanvasStore((s) => s.canvasId)
  const liveNodes = useCanvasStore((s) => s.nodes)
  const navCanvasId = useProjectStore((s) => s.canvasId)

  const setVideoElement = useCallback((element: HTMLVideoElement | null) => {
    if (element) {
      videoRef.current = element
      videoElementRef.current = element
      return
    }
    // StrictMode 重放会对同一个元素 detach → attach 一次，这里不能停机
    videoRef.current = null
  }, [])

  const setAudioElement = useCallback((element: HTMLAudioElement | null) => {
    if (element) {
      audioElementRef.current = element
      return
    }
  }, [])

  const finishClose = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    extractSeq.current += 1
    detachMedia(videoRef.current)
    detachMedia(audioElementRef.current)
    setClosed(true)
    onCloseRef.current()
  }, [])

  const close = useCallback(() => {
    if (closedRef.current) return
    const current = draftRef.current
    if (current?.state === 'saving') {
      setCloseConfirmation('saving')
      return
    }
    if (current?.state === 'fresh') {
      setCloseConfirmation('fresh')
      return
    }
    finishClose()
  }, [finishClose])

  /** 上下文失效：不提示确认，直接关掉，并把原因留在画布的提示条上（弹窗已经不在了） */
  const forceClose = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    extractSeq.current += 1
    detachMedia(videoRef.current)
    detachMedia(audioElementRef.current)
    useCanvasStore.getState().setConnectionNotice(CLOSED_MESSAGE)
    setClosed(true)
    onCloseRef.current()
  }, [])

  // 打开时收焦点、记住要还回去的元素；真卸载时作废在飞结果、停媒体、释放 URL
  useEffect(() => {
    mountSeq.current += 1
    const mine = mountSeq.current
    lifeSeq.current += 1
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panelRef.current?.focus()
    return () => {
      // 这里不能把 closedRef 置 true：StrictMode 挂载会 setup → cleanup → setup
      extractSeq.current += 1
      lifeSeq.current += 1
      setTimeout(() => {
        if (mountSeq.current !== mine) return
        detachMedia(videoElementRef.current)
        videoElementRef.current = null
        detachMedia(audioElementRef.current)
        audioElementRef.current = null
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
    if (!isAudioExtractContextLive(current)) forceClose()
  }, [storeCanvasId, navCanvasId, liveNodes, closed, forceClose])

  // 源视频：归属校验 → 带 auth 取 Blob → 体积/类型闸门 → 时长闸门 → objectURL
  useEffect(() => {
    const current = contextRef.current
    if (!current || closed) return
    let alive = true
    let created: string | null = null
    setSourcePhase('loading')
    setSourceError('')
    setDurationPhase('loading')
    setDuration(0)
    const lost = () => !alive || closedRef.current || !isAudioExtractContextLive(current)
    /**
     * 每个 await 之后的统一闸门。
     *
     * - 组件已卸载 / 窗口已关：静默退出（可能是 StrictMode 的旧 effect 或真卸载）；
     * - 组件还活着但上下文已经漂移（token 在 localStorage 被换、画布/身份变了）：
     *   必须关窗并在画布留提示 —— 这里只 `return` 会让界面永远停在 loading。
     * 旧 effect 的 `alive` 在 cleanup 里已置 false，所以不会误关新窗口。
     */
    const bail = (): boolean => {
      if (!alive || closedRef.current) return true
      if (!isAudioExtractContextLive(current)) {
        forceClose()
        return true
      }
      return false
    }
    const fail = (message: string, phase: Phase = 'error') => {
      if (!alive) return
      setSourcePhase(phase)
      setSourceError(message)
    }

    if (bail()) return

    void (async () => {
      let proofs
      try {
        proofs = await validateAssets([current.source.assetId])
      } catch (error) {
        if (bail()) return
        fail(`没能确认原视频归属：${error instanceof Error ? error.message : '请求失败'}`)
        return
      }
      if (bail()) return
      if (!proofs.some((asset) => asset?.id === current.source.assetId && asset.kind === 'video')) {
        fail('原视频已不在你的素材库里或类型已变化，无法提取音频')
        return
      }

      let data
      try {
        data = await fetchAssetBlobData(current.source.assetId)
      } catch (error) {
        // 与成功路径同一闸门：token/世代在等待期间漂移时也必须关窗，
        // 否则「漂移 + fetch 失败」会把界面永远留在 loading。
        if (bail()) return
        fail(`视频加载失败：${error instanceof Error ? error.message : '请求失败'}`)
        return
      }
      if (bail()) return
      const meta = checkExtractSourceMetadata({ mime: data.mime, bytes: data.blob.size })
      if (!meta.ok) {
        fail(meta.reason, 'error')
        return
      }

      // 先建好元数据等待器，再让 <video> 挂载：元素一旦就绪立刻能 resolve
      const durationPromise = new Promise<number>((resolve, reject) => {
        metadataRef.current = { resolve, reject }
      })
      sourceBlobRef.current = data.blob
      created = URL.createObjectURL(data.blob)
      if (sourceUrlRef.current && sourceUrlRef.current !== created) URL.revokeObjectURL(sourceUrlRef.current)
      sourceUrlRef.current = created
      setSourceUrl(created)
      setSourcePhase('ready')

      let seconds: number
      try {
        seconds = await withAudioTimeout(
          durationPromise,
          metadataTimeoutMs ?? EXTRACT_METADATA_TIMEOUT_MS,
          METADATA_TIMEOUT_MESSAGE,
        )
      } catch (error) {
        if (bail()) return
        detachMedia(videoRef.current)
        fail(error instanceof Error && error.message ? error.message : METADATA_TIMEOUT_MESSAGE)
        return
      }
      if (bail()) return
      const gate = checkSourceDuration(seconds)
      if (!gate.ok) {
        detachMedia(videoRef.current)
        fail(gate.reason)
        return
      }
      setDuration(seconds)
      setDurationPhase('ready')
      // 打开时如果别的窗口还在解码（占用未释放），立刻把状态说清楚；
      // 点「提取音频」时会再复核一次，占用真释放了照样能提取。
      if (!lost() && isAudioExtractContextLive(current) && isAudioDecodeBusy()) {
        setNotice({ tone: 'error', text: AUDIO_DECODE_BUSY_MESSAGE })
      }
    })()

    return () => {
      alive = false
      metadataRef.current = null
      if (created) {
        URL.revokeObjectURL(created)
        if (sourceUrlRef.current === created) sourceUrlRef.current = null
      }
    }
  }, [reloadKey, closed, forceClose, metadataTimeoutMs])

  const busy = decodePhase === 'decoding' || saving
  // 终态（saved / upload-unknown / insert-failed / orphaned）不再允许重新提取：
  // 再解一次就是同一整轨的第二份素材，等于绕过防重复。
  const canExtract = sourcePhase === 'ready'
    && durationPhase === 'ready'
    && canStartAudioExtraction({ draftState, busy, closed })
  const canSave = Boolean(draft) && draftState === 'fresh' && !busy && !closed

  async function extract() {
    const current = contextRef.current
    const blob = sourceBlobRef.current
    if (!current || !blob || busy || closedRef.current) return
    // 与按钮同一套判定：终态之后拖到任何路径都不许再解一次
    if (!canStartAudioExtraction({
      draftState: draftRef.current?.state ?? 'fresh',
      busy: false,
      closed: closedRef.current,
    })) {
      setNotice({ tone: 'error', text: '这段音频已经提取/上传过了，不再重复提取；可在素材中心取用' })
      return
    }
    if (!isAudioExtractContextLive(current)) {
      forceClose()
      return
    }
    const seq = ++extractSeq.current
    const lifeAtStart = lifeSeq.current
    const alive = () => !closedRef.current && lifeSeq.current === lifeAtStart && extractSeq.current === seq
    setDecodePhase('decoding')
    setNotice(null)
    try {
      const next = await extractVideoAudio({
        blob,
        decode,
        seq,
        isCancelled: () => !alive(),
      })
      if (!alive()) return
      // 解码期间换账号/换服务/切画布/源视频变了：这份结果不许再发布
      if (!isAudioExtractContextLive(current)) {
        forceClose()
        return
      }
      const url = URL.createObjectURL(next.wav)
      if (draftUrlRef.current) URL.revokeObjectURL(draftUrlRef.current)
      draftUrlRef.current = url
      draftRef.current = next
      setDraft(next)
      setDraftUrl(url)
      setDraftState('fresh')
      setNotice({ tone: 'ok', text: '音频已提取，可以试听后保存' })
    } catch (error) {
      if (!alive()) return
      if (error instanceof AudioExtractError && error.code === 'cancelled') return
      setNotice({
        tone: 'error',
        text: error instanceof AudioExtractError
          ? error.message
          : '提取失败，请重试',
      })
    } finally {
      if (!closedRef.current && lifeSeq.current === lifeAtStart && extractSeq.current === seq) {
        setDecodePhase('idle')
      }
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
      const result = await saveExtractedAudioNode({
        context: current,
        draft: snapshot,
        // 父层卸载时 closedRef 不一定变，必须靠生命周期 token
        isCancelled: () => closedRef.current || lifeSeq.current !== lifeAtStart || draftRef.current !== snapshot,
      })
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
      // portal 里的 React 事件仍沿组件树冒泡，不拦住会把 Esc 递给节点卡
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
  const extractable = canExtractFromVideo({
    kind: context?.source.kind ?? 'video',
    status: context?.source.status ?? 'idle',
    assetId: context?.source.assetId,
    taskId: context?.source.taskId,
  }).ok

  return createPortal(
    <div
      className="vae-backdrop nokey"
      onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="提取音频"
        aria-labelledby="vae-title"
        data-testid="audio-extract-dialog"
        className="vae-panel nokey"
        ref={panelRef}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <header className="vae-head">
          <div className="vae-head-main">
            <h3 className="vae-title" id="vae-title">提取音频</h3>
            <p className="vae-sub">
              {title ? `源视频：${title}` : '源视频'}
              {durationPhase === 'ready' && duration > 0 ? ` · 时长 ${durationText(duration)}` : ''}
            </p>
          </div>
          <button type="button" className="vae-close" aria-label="关闭提取音频窗口" onClick={close}>×</button>
        </header>

        <div className="vae-body">
          {sourcePhase === 'loading' && (
            <div className="vae-state" role="status">正在加载视频…</div>
          )}

          {sourcePhase === 'error' && (
            <div className="vae-state vae-state--error" role="alert">
              <div>{sourceError}</div>
              <button
                type="button"
                className="vae-btn"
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
                data-testid="audio-extract-video"
                className="vae-video"
                src={sourceUrl}
                controls
                playsInline
                preload="metadata"
                onLoadedMetadata={(event) => {
                  const video = event.currentTarget
                  const seconds = Number(video.duration)
                  metadataRef.current?.resolve(seconds)
                }}
                onError={() => {
                  metadataRef.current?.reject(new Error(METADATA_ERROR_MESSAGE))
                }}
              />
              <p className="vae-hint">
                提取整段视频的原声，支持两分钟以内、100MB 以内的视频。保存后会新增音频素材，原视频不变。
              </p>
              <p className="vae-hint">多音轨视频仅提取默认音轨；不分离人声和背景音。</p>
            </>
          )}

          {notice && (
            <div
              className={`vae-notice vae-notice--${notice.tone}`}
              role={notice.tone === 'error' ? 'alert' : 'status'}
            >
              {notice.text}
            </div>
          )}

          {draft && draftUrl && (
            <section className="vae-draft" data-testid="audio-extract-draft">
              <audio
                data-testid="audio-extract-preview"
                className="vae-audio"
                src={draftUrl}
                controls
                preload="metadata"
                ref={setAudioElement}
              />
              <div className="vae-draft-meta">
                <span>{durationText(draft.duration)}</span>
                <span>{channelText(draft.channels)}</span>
                <span>WAV · {(draft.wav.size / 1024).toFixed(0)}KB</span>
              </div>
            </section>
          )}

          {decodePhase === 'decoding' && (
            <p className="vae-hint" role="status">正在解码音轨，请稍候…</p>
          )}
        </div>

        <footer className="vae-foot">
          <div className="vae-actions">
            <button type="button" className="vae-btn" onClick={close}>关闭</button>
            {durationPhase === 'ready' && (
              <button
                type="button"
                className="vae-btn"
                disabled={!canExtract}
                onClick={() => { void extract() }}
              >
                提取音频
              </button>
            )}
            <button
              type="button"
              className="vae-btn vae-btn--primary"
              disabled={!canSave}
              onClick={() => { void save() }}
            >
              保存为音频节点
            </button>
          </div>
        </footer>
      </div>
      {closeConfirmation !== null && (
        <FormDialog
          mode="confirm"
          title="关闭提取音频窗口"
          description={closeConfirmation === 'saving'
            ? '这段音频正在上传：关闭窗口不会取消已经发生的上传，结果可能留在素材中心。确定关闭吗？'
            : '这段音频还没保存，关闭后需要重新提取。确定关闭吗？'}
          confirmLabel="确定关闭"
          onSubmit={finishClose}
          onClose={() => setCloseConfirmation(null)}
        />
      )}
    </div>,
    document.body,
  )
}
