/**
 * StudioHost：内置创作工作台的宿主壳。
 *
 * 它只做四件事：
 * 1. 确认资源真的在（不在就明确报缺，不画假界面）；
 * 2. 用 iframe 载入本项目内嵌的上游 WebAssembly 应用，并完成桥接握手；
 * 3. 把外层素材送进去、把导出产物接回来（回存为新素材，绝不覆盖原件）；
 * 4. 把「上游 Web 版做不到什么」写在界面上。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'

import {
  STUDIO_LANGUAGES,
  STUDIO_LANGUAGE_LABELS,
  readManualLanguage,
  resolveStartupLanguage,
  writeManualLanguage,
  type StudioLanguage,
} from '@/studios/language'

import { Select } from '@/components/Select'
import {
  canvasBinding,
  isSameStoryboardBinding,
  useCanvasStore,
  type CanvasBinding,
} from '@/store/canvas'
import { SUPPORTED_STUDIO_LEVEL } from '@/store/studioScenes'
import { StudioRpc, StudioRpcError } from '@/studios/bridge/rpc'
import { isBlobLike } from '@/studios/photocraft/photoBridge'
import { estimateMessageBytes, resolveOriginPolicy, type StudioMethod } from '@/studios/bridge/protocol'
import {
  parseDirectorShotContext,
  parseShotExportMetadata,
  sameDirectorShotContext,
} from '@/studios/director3d/shotContext'
import { parseSceneDoc, type Director3DSceneDoc } from '@/studios/director3d/types'
import {
  assertBatchSize,
  formatBytes,
  formatOf,
  mediaKindOf,
  normalizeMime,
  toStudioFile,
  MAX_STUDIO_FILE_BYTES,
} from '@/studios/media/files'
import {
  missingResourceMessage,
  probeStudioResource,
  studioEntryUrl,
  type StudioResourceState,
} from '@/studios/resources/availability'
import { studioResource } from '@/studios/resources/registry'
import {
  getDesktopBridge,
  registerDesktopExportFallback,
} from '@/studios/host/desktopBridge'
import {
  RENDERER_LABEL,
  readRendererPreference,
  rendererLabel,
  withDirectorCanvas,
  withFilmEmptyProject,
  withRendererFlag,
  writeRendererPreference,
  type RendererFlag,
} from '@/studios/host/renderer'
import type {
  DirectorShotContext,
  StudioCapability,
  StudioExportArtifact,
  StudioFile,
  StudioHostProps,
  StudioImportResult,
  StudioKind,
  StudioNotice,
  StudioPersistOutcome,
} from '@/studios/types'
import { StudioLibraryPicker } from '@/studios/StudioLibraryPicker'
import { StudioCapturePreview } from '@/studios/host/StudioCapturePreview'

type Phase = 'probing' | 'missing' | 'booting' | 'ready' | 'failed'

/**
 * import RPC 的失败是不是"结果未知"（宿主超时）而不是内核明确终态。
 *
 * 只有 StudioRpc 的超时（code === 'timeout'）属于这一类：它只 reject 了宿主这一侧的
 * Promise，iframe 里的导入/组装仍在继续，不能据此解锁。
 */
function isUnknownImportOutcome(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 'timeout')
}

interface CapturedExport {
  /** 批内稳定标识：React key 与「按张更新状态」都靠它 */
  key: number
  artifact: StudioExportArtifact
  saved: 'idle' | 'saving' | 'saved' | 'failed'
  outcome?: StudioPersistOutcome
  /** 跨工作台转送的状态：一张转一次，成功与失败都要能在行上说清 */
  sent?: 'sent' | 'failed'
}

/**
 * 一次导出里最多保留多少张待回存。
 *
 * 3D 导演台「全部回传」会一次送来 1~4 张（运镜三帧是 3 张），正常远到不了上限；
 * 这个上限只防失控循环把内存与卡片撑爆。超出的从**最旧**开始丢，且必须出声——
 * 静默丢文件正是这条路原来最严重的毛病。
 */
const MAX_CAPTURE_BATCH = 24

const CAPABILITY_LABEL: Record<StudioCapability, string> = {
  'import.files': '素材注入',
  'export.capture': '导出捕获',
  'export.render': '渲染导出',
  'project.open': '打开工程',
  inspect: '状态读取',
  'dubbed.assembly': '配音对齐',
  'captions.assembly': '字幕带入',
  'export.captions': '字幕烧录',
}

/**
 * 只吃图片的工作台：图像编辑台与 3D 导演台。
 * 它们的素材语义都是「一张参考图/一张底图」，所以共用同一条注入闸门（拒视频、单张）。
 */
function imageOnlyStudio(kind: StudioKind): boolean {
  return kind === 'photo' || kind === 'director3d'
}

