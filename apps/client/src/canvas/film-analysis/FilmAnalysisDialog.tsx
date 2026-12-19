import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'

import {
  analyzeFilmPrompt,
  fetchAssetBlobData,
  listModels,
  RequestTimeoutError,
  validateAssets,
  type ModelDto,
} from '@/api/client'
import { Select } from '@/components/Select'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'

import {
  MAX_ANALYZED_SHOTS,
  MAX_FILM_VIDEO_BYTES,
  createFrameGrabber,
  detectFilmShots,
  isFilmAnalysisContextLive,
  readFilmAnalysisContext,
  type FilmAnalysisContext,
  type FilmShot,
  type FrameGrabber,
} from './filmAnalysis'
import {
  analyzeFilmShots,
  resolveShotConcurrency,
  type AnalyzeFilmShotsResult,
  type FilmAnalysisProgress,
} from './aiShotAnalysis'
import {
  estimateFilmAnalysisLoad,
  estimateFilmStoryboardCost,
  formatFilmAnalysisLoad,
  needsAnalyzeConfirm,
} from './filmAnalysisCost'
import { MAX_FILM_FOCUS_CHARS } from './filmPrompts'
import {
  pickFilmStoryboardShots,
  planFilmStoryboard,
  saveFilmStoryboard,
  type FilmStoryboardPlan,
} from './saveFilmShots'
import { MAX_SHOTS, type StoryboardMode } from '@/canvas/storyboard/planner'

import './FilmAnalysisDialog.css'

type Notice = { tone: 'ok' | 'error'; text: string }
type Phase = 'loading' | 'ready' | 'error'

/** 焦点环：包含原生媒体控件（与截帧窗口同一口径） */
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), '
  + 'textarea:not([disabled]), audio[controls], video[controls], [tabindex]:not([tabindex="-1"])'

const CLOSED_MESSAGE = '画布、账号或这个视频已变化，拉片窗口已关闭（没有向画布写入任何内容）'
const RETRY_TEXT = '重新加载视频'

const MODE_OPTIONS: { id: StoryboardMode; label: string }[] = [
  { id: 'image', label: '图片分镜（每个镜头 1 个图片节点）' },
  { id: 'image-video', label: '图片 + 视频（每个镜头 2 个节点 1 条连线）' },
]

/**
 * 并发档位：3 是标定值（服务端按用户 240 次/小时、IP 600 次/小时限流，
 * 上游按 RPM 卡），往上开到 4 已经是收益拐点；网络差或想省上游额度时调 1 就是纯串行。
 */
const CONCURRENCY_OPTIONS: { value: string; label: string }[] = [
  { value: '1', label: '1（最慢，最省额度）' },
  { value: '2', label: '2' },
  { value: '3', label: '3（推荐）' },
  { value: '4', label: '4（最快，最吃额度）' },
]

/** 默认并发档位：与 `DEFAULT_SHOT_CONCURRENCY` 同值，界面只认这里的字符串 */
const DEFAULT_CONCURRENCY_VALUE = '3'

/**
 * 超过体积上限时的引导：**只教用户自己切，不替他切**。
 *
 * 拉片全程只读源视频，绝不改写用户素材；真要分段得由他在本地剪，
 * 所以这里给一条可以直接复制去用的命令，而不是偷偷调起 ffmpeg。
 */
const TOO_LARGE_HINT = '请先把它剪成几段再分别拉片。可以在你自己的电脑上执行：'
  + ' ffmpeg -i 原视频.mp4 -c copy -f segment -segment_time 600 -reset_timestamps 1 part-%03d.mp4'
  + '（本工具不会动你的原始文件）'

/**
 * 停掉一个真实媒体元素：暂停、清掉 src、再 load() 把已加载的缓冲丢掉。
 *
 * 只 revoke objectURL 停不掉已经进入播放器的媒体，元素仍持有解码管线。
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

function errorText(error: unknown, fallback: string): string {
  const text = error instanceof Error && error.message.trim() ? error.message.trim() : fallback
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

function clock(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  const total = Math.floor(safe * 10) / 10
  const minutes = Math.floor(total / 60)
  const rest = (total - minutes * 60).toFixed(1)
  return `${minutes}:${rest.padStart(4, '0')}`
}

function optionLabel(options: ModelDto[], model: ModelDto): string {
  const providers = new Set(options.map((item) => item.provider_name || item.provider))
  if (providers.size <= 1) return model.display_name
  return `${model.display_name} · ${model.provider_name || model.provider}`
}

export interface FilmAnalysisDialogProps {
  nodeId: string
  onClose: () => void
}

/**
 * 「视频拉片」窗口。
 *
 * 三步走，每步都能停：
 * 1. 本地切镜（`detectFilmShots`：纯本地抽帧比对，不发任何请求、不扣积分）；
 * 2. 逐镜头 AI 标注 + 整段归纳（每个镜头 1 次 `/api/prompt/analyze-shot`，整段归纳再加 1 次，
 *    分析前把"要发多少次"如实写在界面上，并允许只勾选一部分镜头）；
 * 3. 一键把结果排成分镜节点（复用 `saveFilmStoryboard`，分批插入、失败停在该批）。
 *
 * 边界：
 * - 只承诺**当前浏览器能解码**的画面：未就绪、解码失败一律如实拒绝；
 * - 取消只掐"还没做的部分"，已经算出来/已经分析完的镜头**保留**（不丢用户的时间与积分）；
 * - 镜头数硬性封顶 200，超了不偷偷截断，直接告诉用户先分段；
 * - 每个 await 之后重读上下文（绑定/世代/导航/身份/token/源节点），一变就关窗、零写入。
 */