export function StudioHost({
  kind,
  seeds,
  shotContext,
  dubbed,
  captions,
  autoImportSeeds = true,
  onExported,
  onClose,
  onNotice,
  onSendToStudio,
  title,
  slowBootAfterMs = 25000,
}: StudioHostProps) {
  const pin = studioResource(kind)
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const rpcRef = useRef<StudioRpc | null>(null)
  const aliveRef = useRef(true)

  const [phase, setPhase] = useState<Phase>('probing')
  const [resource, setResource] = useState<StudioResourceState | null>(null)
  const [hello, setHello] = useState<{
    version: string
    capabilities: StudioCapability[]
    methods: string[]
    limitations: string[]
  } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notices, setNotices] = useState<StudioNotice[]>([])
  const [imported, setImported] = useState<StudioImportResult | null>(null)
  /**
   * 待回存的导出队列。
   *
   * 原来这里是单值 state，`export-captured` 一到就整体覆盖：导演台「全部回传 4 张」时
   * 前 3 张凭空消失（既没落库也没提示）。改成队列后，一张一个位置、各自记自己的状态。
   * 顺序 = 到达顺序，回存也按这个顺序逐张建节点。
   */
  const [captures, setCaptures] = useState<CapturedExport[]>([])
  const captureSeq = useRef(0)
  /** 卡片仍按"最后一张"展示摘要与转送按钮，单张导出的界面与行为逐字不变 */
  const captured = captures.length > 0 ? captures[captures.length - 1]! : null
  const [busy, setBusy] = useState<string | null>(null)
  const [exporting, setExporting] = useState<'render' | 'latest' | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  /** 「从素材库导入」反向联动弹窗 */
  const [libraryOpen, setLibraryOpen] = useState(false)
  /** 「送进另一工作台」转送进行中 */
  const [sending, setSending] = useState(false)
  const [lastExportMode, setLastExportMode] = useState<'render' | 'latest'>('render')
  const [confirmClose, setConfirmClose] = useState(false)
  const [frameKey, setFrameKey] = useState(0)
  const [originNote, setOriginNote] = useState<string | null>(null)
  const [originKind, setOriginKind] = useState<'same-origin' | 'source-only' | null>(null)
  const [renderer, setRenderer] = useState<RendererFlag>(() => readRendererPreference(kind))
  /** 界面语言：手动偏好优先，其余一律简体中文（与编辑器内核同步，不重载 iframe）。 */
  const [language, setLanguage] = useState<StudioLanguage>(() => resolveStartupLanguage(kind))
  const [slowBoot, setSlowBoot] = useState(false)
  const [infoOpen, setInfoOpen] = useState(false)
  const [hasActivity, setHasActivity] = useState(false)
  /**
   * 导出时是否把字幕烧进画面（R15）。
   *
   * 默认关闭 = 旧会话/旧调用方行为；本次带字幕计划**成功**后默认打开，
   * 由用户显式勾选才传给 file.exportMedia（boolean，默认 false）。
   */
  const [burnCaptions, setBurnCaptions] = useState(false)
  /**
   * 视频台渲染导出的目标格式（R85）。值直接透传给 file.exportMedia，
   * 桥接按 mov / gif / 其余→mp4 归一扩展名。默认 h264 = 旧行为。
   */
  const [exportFormat, setExportFormat] = useState<string>('h264')

  /**
   * 组装结果未知（宿主等待超时）：桥接那条 import 还在后台跑，宿主**不能**把它当成终态。
   *
   * 一旦置位就一直保持锁定（inert + 禁用导入导出），只有"关闭工作台重开"才算收尾；
   * 真实明确终态（桥接回了结果 / 桥接明确报错）才会恢复。
   */
  const [assemblyUnknown, setAssemblyUnknown] = useState(false)

  /**
   * 导演台 fail-closed：画布里的场景没能安全载入时，记住原因。
   *
   * 非空期间 iframe 被 `inert`、不接导出、不写回场景 —— 页面里显示的是默认/本机场景，
   * 此时若允许导出或 `scene.get`，就会把它写回画布、覆盖用户原来的布置。
   * `canDiscard` 表示允许用户**明确**放弃画布里的原场景后继续。
   */
  const [sceneBlock, setSceneBlock] = useState<{ reason: string; canDiscard: boolean } | null>(null)
  /** scene.apply 成功之前，页面里的场景尚不属于当前画布，同样必须 fail closed */
  const [sceneInitializing, setSceneInitializing] = useState(kind === 'director3d')
  const sceneInitializingRef = useRef(sceneInitializing)
  /** 每次载入新 iframe / 主动重载都推进世代，旧 RPC 响应不得越过新一代的初始化锁 */
  const sceneGenerationRef = useRef(0)
  const updateSceneInitializing = useCallback((initializing: boolean) => {
    sceneInitializingRef.current = initializing
    setSceneInitializing(initializing)
  }, [])
  /** 写回时才发现工作台绑定的画布已不是当前画布：锁定到关闭为止 */
  const [sceneStale, setSceneStale] = useState(false)
  /** 关闭前正在把场景写回画布 */
  const [closing, setClosing] = useState(false)

  /**
   * 工作台绑定的画布：**打开那一刻冻结**，之后不跟着当前画布走。
   *
   * `StudioSessionHost` 挂在 CanvasPage 里，切画布不会卸载它。若 iframe 的入口 URL 跟着
   * `canvasId` 变，它就会就地重载到另一张画布的存档上，而宿主手里还握着原画布的
   * `shotContext` —— 新 iframe 会被 `shot.apply` 写进别人的分镜，再经 `scene.get` 落进新画布。
   * 画布 id / 绑定一旦可知就不再变；之后当前画布一旦不同，工作台进入暂停态。
   */
  // 只订阅 canvasId：画布内容变化不该让宿主壳整体重渲
  const canvasId = useCanvasStore((state) => state.canvasId)
  const [boundCanvasId, setBoundCanvasId] = useState<string | null>(canvasId)
  const [boundBinding, setBoundBinding] = useState<CanvasBinding | null>(() => canvasBinding())
  useEffect(() => {
    setBoundCanvasId((id) => id ?? canvasId)
    setBoundBinding((bind) => bind ?? canvasBinding())
  }, [canvasId])
  const boundBindingRef = useRef(boundBinding)
  boundBindingRef.current = boundBinding

  /**
   * 暂停原因：非空时导演台锁定。渲染期按当前画布现算（切画布会触发重渲染），
   * 写回时才发现的变化（同图重新装载不触发重渲染）由 `sceneStale` 补上。
   */
  const STALE_CANVAS_MESSAGE = '打开这个工作台之后画布已变化（切换了画布、重新装载或更换了登录身份），它仍绑定在原来那张画布上。'
  const sceneStaleNow = kind === 'director3d'
    && boundBinding !== null
    && !isSameStoryboardBinding(boundBinding)
  const sceneLock: string | null = kind !== 'director3d'
    ? null
    : (sceneBlock?.reason ?? ((sceneStale || sceneStaleNow) ? STALE_CANVAS_MESSAGE : null))
  /** 事件回调与写回守卫读这一份（它们拿不到最新的 state） */
  const sceneLockRef = useRef<string | null>(null)
  sceneLockRef.current = sceneLock

  /**
   * 视频台自动组装（导入 + 建序列 + 放配音）正在进行 / 结果未知。
   *
   * 组装是"读活动序列 → 写活动序列"的一串命令：用户在 iframe 里切序列/拖素材会把它
   * 写到别的序列上。宿主侧门禁：iframe 原生 `inert`（挡指针 + 键盘 + 焦点）、
   * 禁用导出/本地导入按钮。桥接侧另有"写前核对 activeSequence"。
   */
  const assembling = kind === 'film' && (busy !== null || assemblyUnknown)

  const pushNotice = useCallback(
    (notice: StudioNotice) => {
      setNotices((prev) => [...prev.slice(-3), notice])
      onNotice?.(notice)
    },
    [onNotice],
  )

  /** 语言状态的最新值（定时比对内核语言时用，避免把回调塞进 interval 依赖）。 */
  const languageRef = useRef<StudioLanguage>(language)
  languageRef.current = language

  /**
   * 把当前语言写进编辑器内核（它自己的偏好通道，不改 DOM、不重载 iframe、不丢工程）。
   * 桥接没有 language.set 时静默跳过：旧资源包不该让宿主报错。
   */
  const applyLanguage = useCallback(
    async (helloPayload?: { methods?: unknown }) => {
      const rpc = rpcRef.current
      if (!rpc) return
      const methods = Array.isArray(helloPayload?.methods) ? helloPayload.methods : []
      if (!methods.includes('language.set')) return
      try {
        await rpc.call('language.set', { language: resolveStartupLanguage(kind) })
      } catch (error) {
        pushNotice({ level: 'warn', message: `同步界面语言失败：${describeError(error)}` })
      }
    },
    [kind, pushNotice],
  )

  /** 用户在宿主里明确选择语言：记住 + 立刻应用到内核（不重载）。 */
  const changeLanguage = useCallback(
    (next: StudioLanguage) => {
      const previous = languageRef.current
      if (next === previous) return
      const rpc = rpcRef.current
      if (!rpc) return
      languageRef.current = next
      setLanguage(next)
      rpc
        .call('language.set', { language: next })
        .then(() => {
          // 只有内核真的接受了才记手动偏好：否则下次启动会按一个没生效的选择走。
          writeManualLanguage(kind, next)
        })
        .catch((error: unknown) => {
          // 失败就把选择器拨回去，不留一个假的 English。
          languageRef.current = previous
          setLanguage(previous)
          pushNotice({ level: 'warn', message: `切换界面语言失败：${describeError(error)}` })
        })
    },
    [kind, pushNotice],
  )

  // 用户也可能在编辑器自己的 Settings/Preferences 里改语言：轮询内核当前值，
  // 一旦与宿主记录不同就当作手动选择记住，否则下次启动会被默认中文再次覆盖。
  useEffect(() => {
    if (phase !== 'ready') return
    let stopped = false
    const timer = window.setInterval(() => {
      const rpc = rpcRef.current
      if (!rpc) return
      rpc
        .call<{ language?: string | null }>('language.get')
        .then((result) => {
          if (stopped || !result) return
          const kernel = result.language
          if ((kernel === 'zh-CN' || kernel === 'en') && kernel !== languageRef.current) {
            languageRef.current = kernel
            writeManualLanguage(kind, kernel)
            setLanguage(kernel)
          }
        })
        .catch(() => {
          /* 内核还没就绪或没有该通道：不打扰用户 */
        })
    }, 2000)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [kind, phase])

  const seedsForImport = useMemo(() => {
    if (!seeds || seeds.length === 0) return []
    const usable = seeds.filter((seed) => {
      const type = normalizeMime(seed.file.type)
      if (imageOnlyStudio(kind) && mediaKindOf(type) === 'video') return false
      return true
    })
    return imageOnlyStudio(kind) ? usable.slice(0, 1) : usable
  }, [kind, seeds])

  // 资源预检
  useEffect(() => {
    aliveRef.current = true
    let cancelled = false
    setPhase('probing')
    probeStudioResource(kind)
      .then((state) => {
        if (cancelled || !aliveRef.current) return
        setResource(state)
        if (state.status === 'missing') {
          setPhase('missing')
          return
        }
        if (state.status === 'error') {
          setPhase('failed')
          setError(state.message)
          return
        }
        setPhase('booting')
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setPhase('failed')
        setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [kind, frameKey])

  /** 发起 `scene.get` 时的绑定是否仍是当前绑定（没有绑定时要求现在也没有） */
  const bindingStillCurrent = useCallback(
    (binding: CanvasBinding | null): boolean =>
      (binding === null ? canvasBinding() === null : isSameStoryboardBinding(binding)),
    [],
  )

  /** 写回前复核：工作台绑定的画布已不是当前画布 → 锁定到关闭为止，这一份场景不写 */
  const noteCanvasChanged = useCallback(() => setSceneStale(true), [])

  /**
   * 同一时刻**只保留一个** `scene.get` 在飞：在飞期间来的变化合并成"结束后再取一次"。
   * 响应因此天然有序 —— 先发后到的旧场景不可能覆盖较新的本机副本，不需要再比序号。
   */
  const scenePullDrain = useRef<Promise<void> | null>(null)
  const scenePullQueued = useRef(false)

  /**
   * 把页面里的场景取回画布（`scene.get`）——真正发请求的那一层。
   *
   * 只在页面声明了协议 2 时才试；老页面连版本都报 1，硬调只会拿到超时。
   * 三道复核，任何一道不过都不写：
   *  1. 初始化未完成或暂停（载入失败 / 画布已变化）时，发起与落地都拒绝写回；
   *  2. 发起那一刻冻结的绑定、宿主世代、以及工作台绑定的画布，落地前必须仍有效；
   *  3. 回传的场景必须本机解析得了。
   * 取不到不算错误：画布上原来那份场景由服务端「缺省即保留」兜着。
   */
  const pullSceneNow = useCallback(async (): Promise<void> => {
    const rpc = rpcRef.current
    if (kind !== 'director3d' || !rpc || rpc.protocolVersion < 2) return
    if (sceneLockRef.current !== null || sceneInitializingRef.current) return
    // 发起那一刻冻结：响应属于发起时的那张画布与宿主世代，不属于响应时碰巧打开的那张
    const binding = canvasBinding()
    const bound = boundBindingRef.current
    const generation = sceneGenerationRef.current
    try {
      const result = await rpc.call<{ scene?: unknown }>('scene.get', undefined, { timeoutMs: 10000 })
      if (
        sceneLockRef.current !== null
        || sceneInitializingRef.current
        || generation !== sceneGenerationRef.current
      ) return
      if (!bindingStillCurrent(binding) || (bound !== null && !isSameStoryboardBinding(bound))) {
        noteCanvasChanged()
        return
      }
      if (!result || result.scene === undefined || result.scene === null) return
      let scene: Director3DSceneDoc
      try {
        // 写进画布前先过本机的场景解析：盖着 minClient 印章的数据必须是本机读得懂的
        scene = parseSceneDoc(result.scene)
      } catch (error) {
        pushNotice({
          level: 'warn',
          message: `导演台回传的场景无法解析，没有写进画布：${describeError(error)}`,
        })
        return
      }
      useCanvasStore.getState().setStudioScene('director3d', {
        // 这份场景里有运镜关键帧与镜头上下文，要求本机等级才读得懂
        minClient: SUPPORTED_STUDIO_LEVEL,
        scene,
      })
    } catch {
      /* 页面没起来 / 关得太快：保留画布里的原场景，不当成失败提示打扰用户 */
    }
  }, [bindingStillCurrent, kind, noteCanvasChanged, pushNotice])

  /**
   * 取场景的统一入口（导出时、页面报告变化时、关闭前都走这里）。
   *
   * 返回的 Promise 在"直到此刻已知的最后一次变化也取回"之后才落定：排空循环会一直
   * 转到没有新的排队为止。所以关闭前 `await` 它，不会漏掉在飞期间又排的那一次。
   */
  const pullScene = useCallback((): Promise<void> => {
    if (sceneLockRef.current !== null || sceneInitializingRef.current) return Promise.resolve()
    scenePullQueued.current = true
    if (!scenePullDrain.current) {
      scenePullDrain.current = (async () => {
        while (scenePullQueued.current) {
          scenePullQueued.current = false
          await pullSceneNow()
        }
      })().finally(() => {
        scenePullDrain.current = null
      })
    }
    return scenePullDrain.current
  }, [pullSceneNow])

  /** 画布里的场景没能安全载入：进入暂停态（fail closed），直到重新加载或用户明确放弃 */
  const lockScene = useCallback((reason: string, canDiscard: boolean) => {
    sceneLockRef.current = reason
    setSceneBlock({ reason, canDiscard })
  }, [])

  /** 用户明确放弃画布里的原场景：解除暂停，并以页面当前画面为准立刻写回一次 */
  const discardStoredScene = useCallback(() => {
    setSceneBlock(null)
    sceneLockRef.current = null
    void pullScene()
  }, [pullScene])

  // 握手 + 自动注入素材
  const onFrameLoad = useCallback(() => {
    const frame = frameRef.current
    if (!frame) return
    const generation = sceneGenerationRef.current + 1
    sceneGenerationRef.current = generation
    updateSceneInitializing(kind === 'director3d')
    const policy = resolveOriginPolicy({
      pageOrigin: window.location.origin,
      frameUrl: studioEntryUrl(kind),
    })
    setOriginKind(policy.kind)
    setOriginNote(policy.kind === 'source-only' ? policy.reason : null)
    rpcRef.current?.dispose()
    const rpc = new StudioRpc({
      frame,
      policy,
      onEvent: (event) => {
        if (event.name === 'notice' && event.payload && typeof event.payload === 'object') {
          const payload = event.payload as { level?: string; message?: string }
          if (payload.message) {
            const level =
              payload.level === 'error' ? 'error' : payload.level === 'warn' ? 'warn' : 'info'
            pushNotice({ level, message: payload.message })
            // 应用还没就绪就报错 = 启动失败；不能一边挂着 Loading 一边把错误只丢在角落
            if (level === 'error') {
              setPhase((current) => (current === 'ready' || current === 'failed' ? current : 'failed'))
              setError(payload.message ?? '工作台启动失败')
            }
          }
          return
        }
        if (event.name === 'scene.changed') {
          // 页面里改了布置（去抖后报告）：跟着写回画布，场景的正本始终是画布
          void pullScene()
          return
        }
        if (event.name === 'export-captured') {
          if (sceneLockRef.current !== null || sceneInitializingRef.current) {
            // 暂停态下页面里是默认或别的画布的场景：这张帧的来历说不清，不进回存队列
            pushNotice({ level: 'warn', message: '3D 导演台已暂停，已忽略这次导出（画布里的原数据没有被改动）' })
            return
          }
          // 导出这一刻顺手把场景取回画布：用户既然在导出，这份布置就是要留的
          void pullScene()
          const artifact = toArtifact(event.payload, kind, seedsForImport.map((s) => s.sourceAssetId), shotContext)
          if (!artifact) {
            pushNotice({ level: 'warn', message: '捕获到一个无法识别的导出文件，已忽略' })
            return
          }
          setHasActivity(true)
          // 逐张入队：一次导出 N 张就有 N 个位置，谁也不会覆盖谁
          pushCapture(artifact)
        }
      },
    })
    rpcRef.current = rpc

    rpc
      .hello({ timeoutMs: 60000 })
      .then(async (payload) => {
        if (!aliveRef.current || generation !== sceneGenerationRef.current) return
        setHello({
          version: payload.version || pin.version,
          capabilities: Array.isArray(payload.capabilities) ? payload.capabilities : [],
          methods: Array.isArray(payload.methods) ? payload.methods : [],
          limitations: Array.isArray(payload.limitations) ? payload.limitations : [],
        })
        // 场景跟着画布走：把画布里的布置推给页面（只对声明了协议 2 的页面做）
        if (kind === 'director3d' && rpc.protocolVersion >= 2) {
          const live = useCanvasStore.getState()
          // 场景格式高于本机：不载入，也不给任何把它覆盖掉的入口
          if (live.studioBlocked) {
            lockScene(live.studioBlocked, false)
            updateSceneInitializing(false)
            return
          }
          const stored = live.studioScenes.director3d
          if (stored && stored.scene !== undefined && stored.scene !== null) {
            try {
              await rpc.call('scene.apply', { scene: stored.scene }, { timeoutMs: 15000 })
            } catch (err) {
              if (!aliveRef.current || generation !== sceneGenerationRef.current) return
              // fail closed：页面里现在是默认/本机场景，继续编辑或导出就会把它写回、覆盖原档
              lockScene(`画布里的场景没能载入导演台：${describeError(err)}`, true)
              updateSceneInitializing(false)
              return
            }
            if (!aliveRef.current || generation !== sceneGenerationRef.current) return
          }
        }
        if (kind === 'director3d') {
          setSceneBlock(null)
          updateSceneInitializing(false)
        }
        setPhase('ready')
        if (kind === 'director3d' && shotContext) {
          const methods = Array.isArray(payload.methods) ? payload.methods : []
          try {
            // 入参先过宿主与 iframe 共用的校验口径：不合法的参考身份不发出去
            const reading = parseDirectorShotContext(shotContext)
            if (!reading.ok) throw new Error(reading.message)
            if (!methods.includes('shot.apply') || !methods.includes('shot.get')) {
              throw new Error('当前导演台桥接未实现 shot.apply / shot.get')
            }
            await rpc.call('shot.apply', { shot: reading.context }, { timeoutMs: 15000 })
            const applied = await rpc.call<{ shot?: unknown }>('shot.get', undefined, { timeoutMs: 15000 })
            if (!aliveRef.current || generation !== sceneGenerationRef.current) return
            // 回读必须与送入的逐字段相同：只看"非空"会把被页面改写或截断的上下文当成载入成功
            if (!applied || !sameDirectorShotContext(reading.context, applied.shot)) {
              throw new Error(describeShotMismatch(reading.context, applied?.shot))
            }
          } catch (err) {
            if (!aliveRef.current || generation !== sceneGenerationRef.current) return
            const message = `镜头上下文没有载入：${describeError(err)}`
            setPhase('failed')
            setError(message)
            return
          }
        }
        await applyLanguage(payload)
        if (!autoImportSeeds || seedsForImport.length === 0) return
        if (dubbed && !payload.capabilities?.includes('dubbed.assembly')) {
          // 旧桥接会把配音当普通素材接在片尾：宁可一个都不送，也不制造错位的"成片"
          pushNotice({
            level: 'warn',
            message:
              '当前内嵌桥接不支持「同时带入分镜配音」（studio-bridge 需要重新构建）：本次没有把素材送进剪辑台，可关掉开关后只送视频',
          })
          return
        }
        if (captions && !payload.capabilities?.includes('captions.assembly')) {
          // 旧桥接会把字幕计划静默丢掉：宁可一个都不送，也不假装"已带入字幕"
          pushNotice({
            level: 'warn',
            message:
              '当前内嵌桥接不支持「同时带入分镜字幕」（studio-bridge 需要重新构建）：本次没有把素材送进剪辑台，可关掉字幕开关后只送视频',
          })
          return
        }
        if (!payload.capabilities?.includes('import.files')) {
          pushNotice({
            level: 'warn',
            message: `${pin.displayName}本次没有可用的素材注入通道：请在内置编辑器里用 File › Open 打开素材（原素材不会被改动）`,
          })
          return
        }
        try {
          const files = seedsForImport.map((seed) =>
            toStudioFile({
              blob: seed.file.blob,
              name: seed.file.name,
              type: seed.file.type,
              studio: kind,
            }),
          )
          assertBatchSize(files)
          setBusy('正在把素材送进工作台…')
          // 没有计划时**只发 files**：旧 video-only 协议一个字节都不改
          const params =
            dubbed && captions
              ? { files, plan: dubbed, captions }
              : dubbed
                ? { files, plan: dubbed }
                : captions
                  ? { files, captions }
                  : { files }
          setAssemblyUnknown(false)
          const result = await rpc.call<StudioImportResult>(
            'import',
            params,
            { timeoutMs: 120000 },
          )
          if (!aliveRef.current) return
          setImported(result)
          setHasActivity(true)
          if (kind === 'film' && result?.dubbed) {
            // 带配音整批：只按桥接**最终校验过**的数量说话（视频镜数 / 对齐的配音段数）
            const outcome = result.dubbed
            const failures = Array.isArray(outcome.failures) ? outcome.failures : []
            const expected = typeof outcome.audioExpected === 'number' ? outcome.audioExpected : 0
            const verified = typeof outcome.audio === 'number' ? outcome.audio : 0
            const clips = typeof outcome.clips === 'number' ? outcome.clips : 0
            if (clips > 0 && verified === expected && failures.length === 0) {
              pushNotice({
                level: 'info',
                message:
                  expected > 0
                    ? `已建立 ${clips} 镜时间线并对齐 ${verified} 段配音（配音从各镜头开头开始；短于镜头留空、长于镜头裁到镜头结束；原声保留，可在时间线上再调）`
                    : `已建立 ${clips} 镜时间线（所选镜头都没有配音，本次仅视频）`,
              })
            } else {
              // 引擎启动停滞要给出可操作的下一步（重载 / 切 WebGL2），不是只报"未完成"
              const advice =
                outcome.stage === 'engine'
                  ? '请点右上角「重新加载」，或在渲染下拉里切 WebGL2（兼容）后重试'
                  : '请在编辑器里手动核对这条新序列后再手动导出'
              pushNotice({
                level: 'warn',
                message: `配音成片未完成（视频 ${clips} 镜，配音 ${verified}/${expected} 段${
                  outcome.stage ? `，阶段：${outcome.stage}` : ''
                }）：${failures[0] ?? '部分步骤未完成'}。${advice}`,
              })
            }
          } else if (kind === 'film') {
            // 批量成片（1..12 段）必须按**真实段数**说话：
            // 只有「全部导入成功 + 已建完整时间线」才允许说"已按顺序建立 N 段时间线"，
            // 部分成功/没建好一律给出手动下一步，绝不拿单素材那句盖过去。
            const requested = seedsForImport.length
            const acceptedCount = typeof result?.accepted === 'number' ? result.accepted : 0
            const sequenceCreated = Boolean(result?.sequenceCreated)
            let message: string
            let level: 'info' | 'warn'
            if (requested > 1) {
              const tail =
                result?.nextStep ?? '请把素材在素材库里按顺序拖到时间线，或用 New Sequence 新建'
              if (acceptedCount === requested && sequenceCreated) {
                message = `已按顺序建立 ${acceptedCount} 段时间线：可直接预览/导出（素材库与时间线都在）`
                level = 'info'
              } else if (acceptedCount > requested) {
                // 桥接返回的段数比请求还多：真实数据对不上，绝不按"成功"报
                message = `素材导入数量异常（${acceptedCount}/${requested} 段），未建立完整时间线：${tail}`
                level = 'warn'
              } else if (acceptedCount === requested) {
                // 全都进素材库了，但时间线没建好：说清楚"没建好"，而不是含糊其辞
                message = `素材已全部导入（${acceptedCount}/${requested} 段），但未建立完整时间线：${tail}`
                level = 'warn'
              } else if (acceptedCount > 0) {
                message = `已导入 ${acceptedCount}/${requested} 段，未建立完整时间线：${tail}`
                level = 'warn'
              } else {
                message = '素材没被编辑器接收，可在编辑器里用 File › Import 手动导入'
                level = 'warn'
              }
            } else if (acceptedCount > 0) {
              message = sequenceCreated
                ? '已用刚导入的素材新建序列：可直接在时间线里剪辑（把它拖到 V1 即可）'
                : result?.nextStep ?? '素材已在素材库：请新建序列或把素材拖到时间线'
              level = 'info'
            } else {
              message = '素材没被编辑器接收，可在编辑器里用 File › Import 手动导入'
              level = 'warn'
            }
            pushNotice({ level, message })
          }
          if (kind === 'film' && result?.captions) {
            // 带字幕整批：只按桥接 captions.list **最终校验过**的段数说话
            const outcome = result.captions
            const failures = Array.isArray(outcome.failures) ? outcome.failures : []
            const expected = typeof outcome.segmentsExpected === 'number' ? outcome.segmentsExpected : 0
            const verified = typeof outcome.segments === 'number' ? outcome.segments : 0
            const ok = expected > 0 && verified === expected && failures.length === 0
            // 本次字幕真的带进去才默认打开烧录；旧会话/失败一律保持关闭（默认 false）
            const canBurn = (payload.capabilities ?? []).includes('export.captions')
            setBurnCaptions(ok && canBurn)
            if (ok && !canBurn) {
              // 不静默忽略烧录意图：字幕进去了，但这条桥接无法把 burnCaptions 交给导出
              pushNotice({
                level: 'warn',
                message: '字幕已在时间线上，但当前内嵌桥接不支持把字幕烧进导出（studio-bridge 需要重新构建）：导出会保持无字幕画面',
              })
            }
            if (ok) {
              pushNotice({
                level: 'info',
                message: `已带入 ${verified} 段字幕，可在字幕面板修改文字、时序和样式；导出时可选择是否烧进画面`,
              })
            } else {
              const advice =
                outcome.stage === 'engine'
                  ? '请点右上角「重新加载」，或在渲染下拉里切 WebGL2（兼容）后重试'
                  : '可在编辑器的字幕面板里手动补字幕'
              pushNotice({
                level: 'warn',
                message: `字幕未完成（${verified}/${expected} 段${
                  outcome.stage ? `，阶段：${outcome.stage}` : ''
                }）：${failures[0] ?? '部分步骤未完成'}。${advice}`,
              })
            }
          }
          if (result?.method === 'synthetic-drop') {
            pushNotice({
              level:
                result.accepted > 0 ? 'info' : 'warn',
              message:
                result.accepted > 0
                  ? '素材已投递到编辑器画布；若界面没有反应，请用 File › Open 手动打开同一文件'
                  : '素材投递没有被编辑器接住，请用 File › Open 手动打开（原素材不会被改动）',
            })
          }
        } catch (err) {
          if (!aliveRef.current) return
          if (isUnknownImportOutcome(err)) {
            // 宿主 120s 超时只 reject 宿主 Promise，iframe 里那条导入/组装可能还在写：
            // 保持锁定，明确让用户关闭重开，绝不当成"失败并释放"。
            setAssemblyUnknown(true)
            pushNotice({
              level: 'warn',
              message:
                '组装结果未知：宿主等待超时，编辑器里可能仍在后台建立时间线。为避免写到别的序列，已锁定编辑器与导入/导出——请关闭这个工作台后重新打开，再核对时间线',
            })
            return
          }
          pushNotice({
            level: 'warn',
            message: `素材注入失败：${describeError(err)}；可用 File › Open 手动打开`,
          })
        } finally {
          if (aliveRef.current) setBusy(null)
        }
      })
      .catch((err: unknown) => {
        if (!aliveRef.current || generation !== sceneGenerationRef.current) return
        setPhase('failed')
        setError((current) => current ?? `工作台桥接没有就绪：${describeError(err)}`)
      })
  }, [autoImportSeeds, captions, dubbed, kind, lockScene, pin.displayName, pin.version, pullScene, pushNotice, seedsForImport, shotContext, updateSceneInitializing])

  /**
   * 组装期间 / 导演台暂停期间让 iframe 真正 `inert`：指针、键盘、焦点都被浏览器挡住
   * （不只是 pointer-events）。如果焦点当时就在 iframe 里，先主动移出（inert 生效前已聚焦的
   * 元素仍可能收到按键），结束后再还回去。
   */
  const frameHadFocusRef = useRef(false)
  const frameLocked = assembling || sceneLock !== null || sceneInitializing
  useEffect(() => {
    const frame = frameRef.current
    if (!frame) return
    if (frameLocked) {
      frameHadFocusRef.current = document.activeElement === frame
      if (frameHadFocusRef.current) frame.blur()
      frame.setAttribute('inert', '')
    } else {
      frame.removeAttribute('inert')
      if (frameHadFocusRef.current) {
        frameHadFocusRef.current = false
        frame.focus()
      }
    }
  }, [frameLocked, phase])

  // 启动看门狗：25 秒还没 ready 就亮出兼容渲染切换与重载，不让人对着无限 Loading 干等。
  // 注意：这是排查入口，不代表"WebGPU 一定有问题"——本次事故的根因是 snippets 缺镜像，
  // 修复后默认自动模式即可正常启动（见 renderer.ts 注释与集成说明）。
  useEffect(() => {
    if (phase !== 'booting') {
      setSlowBoot(false)
      return
    }
    const timer = window.setTimeout(() => setSlowBoot(true), slowBootAfterMs)
    return () => window.clearTimeout(timer)
  }, [phase, frameKey, slowBootAfterMs])

  // 桌面端降级通道：只有 file:// 这类拿不到同源权限时才启用，
  // 否则页内 createObjectURL 捕获更精确，主进程不该拦任何下载。
  useEffect(() => {
    if (originKind !== 'source-only' || !onExported) return
    if (!getDesktopBridge()) return
    const dispose = registerDesktopExportFallback({
      kind,
      sourceAssetIds: seedsForImport
        .map((seed) => seed.sourceAssetId)
        .filter((id): id is string => Boolean(id)),
      onArtifact: (artifact) => {
        setHasActivity(true)
        pushCapture(artifact)
      },
      onNotice: pushNotice,
    })
    return dispose
  }, [kind, onExported, originKind, pushNotice, seedsForImport])

  /**
   * 卸载清理：拆桥接。
   *
   * 这里刻意**不再**新发一次 `scene.get`：卸载时 iframe 已随组件离开文档，
   * 发出去也不会有人应答（显式关闭走 `closeAfterSave`，在 iframe 还在时取）。
   * 但若正好有一次取场景在飞，要等它落地（或超时）再拆桥 —— 立刻 dispose 会把它取消，
   * 最新的布置就留不在画布里。
   */
  useEffect(() => {
    return () => {
      aliveRef.current = false
      const rpc = rpcRef.current
      rpcRef.current = null
      const inFlight = scenePullDrain.current
      if (inFlight) void inFlight.finally(() => rpc?.dispose())
      else rpc?.dispose()
    }
  }, [])

  /**
   * 真正关闭：导演台先把最新场景取回画布，再交出关闭。
   *
   * 必须在 iframe 还在的时候做（卸载后它不再应答）。暂停态下页面里的场景不属于这张
   * 画布，不取；取不到（页面没起来 / 超时）也不拦人 —— 本机应急副本仍在，之前的改动
   * 早已随 `scene.changed` 写回，最多丢最后去抖窗口里的一点。
   */
  const closeAfterSave = useCallback(async () => {
    if (kind === 'director3d' && sceneLockRef.current === null && !sceneInitializingRef.current) {
      setClosing(true)
      try {
        await pullScene()
      } finally {
        if (aliveRef.current) setClosing(false)
      }
    }
    onClose()
  }, [kind, onClose, pullScene])

  /**
   * 关窗确认问的是「这一批里还有几张没回存」，不是「最后一张存了没有」。
   *
   * 三档必须分清（UX 走查 §1.10 的病根就在只看最后一张）：
   * - 全存完了 → 直接关，不拿通用提醒挡人；
   * - 一张没存 → 明确警告「这批 N 张都不会保存」；
   * - 存了一半 → 说清「已存 M 张、还有 K 张没存」。
   * 另外「有导入素材但没导出」仍走原来的通用提醒（这条与批量无关）。
   */
  const requestClose = useCallback(() => {
    const pending = captures.filter((item) => item.saved !== 'saved').length
    if (pending > 0) {
      setConfirmClose(true)
      return
    }
    if (hasActivity && imported) {
      setConfirmClose(true)
      return
    }
    void closeAfterSave()
  }, [captures, closeAfterSave, hasActivity, imported])

  /**
   * 一次点击，把队列里所有「待回存 / 上次失败」的导出按到达顺序逐张回存。
   *
   * 为什么是逐张建节点而不是"攒齐再建"：一次导出在宿主眼里就是若干个独立的成品文件，
   * 每张都要落库成一个 image 节点（`saveStudioExportToCanvas` 本来就是"上传 + 建节点"一条路）。
   * 攒齐再建只有两种实现法——加协议让页面报批次，或者靠定时器猜"这批结束了"；
   * 前者超出本轮边界，后者会在慢渲染时把一批拆成几批、在单张导出时让用户多等一个窗口。
   * 逐张的好处也很实在：存到第几张、哪一张失败都说得清，失败的那张留在卡片里能单独重试。
   *
   * N=1 时这里是原来那份单张逻辑的逐字等价物（saving → saved/failed）。
   */
  const saveExport = useCallback(async () => {
    if (!onExported) return
    const queue = captures.filter((item) => item.saved === 'idle' || item.saved === 'failed')
    if (queue.length === 0) return
    const mark = (key: number, patch: Partial<CapturedExport>) =>
      setCaptures((prev) => prev.map((item) => (item.key === key ? { ...item, ...patch } : item)))
    for (const item of queue) {
      mark(item.key, { saved: 'saving' })
      try {
        const outcome = await onExported(item.artifact)
        mark(item.key, { saved: outcome.ok ? 'saved' : 'failed', outcome })
      } catch (err) {
        mark(item.key, { saved: 'failed', outcome: { ok: false, message: describeError(err) } })
      }
    }
  }, [captures, onExported])
  /** 这一批里还有几张没落库 / 已存几张 / 失败几张（卡片文案与禁用都用它算） */
  const captureTally = {
    total: captures.length,
    saved: captures.filter((item) => item.saved === 'saved').length,
    failed: captures.filter((item) => item.saved === 'failed').length,
    saving: captures.some((item) => item.saved === 'saving'),
    pending: captures.filter((item) => item.saved === 'idle' || item.saved === 'failed').length,
  }

  /** 统一入口：任何一条路拿到的导出都排进同一个队列（页内事件 / 显式导出 / 桌面降级通道） */
  const pushCapture = useCallback((artifact: StudioExportArtifact) => {
    captureSeq.current += 1
    const entry: CapturedExport = { key: captureSeq.current, artifact, saved: 'idle' }
    setCaptures((prev) => [...prev, entry])
  }, [])

  // 队列超上限时从最旧开始丢，并且必须出声（静默丢文件正是这条路原来的毛病）
  useEffect(() => {
    if (captures.length <= MAX_CAPTURE_BATCH) return
    const drop = captures.length - MAX_CAPTURE_BATCH
    setCaptures((prev) => prev.slice(prev.length - MAX_CAPTURE_BATCH))
    pushNotice({
      level: 'warn',
      message: `待回存的导出超过 ${MAX_CAPTURE_BATCH} 张，最早的 ${drop} 张已从列表移除（已经回存进画布的不受影响）`,
    })
  }, [captures.length, pushNotice])

  /** 把已转好的 StudioFile[] 经桥接送进编辑器（本地文件与素材库导入共用） */
  const importStudioFiles = useCallback(
    async (files: StudioFile[]): Promise<boolean> => {
      const rpc = rpcRef.current
      if (!rpc || files.length === 0) return false
      try {
        setBusy('正在把文件送进工作台…')
        assertBatchSize(files)
        const result = await rpc.call<StudioImportResult>('import', { files }, { timeoutMs: 120000 })
        setImported(result)
        setHasActivity(true)
        pushNotice({
          level: result?.accepted > 0 ? 'info' : 'warn',
          message:
            result?.accepted > 0
              ? `已投递 ${result.accepted} 个文件；若编辑器没有反应，请用编辑器里的 File › Open 打开`
              : '文件没有被编辑器接住，请用 File › Open 手动打开',
        })
        return true
      } catch (err) {
        if (isUnknownImportOutcome(err)) {
          setAssemblyUnknown(true)
          pushNotice({
            level: 'warn',
            message:
              '组装结果未知：宿主等待超时，编辑器里可能仍在后台建立时间线。为避免写到别的序列，已锁定编辑器与导入/导出——请关闭这个工作台后重新打开，再核对时间线',
          })
          return false
        }
        pushNotice({ level: 'warn', message: `导入失败：${describeError(err)}` })
        return false
      } finally {
        setBusy(null)
      }
    },
    [kind, pushNotice],
  )

  /** 空工作台/补素材：把本地文件经桥接送进编辑器（同样只走 Blob，不走 URL） */
  const importLocalFiles = useCallback(
    async (fileList: FileList | null) => {
      if (!fileList || fileList.length === 0) return
      const files = Array.from(fileList).map((file) =>
        toStudioFile({ blob: file, name: file.name, type: file.type, studio: kind }),
      )
      await importStudioFiles(files)
    },
    [importStudioFiles, kind],
  )

  /** 素材库导入回调：取回 Blob → 投递 → 关弹窗（宿主壳负责投递与提示） */
  const importFromLibrary = useCallback(
    (files: StudioFile[]) => {
      setLibraryOpen(false)
      void importStudioFiles(files)
    },
    [importStudioFiles],
  )

  /**
   * 跨工作台转送：**这一批几张就送几张**，一次调用建一个节点，不合并、不覆盖。
   *
   * 语义定死（写进注释与测试）：全送 = 每张各调用一次 `onSendToStudio` = 另一台里 N 个节点；
   * 想只送某一张就用行上的「单独送」按钮。绝不退化成"只送最后一张"——
   * 那正是这次要堵的同一个谎（N 张只剩 1 张）。
   */
  const otherStudio: StudioKind = kind === 'photo' ? 'film' : 'photo'
  const otherStudioLabel = otherStudio === 'photo' ? '图片台' : '视频台'
  const sendOneCapture = useCallback(
    async (item: CapturedExport): Promise<boolean> => {
      if (!onSendToStudio) return false
      const markSent = (sent: 'sent' | 'failed') =>
        setCaptures((prev) => prev.map((row) => (row.key === item.key ? { ...row, sent } : row)))
      try {
        // 转送会关掉当前工作台：导演台先把场景写回画布，与显式关闭同一条路
        if (kind === 'director3d') await pullScene()
        const result = await onSendToStudio(item.artifact, otherStudio)
        if (result && !result.ok) {
          markSent('failed')
          return false
        }
        markSent('sent')
        return true
      } catch {
        markSent('failed')
        return false
      }
    },
    [kind, onSendToStudio, otherStudio, pullScene],
  )
  const sendToOtherStudio = useCallback(async () => {
    if (captures.length === 0 || !onSendToStudio || sending) return
    setSending(true)
    try {
      let done = 0
      const failed: string[] = []
      for (const item of captures) {
        if (await sendOneCapture(item)) done += 1
        else failed.push(item.artifact.file.name)
      }
      if (failed.length === 0) {
        pushNotice({ level: 'info', message: `已把 ${done} 张送进${otherStudioLabel}` })
      } else {
        pushNotice({
          level: 'warn',
          message: `已送进${otherStudioLabel} ${done} 张，${failed.length} 张失败：${failed.join('、')}`,
        })
      }
    } finally {
      setSending(false)
    }
  }, [captures, onSendToStudio, otherStudioLabel, pushNotice, sendOneCapture, sending])
  const sendCaptureToOne = useCallback(
    async (item: CapturedExport) => {
      if (!onSendToStudio || sending) return
      setSending(true)
      try {
        const ok = await sendOneCapture(item)
        pushNotice({
          level: ok ? 'info' : 'warn',
          message: ok
            ? `已把「${item.artifact.file.name}」送进${otherStudioLabel}`
            : `「${item.artifact.file.name}」没能送进${otherStudioLabel}，可重试`,
        })
      } finally {
        setSending(false)
      }
    },
    [onSendToStudio, otherStudioLabel, pushNotice, sendOneCapture, sending],
  )

  /**
   * 视频台的导出流程（真实按钮，走 RPC）：
   * - render：让 FilmCraft 跑 file.exportMedia 渲染，再把字节读回来；
   * - latest：读取编辑器里已经导出到 /exports/ 的最新文件（菜单导出后用它）。
   * 失败保留错误与「重试」，不清空已有回存卡片。
   */
  const runExport = useCallback(
    async (mode: 'render' | 'latest') => {
      const rpc = rpcRef.current
      if (!rpc) return
      setExportError(null)
      setExporting(mode)
      setLastExportMode(mode)
      try {
        if (mode === 'latest' && burnCaptions) {
          pushNotice({
            level: 'warn',
            message: '读取已导出文件只回存现成文件：不会重新烧录字幕；需要烧录请用「导出视频并回存」',
          })
        }
        const result = await rpc.call<unknown>(
          'export',
          mode === 'latest'
            ? { mode: 'latest' }
            : { format: exportFormat, ...(burnCaptions ? { burnCaptions: true } : {}) },
          { timeoutMs: mode === 'latest' ? 60000 : 15 * 60 * 1000 },
        )
        const artifact = toArtifact(result, kind, seedsForImport.map((seed) => seed.sourceAssetId))
        if (!artifact) {
          setExportError('导出结果无法识别（没有拿到文件字节）')
          return
        }
        setHasActivity(true)
        pushCapture(artifact)
        pushNotice({ level: 'info', message: `已取得导出文件：${artifact.file.name}` })
      } catch (err) {
        setExportError(describeError(err))
      } finally {
        setExporting(null)
      }
    },
    [burnCaptions, exportFormat, kind, pushNotice, seedsForImport],
  )

  const reload = useCallback(() => {
    sceneGenerationRef.current += 1
    updateSceneInitializing(kind === 'director3d')
    rpcRef.current?.dispose()
    rpcRef.current = null
    setHello(null)
    setError(null)
    setImported(null)
    setCaptures([])
    // 重新加载会销毁旧 iframe，那条在后台的组装也跟着结束：此时才允许解锁
    setAssemblyUnknown(false)
    // 旧失败原因保留到新一代 scene.apply 成功，不能在结果未知时提前表现得已解锁
    setSceneStale(false)
    setPhase('probing')
    setFrameKey((key) => key + 1)
  }, [kind, updateSceneInitializing])

  const capabilities = hello?.capabilities ?? []
  const canPersist = Boolean(onExported)
  const baseEntryUrl = resource?.entryUrl ?? studioEntryUrl(kind)
  // 视频台：带 `?empty` 跳过内置 demo 工程（否则会带着上游 demo 时间线，编辑目标错位）；
  // 不加 norecover/fresh，让 FilmCraft 恢复上次自动保存的工程与 OPFS 媒体。
  // 3D 导演台：入口绑定在打开那一刻的画布上（页内存档按画布分键），不随当前画布重载
  const sessionEntryUrl = kind === 'film'
    ? withFilmEmptyProject(baseEntryUrl)
    : kind === 'director3d'
      ? withDirectorCanvas(baseEntryUrl, boundCanvasId)
      : baseEntryUrl
  const entryUrl = withRendererFlag(sessionEntryUrl, renderer)
  const loading = phase === 'booting' || phase === 'probing'

  return (
    <div
      data-testid="studio-host"
      data-studio={kind}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 'var(--z-modal, 80)',
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--body-bg, #0d1114)',
        color: 'var(--text-primary, #f5f7fa)',
      }}
    >
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '8px 14px',
          borderBottom: '1px solid var(--border-l1, #ffffff12)',
          background: 'var(--float-bg, #191e22)',
          flexWrap: 'wrap',
        }}
      >
        <strong style={{ fontSize: 14, whiteSpace: 'nowrap' }}>{title ?? pin.displayName}</strong>
        <span style={{ color: 'var(--text-secondary, #b2bbc5)', fontSize: 12, whiteSpace: 'nowrap' }}>
          {pin.product} {hello?.version ?? pin.version}
        </span>
        <div
          style={{
            display: 'flex',
            gap: 6,
            marginLeft: 'auto',
            alignItems: 'center',
            flexWrap: 'wrap',
            justifyContent: 'flex-end',
            rowGap: 6,
            minWidth: 0,
          }}
        >
          {phase === 'ready' && hello?.methods?.includes('export') && (
            <div
              role="group"
              aria-label="导出"
              data-testid="studio-header-group-export"
              style={headerGroupStyle}
            >
              <span style={headerGroupLabelStyle}>导出</span>
              {kind === 'film' && hello?.capabilities?.includes('export.captions') && (
                <label
                  style={{ ...buttonStyle, display: 'inline-flex', alignItems: 'center', gap: 6 }}
                  title="把时间线里的字幕烧进导出的画面；只在「导出视频并回存」时生效，读取已有导出文件不会重新烧录"
                >
                  <input
                    type="checkbox"
                    checked={burnCaptions}
                    disabled={exporting !== null || assembling}
                    onChange={(event) => setBurnCaptions(event.target.checked)}
                    data-testid="studio-burn-captions"
                    aria-label="将字幕烧录到视频"
                  />
                  将字幕烧录到视频
                </label>
              )}
              {kind === 'film' && (
                <Select
                  ariaLabel="导出格式"
                  title="渲染导出的容器：MP4（H.264）或 GIF；GIF 回存为新图片素材"
                  value={exportFormat}
                  onChange={setExportFormat}
                  disabled={exporting !== null || assembling}
                  testId="studio-export-format"
                  style={{ ...buttonStyle, padding: '4px 6px' }}
                  options={[
                    { value: 'h264', label: 'MP4（H.264）' },
                    { value: 'gif', label: 'GIF' },
                  ]}
                />
              )}
              <button
                type="button"
                style={primaryButtonStyle}
                data-testid="studio-export-render"
                disabled={exporting !== null || assembling}
                title="让编辑器把当前时间线渲染成所选格式并读回来回存"
                onClick={() => void runExport('render')}
              >
                {exporting === 'render' ? '导出中…' : '导出视频并回存'}
              </button>
              <button
                type="button"
                style={buttonStyle}
                data-testid="studio-export-latest"
                disabled={exporting !== null || assembling}
                title="读取 /exports/ 目录里最新的导出文件（适合你在编辑器菜单里导出后回存）"
                onClick={() => void runExport('latest')}
              >
                {exporting === 'latest' ? '读取中…' : '读取已导出文件'}
              </button>
            </div>
          )}
          {phase === 'ready' && hello?.methods?.includes('import') && (
            <div
              role="group"
              aria-label="导入"
              data-testid="studio-header-group-import"
              style={headerGroupStyle}
            >
              <span style={headerGroupLabelStyle}>导入</span>
              <label
                style={{ ...buttonStyle, display: 'inline-flex', alignItems: 'center' }}
                title="把本地文件送进工作台（只在本地处理，不上传第三方）"
              >
                导入本地文件
                <input
                  type="file"
                  hidden
                  disabled={assembling}
                  multiple={kind === 'film'}
                  accept={imageOnlyStudio(kind) ? 'image/*' : 'video/*,image/*'}
                  onChange={(event) => {
                    void importLocalFiles(event.target.files)
                    event.target.value = ''
                  }}
                  data-testid="studio-local-import"
                />
              </label>
              <button
                type="button"
                style={buttonStyle}
                disabled={assembling}
                title="从你的素材库里挑已有的图片/视频，直接送进这个工作台"
                onClick={() => setLibraryOpen(true)}
                data-testid="studio-library-import"
              >
                从素材库导入
              </button>
            </div>
          )}
          <div
            role="group"
            aria-label="诊断与环境"
            data-testid="studio-header-group-diagnostics"
            style={headerGroupStyle}
          >
            <span style={headerGroupLabelStyle}>诊断</span>
            <Select
              ariaLabel="界面语言"
              title="编辑器内部菜单/面板/提示的语言；只有你在这里明确选 English 才会是英文"
              value={language}
              onChange={(next) => changeLanguage(next as StudioLanguage)}
              testId="studio-language"
              style={{ ...buttonStyle, padding: '4px 6px' }}
              options={STUDIO_LANGUAGES.map((code) => ({
                value: code,
                label: STUDIO_LANGUAGE_LABELS[code],
              }))}
            />
            <Select
              ariaLabel="渲染后端"
              title={kind === 'director3d'
                ? '自动优先 WebGL2，创建失败回退 CPU 软件；强制 WebGL2 失败时不会伪装 CPU'
                : '默认优先 WebGPU；若界面一直不出来，切到 WebGL2 或 CPU'}
              value={renderer}
              onChange={(next) => {
                const flag = next as RendererFlag
                setRenderer(flag)
                writeRendererPreference(kind, flag)
                reload()
              }}
              testId="studio-renderer"
              style={{ ...buttonStyle, padding: '4px 6px' }}
              options={(Object.keys(RENDERER_LABEL) as RendererFlag[]).map((flag) => ({
                value: flag,
                label: rendererLabel(kind, flag),
              }))}
            />
            <button type="button" onClick={reload} style={{ ...buttonStyle, whiteSpace: 'nowrap' }}>
              重新加载
            </button>
          </div>
          <button
            type="button"
            onClick={requestClose}
            style={{ ...buttonStyle, whiteSpace: 'nowrap' }}
            data-testid="studio-close"
          >
            关闭
          </button>
        </div>
      </header>

      <div style={{ position: 'relative', flex: 1, minHeight: 0, background: '#1b1c1f' }}>
        {phase === 'missing' && (
          <Placeholder
            title={`${pin.displayName}资源未安装`}
            body={resource?.status === 'missing' ? resource.message : missingResourceMessage(kind)}
            hint={
              pin.bundled
                ? `${pin.displayName} ${pin.version} 随应用一起发布，不需要单独安装资源包。`
                : `固定版本：${pin.product} ${pin.version}（${pin.releaseAsset}，sha256 ${pin.releaseSha256.slice(0, 16)}…）`
            }
            onReload={reload}
          />
        )}
        {phase === 'failed' && (
          <Placeholder
            title="工作台启动失败"
            body={error ?? '未知错误'}
            hint="可以点「重新加载」重试；若反复失败，先确认静态资源齐全（studio.html / wasm / app/snippets），再试 WebGL2 或 CPU 兼容渲染。"
            onReload={reload}
          />
        )}
        {(phase === 'booting' || phase === 'ready') && (
          <iframe
            key={frameKey}
            ref={frameRef}
            title={`${pin.displayName}（${pin.product} ${pin.version}）`}
            src={entryUrl}
            onLoad={onFrameLoad}
            allow="fullscreen; clipboard-read; clipboard-write"
            sandbox="allow-scripts allow-same-origin allow-downloads allow-popups allow-modals allow-forms"
            style={{ width: '100%', height: '100%', border: 0, display: 'block' }}
          />
        )}
        {assembling && (
          <div
            data-testid="studio-assembling"
            aria-hidden="true"
            title="正在自动建立时间线，期间不要操作编辑器"
            style={{
              position: 'absolute',
              inset: 0,
              zIndex: 4,
              background: 'transparent',
              cursor: 'progress',
            }}
          />
        )}
        {assemblyUnknown && (
          <div
            data-testid="studio-assembling-unknown"
            role="status"
            style={{
              position: 'absolute',
              top: 12,
              left: '50%',
              transform: 'translateX(-50%)',
              maxWidth: 720,
              padding: '8px 12px',
              borderRadius: 'var(--radius-control, 10px)',
              fontSize: 12,
              lineHeight: 1.6,
              background: 'rgba(0,0,0,0.8)',
              border: '1px solid #d46b08',
              color: 'var(--text-primary, #f5f7fa)',
              zIndex: 6,
            }}
          >
            组装结果未知（宿主等待超时）：已锁定编辑器与导入/导出。请关闭这个工作台后重新打开，再核对时间线。
          </div>
        )}
        {loading && (
          <div
            style={{
              position: 'absolute',
              inset: 'auto 0 0 0',
              padding: '6px 14px',
              fontSize: 12,
              color: 'var(--text-secondary, #b2bbc5)',
              background: 'rgba(0,0,0,0.55)',
              pointerEvents: 'none',
            }}
          >
            {pin.bundled
              ? `正在加载 ${pin.displayName} ${pin.version}…`
              : `正在加载 ${pin.product} ${pin.version}（${formatBytes(pin.installedBytes)} WebAssembly，首次加载较慢）…`}
          </div>
        )}
        {(busy || closing) && (
          <div
            style={{
              position: 'absolute',
              top: 12,
              left: '50%',
              transform: 'translateX(-50%)',
              padding: '6px 14px',
              borderRadius: 'var(--radius-control, 10px)',
              fontSize: 12,
              background: 'rgba(0,0,0,0.72)',
              border: '1px solid var(--border-l2, #ffffff1c)',
              color: 'var(--text-primary, #f5f7fa)',
            }}
          >
            {busy ?? '正在把场景保存回画布…'}
          </div>
        )}
        {sceneLock && (
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="studio-scene-blocked-title"
            data-testid="studio-scene-blocked"
            style={{
              position: 'absolute',
              inset: 0,
              zIndex: 8,
              background: 'rgba(13, 17, 20, 0.82)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 'var(--space-6, 24px)',
            }}
          >
            <div
              style={{
                width: 480,
                maxWidth: '100%',
                padding: 'var(--space-5, 20px)',
                borderRadius: 'var(--radius-node, 12px)',
                background: 'var(--float-bg, #191e22)',
                border: '1px solid var(--border-l2, #ffffff1c)',
                fontSize: 13,
                lineHeight: 1.7,
              }}
            >
              <div id="studio-scene-blocked-title" style={{ fontWeight: 600, marginBottom: 8 }}>
                3D 导演台已暂停
              </div>
              <div style={{ color: 'var(--text-secondary, #b2bbc5)', overflowWrap: 'anywhere' }}>{sceneLock}</div>
              <div style={{ color: 'var(--text-tertiary, #89949f)', marginTop: 8 }}>
                暂停期间不能编辑或导出，也不会把场景写回画布；画布里原有的数据没有被改动。
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 16, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                {sceneBlock?.canDiscard && (
                  <button
                    type="button"
                    style={buttonStyle}
                    onClick={discardStoredScene}
                    data-testid="studio-scene-discard"
                  >
                    放弃画布里的原场景，用当前画面继续
                  </button>
                )}
                {!sceneStale && !sceneStaleNow && (
                  <button
                    type="button"
                    style={primaryButtonStyle}
                    onClick={reload}
                    data-testid="studio-scene-reload"
                  >
                    重新加载
                  </button>
                )}
                <button type="button" style={buttonStyle} onClick={() => onClose()}>
                  关闭工作台
                </button>
              </div>
            </div>
          </div>
        )}
        {slowBoot && phase !== 'ready' && (
          <div
            data-testid="studio-slow-boot"
            style={{
              position: 'absolute',
              top: 12,
              left: '50%',
              transform: 'translateX(-50%)',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              maxWidth: 720,
              padding: '8px 12px',
              borderRadius: 'var(--radius-control, 10px)',
              background: 'rgba(0,0,0,0.82)',
              border: '1px solid var(--warning, #f59e0b)',
              color: 'var(--text-primary, #f5f7fa)',
              fontSize: 12,
              lineHeight: 1.6,
              zIndex: 5,
            }}
          >
            <span>
              {pin.product} 25 秒还没出界面。可以先重载，或用上游支持的兼容渲染参数再试一次：
            </span>
            <button
              type="button"
              style={primaryButtonStyle}
              data-testid="studio-try-webgl"
              onClick={() => {
                setRenderer('webgl')
                writeRendererPreference(kind, 'webgl')
                reload()
              }}
            >
              WebGL2
            </button>
            <button
              type="button"
              style={primaryButtonStyle}
              data-testid="studio-try-cpu"
              onClick={() => {
                setRenderer('cpu')
                writeRendererPreference(kind, 'cpu')
                reload()
              }}
            >
              CPU
            </button>
            <button type="button" style={buttonStyle} onClick={reload}>
              重试
            </button>
          </div>
        )}
        {exportError && (
          <div
            data-testid="studio-export-error"
            style={{
              position: 'absolute',
              top: 12,
              right: 16,
              maxWidth: 420,
              padding: '8px 12px',
              borderRadius: 'var(--radius-control, 10px)',
              background: 'rgba(0,0,0,0.85)',
              border: '1px solid var(--danger, #ef4444)',
              color: 'var(--text-primary, #f5f7fa)',
              fontSize: 12,
              lineHeight: 1.6,
              zIndex: 6,
            }}
          >
            <div>导出没有成功：{exportError}</div>
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <button
                type="button"
                style={primaryButtonStyle}
                data-testid="studio-export-retry"
                disabled={exporting !== null}
                onClick={() => void runExport(lastExportMode)}
              >
                重试
              </button>
              <button type="button" style={buttonStyle} onClick={() => setExportError(null)}>
                关闭提示
              </button>
            </div>
          </div>
        )}
        {captured && (
          <div
            data-testid="studio-capture"
            style={{
              position: 'absolute',
              right: 16,
              bottom: 16,
              width: 'min(360px, calc(100vw - var(--space-8, 32px)))',
              maxHeight: 'calc(100% - var(--space-8, 32px))',
              overflowY: 'auto',
              padding: 14,
              borderRadius: 'var(--radius-node, 12px)',
              background: 'var(--float-bg, #191e22)',
              border: '1px solid var(--border-l2, #ffffff1c)',
              boxShadow: '0 12px var(--space-8, 32px) rgba(0,0,0,0.45)',
              fontSize: 12,
              lineHeight: 1.6,
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: 4 }}>
              {captureTally.total > 1
                ? `编辑器导出了 ${captureTally.total} 个文件`
                : '编辑器导出了一个文件'}
            </div>
            {captureTally.total > 1 ? (
              // 多张：一张一行，各自的落库状态写在各自行上——不让任何一张悄悄消失
              <div data-testid="studio-capture-list" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {captures.map((item) => (
                  <div key={item.key} className="studio-capture-row">
                    <StudioCapturePreview file={item.artifact.file} compact />
                    <div className="studio-capture-row-info">
                      {item.artifact.file.name} · {formatBytes(item.artifact.file.blob.size)}
                      {item.saved === 'saved' && (
                        <span style={{ color: 'var(--success, #22c55e)' }}>
                          {' '}· 已回存
                        </span>
                      )}
                      {item.saved === 'saving' && <span style={{ color: 'var(--text-tertiary, #89949f)' }}> · 回存中…</span>}
                      {item.saved === 'failed' && (
                        <span style={{ color: 'var(--danger, #ef4444)' }}>
                          {' '}· 回存失败：{item.outcome?.message ?? '未知原因'}
                        </span>
                      )}
                      {item.sent === 'sent' && <span style={{ color: 'var(--success, #22c55e)' }}> · 已送进{otherStudioLabel}</span>}
                      {item.sent === 'failed' && <span style={{ color: 'var(--danger, #ef4444)' }}> · 没送成功</span>}
                      {onSendToStudio && (
                        <button
                          type="button"
                          style={{ ...buttonStyle, marginLeft: 6, padding: '0 6px', fontSize: 11 }}
                          disabled={sending}
                          onClick={() => void sendCaptureToOne(item)}
                          data-testid="studio-send-one"
                        >
                          单独送
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <>
                <StudioCapturePreview file={captured.artifact.file} />
                <div style={{ color: 'var(--text-secondary, #b2bbc5)', overflowWrap: 'anywhere' }}>
                  {captured.artifact.file.name} · {formatBytes(captured.artifact.file.blob.size)} ·{' '}
                  {captured.artifact.format.toUpperCase()}
                </div>
              </>
            )}
            {captureTally.total > 1 && (
              <div style={{ marginTop: 6, color: 'var(--text-tertiary, #89949f)' }}>
                已回存 {captureTally.saved} / {captureTally.total} 张
                {captureTally.failed > 0 ? `，失败 ${captureTally.failed} 张（可再点一次重试）` : ''}
              </div>
            )}
            {captureTally.total === 1 && captured.saved === 'saved' && (
              <div style={{ color: 'var(--success, #22c55e)', marginTop: 6 }}>
                已回存为新素材
              </div>
            )}
            {captureTally.total === 1 && captured.saved === 'failed' && (
              <div style={{ color: 'var(--danger, #ef4444)', marginTop: 6 }}>
                回存失败：{captured.outcome?.message ?? '未知原因'}；原素材未受影响
              </div>
            )}
            {canPersist || onSendToStudio ? (
              <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                {canPersist && (
                  <button
                    type="button"
                    style={primaryButtonStyle}
                    disabled={captureTally.saving || captureTally.pending === 0}
                    onClick={saveExport}
                    data-testid="studio-save-export"
                  >
                    {captureTally.total > 1
                      ? captureTally.saving
                        ? '回存中…'
                        : captureTally.pending === 0
                          ? `已回存 ${captureTally.saved} 张`
                          : `回存 ${captureTally.pending} 张`
                      : captured.saved === 'saving'
                        ? '回存中…'
                        : captured.saved === 'saved'
                          ? '已回存'
                          : '回存为画布素材'}
                  </button>
                )}
                {onSendToStudio && (
                  <button
                    type="button"
                    style={buttonStyle}
                    disabled={sending}
                    onClick={sendToOtherStudio}
                    data-testid="studio-send-to-other"
                    title={`把当前导出文件直接送进${otherStudio === 'photo' ? '图片台' : '视频台'}`}
                  >
                    {sending
                      ? '转送中…'
                      : captureTally.total > 1
                        ? `全部送进${otherStudioLabel}（${captureTally.total} 张）`
                        : `送进${otherStudioLabel}`}
                  </button>
                )}
                <button
                  type="button"
                  style={buttonStyle}
                  onClick={() => {
                    // 忽略只是把卡片收起来：已经回存进画布的节点/素材不回收（那是用户的东西），
                    // 没回存的就是真的不存了，所以先把没存的张数说清楚再收。
                    const dropped = captureTally.pending
                    setCaptures([])
                    if (dropped > 0 && captureTally.saved > 0) {
                      pushNotice({
                        level: 'warn',
                        message: `已保留回存完成的 ${captureTally.saved} 张，另外 ${dropped} 张没有保存（文件仍在编辑器里，可直接下载）`,
                      })
                    }
                  }}
                >
                  忽略
                </button>
              </div>
            ) : (
              <div style={{ color: 'var(--text-tertiary, #89949f)', marginTop: 8 }}>
                外层没有提供回存回调，文件已由编辑器自行下载。
              </div>
            )}
          </div>
        )}
        {notices.length > 0 && (
          <div
            style={{
              position: 'absolute',
              left: 16,
              bottom: 16,
              maxWidth: 520,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              pointerEvents: 'none',
            }}
          >
            {notices.map((notice, index) => (
              <div
                key={`${index}-${notice.message.slice(0, 12)}`}
                style={{
                  fontSize: 12,
                  padding: '6px 10px',
                  borderRadius: 'var(--radius-control, 10px)',
                  background: 'rgba(0,0,0,0.7)',
                  border: `1px solid ${
                    notice.level === 'error'
                      ? 'var(--danger, #ef4444)'
                      : notice.level === 'warn'
                        ? 'var(--warning, #f59e0b)'
                        : 'var(--border-l2, #ffffff1c)'
                  }`,
                  color: 'var(--text-primary, #f5f7fa)',
                }}
              >
                {notice.message}
              </div>
            ))}
          </div>
        )}
      </div>

      <footer
        data-testid="studio-footer"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          flexWrap: 'wrap',
          padding: '6px 14px',
          borderTop: '1px solid var(--border-l1, #ffffff12)',
          background: 'var(--float-bg, #191e22)',
          fontSize: 12,
          color: 'var(--text-secondary, #b2bbc5)',
        }}
      >
        <span style={{ color: 'var(--text-primary, #f5f7fa)' }}>
          本地编辑，不扣模型积分；导出后回存到画布，关闭前保存
        </span>
        <button
          type="button"
          onClick={() => setInfoOpen((open) => !open)}
          style={{
            marginLeft: 'auto',
            border: 'none',
            background: 'transparent',
            color: 'var(--brand, #04caf6)',
            fontSize: 12,
            cursor: 'pointer',
            padding: 0,
            textDecoration: 'underline',
            whiteSpace: 'nowrap',
          }}
          data-testid="studio-info-toggle"
          aria-expanded={infoOpen}
        >
          使用说明与许可
        </button>
      </footer>

      {infoOpen && (
        <div
          data-testid="studio-info"
          style={{
            position: 'absolute',
            right: 12,
            bottom: 56,
            width: 380,
            maxWidth: '92vw',
            maxHeight: '68vh',
            overflowY: 'auto',
            padding: 14,
            borderRadius: 'var(--radius-node, 12px)',
            background: 'var(--float-bg, #191e22)',
            border: '1px solid var(--border-l2, #ffffff1c)',
            boxShadow: '0 16px 40px rgba(0,0,0,0.5)',
            fontSize: 12,
            lineHeight: 1.7,
            zIndex: 68,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <strong style={{ fontSize: 13 }}>使用说明与许可</strong>
            <button
              type="button"
              onClick={() => setInfoOpen(false)}
              style={{ ...buttonStyle, marginLeft: 'auto' }}
              data-testid="studio-info-close"
            >
              收起
            </button>
          </div>

          <div style={{ color: 'var(--text-tertiary, #89949f)', marginBottom: 4 }}>当前版本真实可用的能力</div>
          <ul style={{ margin: 0, paddingLeft: 16, color: 'var(--text-secondary, #b2bbc5)' }}>
            {capabilityRows(capabilities, phase).map((row) => (
              <li key={row.label} style={{ color: row.on ? 'var(--text-secondary, #b2bbc5)' : 'var(--text-tertiary, #89949f)' }}>
                {row.on ? '✓' : '—'} {row.label}
                <span style={{ color: 'var(--text-tertiary, #89949f)' }}>（{row.hint}）</span>
              </li>
            ))}
          </ul>

          <div style={{ color: 'var(--text-tertiary, #89949f)', margin: '10px 0 4px' }}>上游与许可</div>
          <div style={{ color: 'var(--text-secondary, #b2bbc5)', wordBreak: 'break-word' }}>
            {pin.product} {hello?.version ?? pin.version} · 许可 {pin.license}
          </div>
          {pin.bundled && (
            <div style={{ color: 'var(--text-tertiary, #89949f)', marginTop: 4 }}>
              {pin.upstream} · 无发行包、无 sha256：源码在本仓库内，与宿主一起构建发布。
            </div>
          )}
          {/* 开源项目信息集中放这里：内置编辑器的启动页里不再保留这些入口 */}
          <ul
            data-testid="studio-info-links"
            style={{
              margin: '6px 0 0',
              paddingLeft: 16,
              color: 'var(--text-secondary, #b2bbc5)',
              display: pin.bundled ? 'none' : undefined,
            }}
          >
            {[
              { label: '项目官网', href: pin.website, text: pin.website.replace(/^https?:\/\//, '') },
              { label: '源码仓库', href: `https://github.com/${pin.upstream}`, text: `github.com/${pin.upstream}` },
              { label: '使用文档', href: pin.docs, text: 'Web 版文档' },
              { label: '问题反馈', href: pin.issues, text: 'issues' },
            ].map((link) => (
              <li key={link.label}>
                {link.label}{' '}
                <a
                  href={link.href}
                  target="_blank"
                  rel="noreferrer noopener"
                  style={{ color: 'var(--brand, #04caf6)' }}
                >
                  {link.text}
                </a>
              </li>
            ))}
          </ul>
          <div style={{ color: 'var(--text-secondary, #b2bbc5)', marginTop: 4 }}>
            {pin.bundled
              ? '内嵌方式：本仓库自建页面 + three.js（随应用发布）+ 本项目桥接脚本'
              : '内嵌方式：官方 WebAssembly 静态发行包（原样）+ 本项目桥接脚本'}
          </div>

          <div style={{ color: 'var(--text-tertiary, #89949f)', margin: '10px 0 4px' }}>上游已知限制</div>
          <ul style={{ margin: 0, paddingLeft: 16, color: 'var(--text-secondary, #b2bbc5)' }}>
            {(hello?.limitations?.length ? hello.limitations : pin.limitations).map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>

          <div style={{ color: 'var(--text-tertiary, #89949f)', margin: '10px 0 4px' }}>运行信息</div>
          <div style={{ color: 'var(--text-secondary, #b2bbc5)' }}>
            渲染后端：{rendererLabel(kind, renderer)}
            {originNote ? (
              <>
                <br />
                <span style={{ color: 'var(--warning, #f59e0b)' }}>{originNote}</span>
              </>
            ) : null}
          </div>
        </div>
      )}

      {confirmClose && (
        <div
          role="dialog"
          aria-modal="true"
          style={{
            position: 'absolute',
            inset: 0,
            background: 'rgba(0,0,0,0.6)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 'var(--z-modal, 80)',
          }}
        >
          <div
            style={{
              width: 420,
              padding: 'var(--space-5, 20px)',
              borderRadius: 'var(--radius-node, 12px)',
              background: 'var(--surface-raised, #20262b)',
              border: '1px solid var(--border-l2, #ffffff1c)',
              fontSize: 13,
              lineHeight: 1.7,
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: 8 }}>确认关闭{pin.displayName}？</div>
            <div style={{ color: 'var(--text-secondary, #b2bbc5)' }} data-testid="studio-close-warning">
              {(() => {
                const total = captureTally.total
                const savedCount = captureTally.saved
                const pendingCount = total - savedCount
                if (pendingCount > 0 && savedCount === 0) {
                  return `这批 ${total} 张导出还一张都没回存：直接关闭，这 ${total} 张都不会保存到画布（文件仍在编辑器里，可以从编辑器自己下载）。`
                }
                if (pendingCount > 0) {
                  const failedNote =
                    captureTally.failed > 0
                      ? `（其中 ${captureTally.failed} 张回存失败，可以点「继续编辑」再试一次）`
                      : ''
                  return `已回存 ${savedCount} 张，还有 ${pendingCount} 张没回存：直接关闭，这 ${pendingCount} 张不会保存到画布。${failedNote}`
                }
                return '编辑器内部的改动不会自动保存到画布。请先在编辑器里导出或保存需要的结果，再关闭。本提示不读取编辑器的未保存状态，只做通用提醒。'
              })()}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button type="button" style={buttonStyle} onClick={() => setConfirmClose(false)}>
                继续编辑
              </button>
              <button
                type="button"
                style={dangerButtonStyle}
                onClick={() => {
                  setConfirmClose(false)
                  void closeAfterSave()
                }}
                data-testid="studio-confirm-close"
              >
                仍然关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {libraryOpen && (
        <StudioLibraryPicker
          kind={kind}
          onConfirm={importFromLibrary}
          onClose={() => setLibraryOpen(false)}
        />
      )}
    </div>
  )
}

/** 说明面板里的能力清单：纯文本列表，刻意不做成按钮样式。 */
function capabilityRows(
  capabilities: StudioCapability[],
  phase: Phase,
): { label: string; on: boolean; hint: string }[] {
  return (Object.keys(CAPABILITY_LABEL) as StudioCapability[]).map((capability) => {
    const on = phase === 'ready' && capabilities.includes(capability)
    return {
      label: CAPABILITY_LABEL[capability],
      on,
      hint: phase === 'ready' ? (on ? '可用' : '本发行版不提供') : '握手完成后显示',
    }
  })
}

function Placeholder({
  title,
  body,
  hint,
  onReload,
}: {
  title: string
  body: string
  hint?: string
  onReload: () => void
}) {
  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 'var(--space-6, 24px)',
      }}
    >
      <div style={{ maxWidth: 620, lineHeight: 1.8 }}>
        <div style={{ fontSize: 'var(--fs-dialog-title, 18px)', fontWeight: 600, marginBottom: 8 }}>{title}</div>
        <div style={{ color: 'var(--text-secondary, #b2bbc5)', fontSize: 13 }}>{body}</div>
        {hint && <div style={{ color: 'var(--text-tertiary, #89949f)', fontSize: 12, marginTop: 8 }}>{hint}</div>}
        <div style={{ marginTop: 16, display: 'flex', gap: 8 }}>
          <button type="button" style={primaryButtonStyle} onClick={onReload}>
            重新加载
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * `shot.get` 回读与送入的上下文不一致时，指出是哪个字段。
 * 用户需要知道是页面改写了意图、还是参考身份被换了顺序，而不是一句"载入失败"。
 */
function describeShotMismatch(expected: unknown, actual: unknown): string {
  const got = parseDirectorShotContext(actual)
  if (!got.ok) {
    return `shot.get 没有返回可识别的镜头上下文（${got.message}；当前机位可能没有绑定分镜）`
  }
  const wanted = parseDirectorShotContext(expected)
  if (!wanted.ok) return 'shot.get 回读的镜头上下文与送入的不一致'
  // 逐字段替换后再整体比较：只有该字段相同，替换后的上下文才与送入的相等
  const differs = ([
    'shotId', 'groupId', 'title', 'intent', 'videoPrompt', 'imageAssetId', 'referenceAssetIds',
  ] as const).filter((field) => !sameDirectorShotContext(
    { ...wanted.context, [field]: got.context[field] },
    wanted.context,
  ))
  return `shot.get 回读的镜头上下文与送入的不一致（${differs.join('、')}）`
}

function toArtifact(
  payload: unknown,
  kind: StudioHostProps['kind'],
  sourceAssetIds: (string | undefined)[],
  shotContext?: DirectorShotContext,
): StudioExportArtifact | null {
  if (!payload || typeof payload !== 'object') return null
  const raw = payload as { file?: { blob?: unknown; name?: unknown; type?: unknown }; shot?: unknown }
  const file = raw.file
  if (!file || !isBlobLike(file.blob)) return null
  if (file.blob.size <= 0 || file.blob.size > MAX_STUDIO_FILE_BYTES) return null
  if (estimateMessageBytes(file.blob) > MAX_STUDIO_FILE_BYTES) return null
  // shot 来自 iframe，是不可信输入：走宿主与 iframe 共用的校验口径（素材 UUID、去重、上限）。
  // 不合法就拒绝整张导出，而不是丢掉元数据后建一个来历不明的节点。
  const shot = raw.shot === undefined ? undefined : parseShotExportMetadata(raw.shot)
  if (raw.shot !== undefined && !shot) return null
  const name = typeof file.name === 'string' && file.name ? file.name : `studio-export.${formatOf({ type: String(file.type ?? ''), name: String(file.name ?? '') })}`
  const type = normalizeMime(typeof file.type === 'string' ? file.type : file.blob.type)
  const sources = sourceAssetIds.filter((id): id is string => Boolean(id))
  if (shotContext?.imageAssetId && !sources.includes(shotContext.imageAssetId)) sources.push(shotContext.imageAssetId)
  return {
    file: { blob: file.blob, name, type: type || file.blob.type || 'application/octet-stream' },
    studio: kind,
    format: formatOf({ type, name }),
    sourceAssetIds: sources,
    note: `${kind}:export-captured`,
    ...(shot ? { shot } : {}),
  }
}

function describeError(error: unknown): string {
  if (error instanceof StudioRpcError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}

const buttonStyle: CSSProperties = {
  fontSize: 12,
  padding: '4px 10px',
  borderRadius: 'var(--radius-button, 10px)',
  border: '1px solid var(--border-l2, #ffffff1c)',
  background: 'transparent',
  color: 'var(--text-primary, #f5f7fa)',
  cursor: 'pointer',
}

const primaryButtonStyle: CSSProperties = {
  ...buttonStyle,
  background: 'var(--brand, #04caf6)',
  borderColor: 'var(--brand, #04caf6)',
  color: 'var(--on-brand, #000000)',
  fontWeight: 600,
}

const dangerButtonStyle: CSSProperties = {
  ...buttonStyle,
  borderColor: 'var(--danger, #ef4444)',
  color: 'var(--danger, #ef4444)',
  fontWeight: 600,
}

const headerGroupStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  flexWrap: 'wrap',
  padding: '2px 6px',
  borderRadius: 'var(--radius-control, 10px)',
  border: '1px solid var(--border-l1, #ffffff12)',
  background: 'var(--surface-raised, #20262b)',
}

const headerGroupLabelStyle: CSSProperties = {
  fontSize: 11,
  color: 'var(--text-tertiary, #89949f)',
  padding: '0 2px',
  userSelect: 'none',
  whiteSpace: 'nowrap',
}