export function FilmAnalysisDialog({ nodeId, onClose }: FilmAnalysisDialogProps) {
  const [context] = useState<FilmAnalysisContext | null>(() => readFilmAnalysisContext(nodeId))
  const contextRef = useRef(context)
  contextRef.current = context

  const [closed, setClosed] = useState(false)
  const closedRef = useRef(false)
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const panelRef = useRef<HTMLDivElement>(null)
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  /** 当前挂载的元素（React 卸载/重放时会置空） */
  const videoRef = useRef<HTMLVideoElement | null>(null)
  /** 最近一个真实元素：卸载后仍要靠它 pause/清 src */
  const videoElementRef = useRef<HTMLVideoElement | null>(null)
  /** 挂载轮次 / 生命周期 token：StrictMode 的 setup → cleanup → setup 靠它区分重放与真卸载 */
  const mountSeq = useRef(0)
  const lifeSeq = useRef(0)
  const setVideoElement = useCallback((element: HTMLVideoElement | null) => {
    if (element) {
      videoRef.current = element
      videoElementRef.current = element
      return
    }
    // 这里不停机：StrictMode 会 detach → attach 同一个元素，清 src 会把它打断
    videoRef.current = null
  }, [])

  const sourceUrlRef = useRef<string | null>(null)
  const grabberRef = useRef<FrameGrabber | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const detectCancelRef = useRef(false)
  const savingRef = useRef(false)

  const [sourcePhase, setSourcePhase] = useState<Phase>(context ? 'loading' : 'error')
  const [sourceError, setSourceError] = useState(context ? '' : '画布或这个视频的状态已经变了，请重新打开')
  const [sourceUrl, setSourceUrl] = useState<string | undefined>(undefined)
  const [reloadKey, setReloadKey] = useState(0)
  const [mediaPhase, setMediaPhase] = useState<Phase>('loading')
  const [duration, setDuration] = useState(0)

  const [focus, setFocus] = useState('')
  const [detecting, setDetecting] = useState(false)
  const [detectDone, setDetectDone] = useState(0)
  const [detectTotal, setDetectTotal] = useState(0)
  const [shots, setShots] = useState<FilmShot[]>([])
  const [selected, setSelected] = useState<Set<number>>(() => new Set())
  const [analyzing, setAnalyzing] = useState(false)
  const [progress, setProgress] = useState<FilmAnalysisProgress | null>(null)
  const [result, setResult] = useState<AnalyzeFilmShotsResult | null>(null)
  /** 并发档位：字符串直通 Select，真值交给 `resolveShotConcurrency` 收敛 */
  const [concurrency, setConcurrency] = useState(DEFAULT_CONCURRENCY_VALUE)
  /** 勾选的镜头太多时先弹一层确认，避免一键把几百张图打出去 */
  const [confirming, setConfirming] = useState(false)

  const [notice, setNotice] = useState<Notice | null>(null)

  const [mode, setMode] = useState<StoryboardMode>('image')
  const [imageModelId, setImageModelId] = useState('')
  const [videoModelId, setVideoModelId] = useState('')
  const [contextText, setContextText] = useState('')
  const [catalog, setCatalog] = useState<ModelDto[] | null>(null)
  const [catalogError, setCatalogError] = useState('')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  const storeCanvasId = useCanvasStore((s) => s.canvasId)
  const liveNodes = useCanvasStore((s) => s.nodes)
  const navCanvasId = useProjectStore((s) => s.canvasId)
  // 预估要贴真实钱包：免费余额与窗口状态直接喂给 budget 的既有口径，服务端才不会算出第二个数
  const freeCreditsBalance = useCanvasStore((s) => s.freeCredits)
  const freeWallet = useCanvasStore((s) => s.freeWallet)

  const close = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    detectCancelRef.current = true
    abortRef.current?.abort()
    detachMedia(videoRef.current)
    setClosed(true)
    onCloseRef.current()
  }, [])

  /** 上下文失效：不弹确认，直接关窗，原因留在画布提示条上 */
  const forceClose = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    detectCancelRef.current = true
    abortRef.current?.abort()
    detachMedia(videoRef.current)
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
      lifeSeq.current += 1
      abortRef.current?.abort()
      setTimeout(() => {
        if (mountSeq.current !== mine) return
        detachMedia(videoElementRef.current)
        videoElementRef.current = null
        if (sourceUrlRef.current) {
          URL.revokeObjectURL(sourceUrlRef.current)
          sourceUrlRef.current = null
        }
        const restore = restoreFocusRef.current
        restoreFocusRef.current = null
        if (restore && document.contains(restore)) restore.focus()
      }, 0)
    }
  }, [])

  // 切画布 / 源节点变了 / 换身份：一律关窗，零写入
  useEffect(() => {
    if (closed) return
    const current = contextRef.current
    if (!current) return
    if (!isFilmAnalysisContextLive(current)) forceClose()
  }, [storeCanvasId, navCanvasId, liveNodes, closed, forceClose])

  // 源视频：归属校验 → 带 auth 取 Blob → 体积闸门 → objectURL
  useEffect(() => {
    const current = contextRef.current
    if (!current || closed) return
    let alive = true
    let created: string | null = null
    setSourcePhase('loading')
    setSourceError('')
    setMediaPhase('loading')
    setDuration(0)
    setShots([])
    setSelected(new Set())
    setResult(null)
    setSaved(false)
    grabberRef.current = null
    const lost = () => !alive || closedRef.current || !isFilmAnalysisContextLive(current)
    const fail = (message: string) => {
      if (!alive) return
      setSourcePhase('error')
      setSourceError(message)
    }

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
        fail(`没能确认原视频归属：${errorText(error, '请求失败')}`)
        return
      }
      if (lost()) return
      if (!proofs.some((asset) => asset?.id === current.source.assetId && asset.kind === 'video')) {
        fail('原视频已不在你的素材库里或类型已变化，无法拉片')
        return
      }

      let data
      try {
        data = await fetchAssetBlobData(current.source.assetId)
      } catch (error) {
        if (lost()) return
        // 超时**不是失败**：请求可能已经到了服务端、字节也传了一半，只是没在 15 秒内
        // 传完。所以不套"视频加载失败："前缀（那会把"不知道"说成"失败"），直接用它
        // 自带的那句"结果未知，请刷新确认，不要重复点击" —— 文案与素材删除/恢复同源。
        if (error instanceof RequestTimeoutError) {
          fail(error.message)
          return
        }
        fail(`视频加载失败：${errorText(error, '请求失败')}`)
        return
      }
      if (lost()) return
      if (data.blob.size <= 0) {
        fail('这个视频是空文件，无法拉片')
        return
      }
      if (data.blob.size > MAX_FILM_VIDEO_BYTES) {
        // 只拒绝不代劳：拉片全程只读源文件，切分必须由用户在自己的机器上做
        fail(
          `这个是 ${(data.blob.size / (1024 * 1024)).toFixed(0)} MB，超过`
            + ` ${Math.round(MAX_FILM_VIDEO_BYTES / (1024 * 1024))} MB 的上限。${TOO_LARGE_HINT}`,
        )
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
  }, [reloadKey, closed, forceClose])

  // 模型目录：只用来给"建分镜节点"提供下拉，读不到不影响拉片本身
  const loadCatalog = useCallback(() => {
    setCatalogError('')
    listModels()
      .then((list) => setCatalog(list))
      .catch(() => setCatalogError('无法读取模型目录，暂时不能建分镜节点'))
  }, [])

  useEffect(() => {
    if (closed) return
    loadCatalog()
  }, [closed, loadCatalog])

  const busy = detecting || analyzing || saving
  const mediaReady = mediaPhase === 'ready' && duration > 0 && Boolean(sourceUrl)
  const pickedShots = shots.filter((shot) => selected.has(shot.index))
  const analysisCalls = pickedShots.length + (pickedShots.length > 0 ? 1 : 0)

  const picked = result ? pickFilmStoryboardShots(result.outcomes, shots) : []
  const plan: FilmStoryboardPlan = planFilmStoryboard({
    picked,
    mode,
    imageModelId,
    videoModelId,
    context: contextText,
    overview: result?.overview ?? null,
  })
  const imageOptions = (catalog ?? []).filter((item) => item.kind === 'image')
  const videoOptions = (catalog ?? []).filter((item) => item.kind === 'video')

  /**
   * 分析负载：请求次数 + 图张数。**按勾选算**，取消勾选立刻变小。
   *
   * 分析请求本身服务端不扣积分（见 `filmAnalysisCost.ts` 的说明），所以这里只报
   * 次数与张数，不编金额。
   */
  const analysisLoad = estimateFilmAnalysisLoad(pickedShots)
  const needsConfirm = needsAnalyzeConfirm(analysisLoad.shots)

  /**
   * 建分镜的预估金额。**这才是真花钱的地方**，所以放在"开始分析"之前就告诉用户：
   * 分析完这一步就会新建这些节点，单价走 `estimateStoryboardBudget` 的既有口径。
   *
   * 有结果时按**成功的那几镜**算（失败镜建不出节点），没结果时按勾选的镜头数算，
   * 让用户在花钱（时间与额度）之前就看到下一步的价钱。
   */
  const costTargets = result
    ? picked.map((item) => ({ index: item.index }))
    : pickedShots.map((shot) => ({ index: shot.index }))
  const storyboardCost = estimateFilmStoryboardCost({
    picked: costTargets,
    mode,
    imageModelId,
    videoModelId,
    models: catalog ?? [],
    freeBalance: freeCreditsBalance,
    freeWindowOpen: freeWallet?.window_open ?? true,
  })
  /** 没选模型时预估算的是兜底价，文案里必须说清楚 */
  const usingFallbackModel = imageModelId === '' || (mode === 'image-video' && videoModelId === '')

  /**
   * 直接按目标值写入，而不是"翻转一次"。
   * 卡片是 <label> 包 <input>，点在 input 本体上时浏览器会把这次点击再派发一遍，
   * onChange 于是跑两次；翻转两次＝回到原样，用户看到的是"点了没反应"。
   * 用 e.target.checked 写入，重复派发只会写同一个值。
   */
  function setShot(index: number, on: boolean) {
    setSelected((previous) => {
      if (previous.has(index) === on) return previous
      const next = new Set(previous)
      if (on) next.add(index)
      else next.delete(index)
      return next
    })
  }

  async function startDetect() {
    const video = videoRef.current
    const current = contextRef.current
    if (!video || !current || closedRef.current || busy) return
    if (!mediaReady) {
      setNotice({ tone: 'error', text: '视频还没加载出画面，等它加载完再检测镜头' })
      return
    }
    if (!isFilmAnalysisContextLive(current)) {
      forceClose()
      return
    }
    const lifeAtStart = lifeSeq.current
    const alive = () => !closedRef.current && lifeSeq.current === lifeAtStart
    detectCancelRef.current = false
    setDetecting(true)
    setNotice(null)
    setDetectDone(0)
    setDetectTotal(0)
    setShots([])
    setSelected(new Set())
    setResult(null)
    setSaved(false)
    try {
      const grabber = createFrameGrabber(video)
      grabberRef.current = grabber
      const out = await detectFilmShots(grabber, duration, {}, {
        onProgress: (done, total) => {
          if (!alive()) return
          setDetectDone(done)
          setDetectTotal(total)
        },
        // 用户点了取消或窗口已经不在了：只停"还没抓的帧"
        isCancelled: () => detectCancelRef.current || !alive(),
      })
      if (!alive()) return
      if (!isFilmAnalysisContextLive(current)) {
        forceClose()
        return
      }
      const cancelled = detectCancelRef.current
      if (out.shots.length > MAX_ANALYZED_SHOTS) {
        setNotice({
          tone: 'error',
          text: `检测到 ${out.shots.length} 个镜头，超过一次可分析的 ${MAX_ANALYZED_SHOTS} 个上限。`
            + '请先用「视频剪辑」把它拆成几段，再分别拉片（这里不会替你偷偷只分析前 200 个）。',
        })
        return
      }
      setShots(out.shots)
      setSelected(new Set(out.shots.map((shot) => shot.index)))
      setNotice(
        cancelled
          ? { tone: 'ok', text: `已取消检测，保留已经检测出的 ${out.shots.length} 个镜头` }
          : { tone: 'ok', text: `检测到 ${out.shots.length} 个镜头` },
      )
    } catch (error) {
      if (!alive()) return
      setNotice({ tone: 'error', text: errorText(error, '镜头检测失败') })
    } finally {
      if (alive()) setDetecting(false)
    }
  }

  /**
   * 点「开始 AI 分析」的第一道门：勾得太多就先要一次确认。
   *
   * 200 个镜头 = 200 次请求、最多 600 张图，用户点一下就会全打出去，
   * 所以超过 `CONFIRM_ANALYZE_SHOTS` 时**这一次点击不产生任何请求**，
   * 只把确认面板亮出来；真正的启动在 `runAnalyze`。
   */
  function startAnalyze() {
    if (closedRef.current || busy) return
    if (!pickedShots.length) {
      setNotice({ tone: 'error', text: '先勾选至少一个要分析的镜头' })
      return
    }
    if (needsAnalyzeConfirm(analysisLoad.shots)) {
      setConfirming(true)
      return
    }
    void runAnalyze()
  }

  async function runAnalyze() {
    const current = contextRef.current
    const grabber = grabberRef.current
    if (!current || !grabber || closedRef.current || busy) return
    setConfirming(false)
    if (!pickedShots.length) {
      setNotice({ tone: 'error', text: '先勾选至少一个要分析的镜头' })
      return
    }
    if (pickedShots.length > MAX_ANALYZED_SHOTS) {
      setNotice({ tone: 'error', text: `一次最多分析 ${MAX_ANALYZED_SHOTS} 个镜头，请减少勾选` })
      return
    }
    if (!isFilmAnalysisContextLive(current)) {
      forceClose()
      return
    }
    const controller = new AbortController()
    abortRef.current = controller
    const lifeAtStart = lifeSeq.current
    const alive = () => !closedRef.current && lifeSeq.current === lifeAtStart
    setAnalyzing(true)
    setProgress(null)
    setNotice(null)
    setResult(null)
    setSaved(false)
    try {
      const out = await analyzeFilmShots({
        grabber,
        shots: pickedShots,
        focus,
        signal: controller.signal,
        // 并发档位由用户在界面上选，收敛逻辑仍在 aiShotAnalysis 里（1~上限）
        concurrency: resolveShotConcurrency(Number(concurrency)),
        request: analyzeFilmPrompt,
        onProgress: (event) => {
          if (alive()) setProgress(event)
        },
      })
      if (!alive()) return
      setResult(out)
      const okCount = out.outcomes.filter((item) => item.ok).length
      if (out.cancelled) {
        setNotice({
          tone: 'ok',
          text: `已取消，保留已完成的 ${okCount} 个镜头结果`
            + `（另 ${out.outcomes.length - okCount} 个失败，没做的镜头没有发请求）`,
        })
      } else {
        // 失败的镜头要能一眼看到数量，具体是哪几镜为什么写在下面的结果列表里
        const failedCount = out.outcomes.length - okCount
        setNotice({
          tone: failedCount > 0 ? 'error' : 'ok',
          text:
            `AI 分析完成：成功 ${okCount} 个 / 共 ${out.outcomes.length} 个镜头`
            + (failedCount > 0 ? `，${failedCount} 个失败（标红的镜头下面写了原因）` : ''),
        })
      }
    } catch (error) {
      if (!alive()) return
      setNotice({ tone: 'error', text: errorText(error, 'AI 分析失败') })
    } finally {
      abortRef.current = null
      if (alive()) setAnalyzing(false)
    }
  }

  async function submitStoryboard() {
    const current = contextRef.current
    if (!current || closedRef.current || busy || savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setNotice(null)
    try {
      const out = await saveFilmStoryboard({
        picked,
        mode,
        imageModelId,
        videoModelId,
        context: contextText,
        overview: result?.overview ?? null,
        origin: current.origin,
        binding: current.binding,
        // 现读现比：每次 await 之后都要问一次，换画布/换账号绝不落节点
        isLive: () => !closedRef.current && isFilmAnalysisContextLive(current),
        listModels,
        insertStoryboard: (form, origin, models, binding) =>
          useCanvasStore.getState().insertStoryboard(form, origin, models, binding),
      })
      if (out.ok) {
        setSaved(true)
        setNotice({ tone: 'ok', text: `已插入 ${out.added} 个镜头节点（分 ${out.batches} 批）` })
      } else {
        setNotice({ tone: 'error', text: out.message ?? '插入失败，画布未改动' })
      }
    } finally {
      savingRef.current = false
      if (!closedRef.current) setSaving(false)
    }
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation()
      event.preventDefault()
      close()
      return
    }
    if (event.key !== 'Tab') return
    const panel = panelRef.current
    if (!panel) return
    const nodes = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE))
    if (!nodes.length) return
    const first = nodes[0]
    const last = nodes[nodes.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  if (closed) return null

  const source = contextRef.current?.source ?? null

  return createPortal(
    <div className="fa-backdrop nokey" onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="视频拉片"
        aria-labelledby="fa-title"
        data-testid="film-analysis-dialog"
        className="fa-panel nokey"
        ref={panelRef}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <div className="fa-head">
          <div className="fa-head-main">
            <h2 className="fa-title" id="fa-title">视频拉片</h2>
            <p className="fa-sub">
              {source ? source.title : '视频'}
              {duration > 0 ? ` · ${clock(duration)}` : ''}
              {' · 切成镜头、逐镜标注，全程不花积分'}
            </p>
          </div>
          <button type="button" className="fa-close" aria-label="关闭" onClick={close} data-testid="film-close">
            ×
          </button>
        </div>

        <div className="fa-body">
          {sourcePhase === 'error' && (
            <div className="fa-state fa-state--error" role="alert" data-testid="film-source-error">
              <span>{sourceError}</span>
              <button
                type="button"
                className="fa-btn"
                data-testid="film-reload"
                onClick={() => setReloadKey((key) => key + 1)}
              >
                {RETRY_TEXT}
              </button>
            </div>
          )}

          {sourcePhase !== 'error' && (
            <>
              <div className="fa-media">
                <video
                  ref={setVideoElement}
                  className="fa-video"
                  data-testid="film-video"
                  src={sourceUrl}
                  preload="auto"
                  muted
                  playsInline
                  onLoadedData={(event) => {
                    const element = event.currentTarget
                    const seconds = Number(element.duration)
                    if (!Number.isFinite(seconds) || seconds <= 0) {
                      setMediaPhase('error')
                      setNotice({ tone: 'error', text: '这个视频没有可用时长，无法切镜' })
                      return
                    }
                    setDuration(seconds)
                    setMediaPhase('ready')
                  }}
                  onError={() => {
                    setMediaPhase('error')
                    setNotice({ tone: 'error', text: '这个浏览器解不了这段视频的画面，无法拉片' })
                  }}
                />
                {mediaPhase !== 'ready' && (
                  <div className="fa-state fa-state--overlay" data-testid="film-media-loading">正在加载视频画面…</div>
                )}
              </div>

              {/* 第二层：只问一句，字数上限退到行尾淡字 */}
              <label className="fa-ask">
                <span className="fa-ask-top">
                  <span className="fa-ask-q">你想让 AI 重点看什么？</span>
                  <span className="fa-ask-limit">
                    {Array.from(focus).length}/{MAX_FILM_FOCUS_CHARS} 字 · 可以留空
                  </span>
                </span>
                <textarea
                  className="fa-textarea"
                  data-testid="film-focus"
                  value={focus}
                  disabled={busy}
                  maxLength={MAX_FILM_FOCUS_CHARS}
                  onChange={(event) => setFocus(event.target.value)}
                  placeholder="例如：只关注人物走位与镜头运动，不用描述场景内容"
                />
              </label>

              <section className="fa-section">
                <div className="fa-stage-head">
                  <span className="fa-stage-q">先把这段视频切成镜头</span>
                  {!detecting && shots.length > 0 && (
                    <span className="fa-count" data-testid="film-shot-count">
                      检测到 {shots.length} 个镜头
                    </span>
                  )}
                </div>
                <div className="fa-cta-row">
                  <button
                    type="button"
                    className={`fa-btn${shots.length === 0 ? ' fa-btn--cta' : ''}`}
                    data-testid="film-detect-start"
                    disabled={!mediaReady || busy}
                    onClick={() => void startDetect()}
                  >
                    {shots.length ? '重新检测镜头' : '开始检测镜头'}
                  </button>
                  {detecting && (
                    <>
                      <button
                        type="button"
                        className="fa-btn"
                        data-testid="film-detect-cancel"
                        onClick={() => { detectCancelRef.current = true }}
                      >
                        取消检测
                      </button>
                      <span className="fa-hint" data-testid="film-detect-progress">
                        正在抽帧比对 {detectDone}/{detectTotal || '…'}
                      </span>
                    </>
                  )}
                </div>
                {shots.length === 0 && (
                  <p className="fa-hint">抽帧比对全在你电脑上跑，切完才有镜头可选。</p>
                )}
              </section>

              {shots.length > 0 && (
                <section className="fa-section">
                  <div className="fa-stage-head">
                    <span className="fa-stage-q">挑要分析的镜头</span>
                    <span className="fa-count">已选 {pickedShots.length}/{shots.length}</span>
                    <button
                      type="button"
                      className="fa-chip"
                      data-testid="film-select-all"
                      disabled={busy}
                      onClick={() => setSelected(new Set(shots.map((shot) => shot.index)))}
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      className="fa-chip"
                      data-testid="film-select-none"
                      disabled={busy}
                      onClick={() => setSelected(new Set())}
                    >
                      全不选
                    </button>
                  </div>
                  <div className="fa-shots">
                    {shots.map((shot) => (
                      <label key={shot.index} className="fa-shot">
                        <input
                          type="checkbox"
                          data-testid={`film-shot-${shot.index}`}
                          checked={selected.has(shot.index)}
                          disabled={busy}
                          onChange={(event) => setShot(shot.index, event.target.checked)}
                        />
                        <span className="fa-shot-main">
                          <span className="fa-shot-index">#{shot.index + 1}</span>
                          <span className="fa-shot-time">
                            {clock(shot.start)}–{clock(shot.end)}
                          </span>
                        </span>
                        <span className="fa-shot-need">{shot.sampleTimes.length} 帧</span>
                        <span className="fa-shot-tick" aria-hidden="true">✓</span>
                      </label>
                    ))}
                  </div>

                  {/* 第三层：结果预览 —— 一条链路取代「明细表」 */}
                  <div className="fa-preview">
                    <div className="fa-preview-head">
                      <span className="fa-preview-title">点「开始 AI 分析」之后</span>
                      <span className="fa-preview-count">
                        {analysisLoad.requests} 次请求 · {analysisLoad.images} 张图
                      </span>
                    </div>
                    <div className="fa-chain">
                      <span className="fa-chain-node">你的视频</span>
                      <span className="fa-chain-arrow" aria-hidden="true">→</span>
                      <span className="fa-chain-node">逐镜标注 × {pickedShots.length}</span>
                      {pickedShots.length > 0 && (
                        <>
                          <span className="fa-chain-arrow" aria-hidden="true">→</span>
                          <span className="fa-chain-node fa-chain-node--brand">整段归纳 × 1</span>
                        </>
                      )}
                    </div>
                    <p className="fa-hint" data-testid="film-shot-summary">
                      将发起 {analysisCalls} 次 AI 分析（{pickedShots.length} 个镜头各 1 次
                      {pickedShots.length > 0 ? '，整段归纳再加 1 次' : ''}）。只勾选的镜头会被发送。
                    </p>
                    {/* 钱与额度：分析不扣积分，但图张数与下一步建分镜的花费必须先摆出来 */}
                    <p className="fa-hint" data-testid="film-analysis-load">
                      {formatFilmAnalysisLoad(analysisLoad)}
                    </p>
                    {storyboardCost.text && (
                      <p className="fa-hint fa-cost" data-testid="film-storyboard-cost">
                        {storyboardCost.text}。这笔钱花在下一步建分镜（每个镜头 1 张图
                        {mode === 'image-video' ? ' + 1 段视频' : ''}），不是分析请求的费用
                        {usingFallbackModel ? '；还没选模型，先按目录里最便宜的可用模型估' : ''}。
                      </p>
                    )}
                  </div>

                  <div className="fa-cta-row">
                    <button
                      type="button"
                      className={`fa-btn${result ? '' : ' fa-btn--cta'}`}
                      data-testid="film-analyze-start"
                      disabled={busy || pickedShots.length === 0}
                      onClick={() => startAnalyze()}
                    >
                      {result ? '重新分析' : '开始 AI 分析'}
                    </button>
                    {analyzing && (
                      <button
                        type="button"
                        className="fa-btn"
                        data-testid="film-analyze-cancel"
                        onClick={() => {
                          abortRef.current?.abort()
                        }}
                      >
                        取消分析
                      </button>
                    )}
                  </div>

                  {analyzing && (
                    <p className="fa-hint" data-testid="film-analyze-progress">
                      {/* 并发之后镜头不再一个个按顺序回来，进度改成"已完成 x/N"这样的计数 */}
                      {progress ? progress.label : '准备中…'}
                    </p>
                  )}

                  {/* 非必填项收进 details，但 DOM 照常渲染 */}
                  <details className="fa-more">
                    <summary>还有 1 项细节，可以不动（默认 3 路并发）</summary>
                    <div className="fa-more-body">
                      <label className="fa-ask">
                        <span className="fa-ask-top">
                          <span className="fa-ask-q">一次同时分析几个镜头？</span>
                          <span className="fa-ask-limit">越高越快，也越吃上游额度</span>
                        </span>
                        <Select
                          testId="film-concurrency"
                          ariaLabel="并发数"
                          value={concurrency}
                          disabled={busy}
                          className="fa-input"
                          onChange={setConcurrency}
                          options={CONCURRENCY_OPTIONS}
                        />
                      </label>
                    </div>
                  </details>

                  {confirming && (
                    <div className="fa-confirm" role="alertdialog" data-testid="film-analyze-confirm">
                      <p className="fa-hint">
                        这次要分析 {analysisLoad.shots} 个镜头：{analysisLoad.requests} 次请求、
                        {analysisLoad.images} 张图。确认要开始吗？
                      </p>
                      <div className="fa-row">
                        <button
                          type="button"
                          className="fa-btn fa-btn--cta"
                          data-testid="film-analyze-confirm-yes"
                          onClick={() => void runAnalyze()}
                        >
                          确认，开始分析
                        </button>
                        <button
                          type="button"
                          className="fa-btn"
                          data-testid="film-analyze-confirm-no"
                          onClick={() => setConfirming(false)}
                        >
                          再想想
                        </button>
                      </div>
                    </div>
                  )}
                </section>
              )}

              {result && (
                <section className="fa-section">
                  <div className="fa-stage-head">
                    <span className="fa-stage-q">分析结果</span>
                    <span className="fa-count">
                      成功 {result.outcomes.filter((item) => item.ok).length}/{result.outcomes.length}
                    </span>
                  </div>
                  <div className="fa-results">
                    {result.outcomes.map((outcome) => {
                      const shot = shots.find((item) => item.index === outcome.index)
                      return (
                        <div key={outcome.index} className="fa-result" data-testid={`film-result-${outcome.index}`}>
                          <div className="fa-result-head">
                            <span className="fa-shot-index">#{outcome.index + 1}</span>
                            {shot && (
                              <span className="fa-shot-time">{clock(shot.start)}–{clock(shot.end)}</span>
                            )}
                            <span className={outcome.ok ? 'fa-ok' : 'fa-bad'}>
                              {outcome.ok ? '已分析' : '失败'}
                            </span>
                          </div>
                          {outcome.ok && outcome.annotation ? (
                            <div className="fa-result-body">
                              <div>
                                景别：{outcome.annotation.shotSize} · 角度：{outcome.annotation.cameraAngle}
                                {' · '}运镜：{outcome.annotation.movement}
                              </div>
                              <div className="fa-dim">{outcome.annotation.description}</div>
                            </div>
                          ) : (
                            <div className="fa-bad">{outcome.error}</div>
                          )}
                        </div>
                      )
                    })}
                  </div>

                  {result.overview && (
                    <div className="fa-overview" data-testid="film-overview">
                      <div><b>整段归纳：</b>{result.overview.summary}</div>
                      <div className="fa-dim">叙事：{result.overview.narrative}</div>
                      <div className="fa-dim">节奏：{result.overview.rhythm}</div>
                      <div className="fa-dim">剪辑：{result.overview.editing}</div>
                      {result.overview.focusResponse && (
                        <div className="fa-dim">分析重点：{result.overview.focusResponse}</div>
                      )}
                    </div>
                  )}
                  {result.overviewError && (
                    <div className="fa-bad" data-testid="film-overview-error">{result.overviewError}</div>
                  )}

                  <div className="fa-storyboard">
                    <div className="fa-stage-head">
                      <span className="fa-stage-q">把这些镜头排成分镜节点</span>
                      <span className="fa-count">
                        {picked.length} 个可用镜头
                        {picked.length > MAX_SHOTS ? `，按每批 ${MAX_SHOTS} 个分 ${Math.ceil(picked.length / MAX_SHOTS)} 批插入` : ''}
                      </span>
                    </div>
                    <div className="fa-ask-grid">
                      <label className="fa-ask">
                        <span className="fa-ask-top">
                          <span className="fa-ask-q">分镜出成什么样？</span>
                          <span className="fa-ask-limit">决定节点数</span>
                        </span>
                        <Select
                          testId="film-mode"
                          ariaLabel="分镜模式"
                          value={mode}
                          disabled={busy}
                          className="fa-input"
                          onChange={(next) => {
                            setMode(next === 'image-video' ? 'image-video' : 'image')
                            setVideoModelId('')
                          }}
                          options={MODE_OPTIONS.map((option) => ({ value: option.id, label: option.label }))}
                        />
                      </label>
                      <label className="fa-ask">
                        <span className="fa-ask-top">
                          <span className="fa-ask-q">图片用哪个模型出？</span>
                          <span className="fa-ask-limit">必选</span>
                        </span>
                        <Select
                          testId="film-image-model"
                          ariaLabel="图片模型"
                          value={imageModelId}
                          disabled={busy || imageOptions.length === 0}
                          className="fa-input"
                          onChange={setImageModelId}
                          options={[
                            { value: '', label: imageOptions.length ? '请选择图片模型' : '没有可用的图片模型' },
                            ...imageOptions.map((item) => ({
                              value: String(item.uid ?? item.id),
                              label: optionLabel(imageOptions, item),
                            })),
                          ]}
                        />
                      </label>
                      {mode === 'image-video' && (
                        <label className="fa-ask">
                          <span className="fa-ask-top">
                            <span className="fa-ask-q">视频用哪个模型出？</span>
                            <span className="fa-ask-limit">必选</span>
                          </span>
                          <Select
                            testId="film-video-model"
                            ariaLabel="视频模型"
                            value={videoModelId}
                            disabled={busy || videoOptions.length === 0}
                            className="fa-input"
                            onChange={setVideoModelId}
                            options={[
                              { value: '', label: videoOptions.length ? '请选择视频模型' : '没有可用的视频模型' },
                              ...videoOptions.map((item) => ({
                                value: String(item.uid ?? item.id),
                                label: optionLabel(videoOptions, item),
                              })),
                            ]}
                          />
                        </label>
                      )}
                    </div>

                    <details className="fa-more">
                      <summary>还有 1 项可以留空（整批镜头统一的画面设定）</summary>
                      <div className="fa-more-body">
                        <label className="fa-ask">
                          <span className="fa-ask-top">
                            <span className="fa-ask-q">整批镜头要保持什么一致？</span>
                            <span className="fa-ask-limit">可以留空</span>
                          </span>
                          <textarea
                            className="fa-textarea"
                            data-testid="film-context"
                            value={contextText}
                            disabled={busy}
                            onChange={(event) => setContextText(event.target.value)}
                            placeholder="例如：同一个角色、同一套服装与色调"
                          />
                        </label>
                      </div>
                    </details>

                    {catalogError && (
                      <div className="fa-bad" role="alert" data-testid="film-catalog-error">
                        {catalogError}
                        <button type="button" className="fa-chip" onClick={loadCatalog} disabled={busy}>
                          重新读取目录
                        </button>
                      </div>
                    )}

                    <div className="fa-preview">
                      <div className="fa-preview-head">
                        <span className="fa-preview-title">插入后画布上会出现</span>
                        <span className="fa-preview-count">
                          {picked.length * (mode === 'image-video' ? 2 : 1)} 个节点
                          {plan.ok && plan.batches.length > 1 ? ` · 分 ${plan.batches.length} 批` : ''}
                        </span>
                      </div>
                      <div className="fa-chain">
                        <span className="fa-chain-node">{picked.length} 个镜头</span>
                        <span className="fa-chain-arrow" aria-hidden="true">→</span>
                        <span className="fa-chain-node">图片节点 × {picked.length}</span>
                        {mode === 'image-video' && (
                          <>
                            <span className="fa-chain-arrow" aria-hidden="true">→</span>
                            <span className="fa-chain-node">视频节点 × {picked.length}</span>
                          </>
                        )}
                      </div>
                      {!plan.ok && (
                        <span className="fa-hint" data-testid="film-plan-blockers">
                          {plan.blockers.join('；')}
                        </span>
                      )}
                      {plan.ok && (
                        <span className="fa-hint" data-testid="film-plan-ready">
                          将新建 {plan.batches.reduce((sum, batch) => sum + batch.form.shots.length, 0)} 个镜头
                          （分 {plan.batches.length} 批，落在源节点右侧）
                        </span>
                      )}
                      <div className="fa-preview-note">
                        插入只是把节点摆好：不提交任务、不扣费。之后在节点上点生成、或「运行全部」，才按上面的估价花积分。
                      </div>
                    </div>

                    <div className="fa-cta-row">
                      <button
                        type="button"
                        className="fa-btn fa-btn--cta"
                        data-testid="film-save-storyboard"
                        disabled={busy || !plan.ok || saved}
                        onClick={() => void submitStoryboard()}
                      >
                        {saving ? '正在插入…' : saved ? '已插入' : '建分镜节点'}
                      </button>
                    </div>
                  </div>
                </section>
              )}
            </>
          )}

          {notice && (
            <div
              className={`fa-notice ${notice.tone === 'error' ? 'fa-notice--error' : 'fa-notice--ok'}`}
              role={notice.tone === 'error' ? 'alert' : 'status'}
              data-testid="film-notice"
            >
              {notice.text}
            </div>
          )}
        </div>

        <div className="fa-foot">
          <span className="fa-foot-hint">拉片结果只在你确认后才写入画布；取消不会删除已完成的结果。</span>
          <button type="button" className="fa-btn" onClick={close}>关闭</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
