import { useCallback, useEffect, useRef, useState } from 'react'

import { ApiError, getCanvas, refreshBalances } from '@/api/client'
import { VideoAssemblyDialog } from '@/canvas/assembly/VideoAssemblyDialog'
import { Dock } from '@/canvas/Dock'
import { GuidedTemplateDialog } from '@/canvas/guided/GuidedTemplateDialog'
import type { GuidedTemplateId } from '@/canvas/guided/templateSpecs'
import DramaPresetDialog from '@/canvas/preset/DramaPresetDialog'
import SnapshotDialog from '@/canvas/snapshot/SnapshotDialog'
import { StoryboardDialog } from '@/canvas/storyboard/StoryboardDialog'
import { StoryboardTableDialog } from '@/canvas/storyboard-table/StoryboardTableDialog'
import { CaseLibraryDialog } from '@/canvas/case-library/CaseLibraryDialog'
import { MediaLibraryDialog } from '@/canvas/media-library/MediaLibraryDialog'
import { SkillLibraryDialog } from '@/canvas/skill-library/SkillLibraryDialog'
import { Canvas } from '@/canvas/Canvas'
import { SidePanel } from '@/canvas/SidePanel'
import { TopBar } from '@/canvas/TopBar'
import { Toolbar } from '@/canvas/Toolbar'
import { NoticeBanner } from '@/components/NoticeBanner'
import { Onboarding } from '@/onboarding/Onboarding'
import { NodeGuide } from '@/onboarding/NodeGuide'
import { hasSeenOnboarding } from '@/onboarding/steps'
import { useAppConfig } from '@/store/appConfig'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'
import { describeConflictBackup, shouldWarnBeforeUnload } from '@/store/saveState'
import { StudioSessionHost } from '@/studios/StudioSessionHost'
import { ErrorDrawer } from '@/task/ErrorDrawer'
import { ToastStack } from '@/task/ToastStack'

const AUTO_SAVE_MS = 1200
const DRAFT_MS = 600

function stamp(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function CanvasPersistence({ canvasId }: { canvasId: string | null }) {
  const nodes = useCanvasStore((s) => s.nodes)
  const edges = useCanvasStore((s) => s.edges)
  const dirty = useCanvasStore((s) => s.dirty)
  const viewport = useCanvasStore((s) => s.viewport)
  const groups = useCanvasStore((s) => s.groups)
  const saveTimer = useRef<number | null>(null)

  // 自动保存（1.2 秒防抖）
  useEffect(() => {
    if (!canvasId || !dirty) return
    if (saveTimer.current) window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => {
      const current = useCanvasStore.getState()
      // 冲突期间不能自动保存：那会用本地内容反复顶掉服务器上的新版本
      if (current.saveStatus === 'conflict') return
      void current.save()
    }, AUTO_SAVE_MS)
    return () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current)
    }
  }, [canvasId, dirty, nodes, edges, viewport, groups])

  // 本机草稿：编辑后 0.6 秒写一份，作为保存失败/崩溃/关窗时的最后一道防线。
  // 只在有未保存内容时写：保存干净时写草稿，下次打开会弹出一个假的"未同步草稿"。
  useEffect(() => {
    if (!canvasId || !dirty) return
    const timer = window.setTimeout(() => {
      useCanvasStore.getState().writeDraftNow()
    }, DRAFT_MS)
    return () => window.clearTimeout(timer)
  }, [canvasId, nodes, edges, groups, viewport, dirty])

  return null
}

export default function CanvasPage({
  onLogout,
  onOpenTasks,
  interactionEnabled = true,
}: {
  onLogout: () => void
  /** 任务中心入口（由登录后的 App 挂载共用弹窗） */
  onOpenTasks?: () => void
  interactionEnabled?: boolean
}) {
  const canvasId = useProjectStore((s) => s.canvasId)
  const [loadError, setLoadError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const dirty = useCanvasStore((s) => s.dirty)
  const saveStatus = useCanvasStore((s) => s.saveStatus)
  const saveError = useCanvasStore((s) => s.saveError)
  const conflict = useCanvasStore((s) => s.conflict)
  const conflictBackup = useCanvasStore((s) => s.conflictBackup)
  const conflictResolution = useCanvasStore((s) => s.conflictResolution)
  const draftOffer = useCanvasStore((s) => s.draftOffer)
  const draftStatus = useCanvasStore((s) => s.draftStatus)
  const draftError = useCanvasStore((s) => s.draftError)
  const loadFromServer = useCanvasStore((s) => s.loadFromServer)
  const setBalances = useCanvasStore((s) => s.setBalances)
  /** 已消费过的预取画布 requestId：StrictMode 的 effect 重入也不会重复装载 */
  const consumedPrepared = useRef<number | null>(null)

  const [tourOpen, setTourOpen] = useState(false)
  /** 引导模板弹窗：非空表示打开，origin 是插入落点（点击入口时算好） */
  const [guided, setGuided] = useState<{ origin: { x: number; y: number }; templateId: GuidedTemplateId } | null>(null)
  const [preset, setPreset] = useState(false)
  const [snapshot, setSnapshot] = useState(false)
  /** 分镜创作向导：与模板窗口互斥，切画布（卸载）立即关闭 */
  const [storyboard, setStoryboard] = useState<{ origin: { x: number; y: number } } | null>(null)
  /** 分镜成片：把已就绪视频按顺序送进剪辑台；同样与另外两个窗口互斥 */
  const [assembly, setAssembly] = useState(false)
  /** 分镜表：集中查看/编辑各镜头的提示词；与上面三个窗口互斥 */
  const [table, setTable] = useState(false)
  /** 素材中心：自己的图片/音频/视频分页检索与批量加入画布；与另外四个窗口互斥 */
  const [library, setLibrary] = useState(false)
  /** 技能库：参考包里的技能模板检索与插入；与另外六个窗口互斥 */
  const [skillLibrary, setSkillLibrary] = useState(false)
  /** 案例库：参考包里的成片案例检索与转提示词；与另外六个窗口互斥 */
  const [caseLibrary, setCaseLibrary] = useState(false)
  const loadConfig = useAppConfig((s) => s.load)
  const cfgLoaded = useAppConfig((s) => s.loaded)

  useEffect(() => {
    void loadConfig()
  }, [loadConfig])

  // 切画布立即关闭引导弹窗：不能等新画布 loadFromServer，否则加载窗口内
  // 插入会把节点落到已经离开的旧图上。
  useEffect(() => {
    setGuided((current) => (current ? null : current))
    setStoryboard((current) => (current ? null : current))
    setAssembly((current) => (current ? false : current))
    setTable((current) => (current ? false : current))
    setLibrary((current) => (current ? false : current))
    setSkillLibrary((current) => (current ? false : current))
    setCaseLibrary((current) => (current ? false : current))
  }, [canvasId])

  /** 五个窗口互斥：同一时刻只留一个，避免两批节点同时插入/两批素材同时上台 */
  const openGuided = useCallback((origin: { x: number; y: number }, templateId: GuidedTemplateId = 'product-photo') => {
    setStoryboard(null)
    setAssembly(false)
    setTable(false)
    setLibrary(false)
    setSkillLibrary(false)
    setCaseLibrary(false)
    setGuided({ origin, templateId })
  }, [])

  const openStoryboard = useCallback((origin: { x: number; y: number }) => {
    setGuided(null)
    setAssembly(false)
    setTable(false)
    setLibrary(false)
    setSkillLibrary(false)
    setCaseLibrary(false)
    setStoryboard({ origin })
  }, [])

  const openAssembly = useCallback(() => {
    setGuided(null)
    setStoryboard(null)
    setTable(false)
    setLibrary(false)
    setSkillLibrary(false)
    setCaseLibrary(false)
    setAssembly(true)
  }, [])

  const openTable = useCallback(() => {
    setGuided(null)
    setStoryboard(null)
    setAssembly(false)
    setLibrary(false)
    setSkillLibrary(false)
    setCaseLibrary(false)
    setTable(true)
  }, [])

  /** 素材中心：从顶栏打开，落点由 store 自己算（旧图最右侧 80px 之后），不需要点击坐标 */
  const openLibrary = useCallback(() => {
    setGuided(null)
    setStoryboard(null)
    setAssembly(false)
    setTable(false)
    setSkillLibrary(false)
    setCaseLibrary(false)
    setLibrary(true)
  }, [])

  /** 技能库：静态目录，不需要点选坐标；插入落点由窗口自己按视口算 */
  const openSkillLibrary = useCallback(() => {
    setGuided(null)
    setStoryboard(null)
    setAssembly(false)
    setTable(false)
    setLibrary(false)
    setCaseLibrary(false)
    setSkillLibrary(true)
  }, [])

  /** 案例库：同上，与技能库互斥，避免两批节点同时插入 */
  const openCaseLibrary = useCallback(() => {
    setGuided(null)
    setStoryboard(null)
    setAssembly(false)
    setTable(false)
    setLibrary(false)
    setSkillLibrary(false)
    setCaseLibrary(true)
  }, [])

  /**
   * 分镜表的"定位回画布"：复用既有的节点焦点通道（一次性焦点 + fitView），
   * 不新造一套视口逻辑，也不改全局快捷键。定位完就收起窗口，让画布露出来。
   */
  const revealNode = useCallback((nodeId: string) => {
    const loadedCanvasId = useCanvasStore.getState().canvasId
    const nav = useProjectStore.getState()
    if (loadedCanvasId && nav.projectId && nav.canvasId === loadedCanvasId) {
      void nav.openTaskTarget(nav.projectId, loadedCanvasId, nodeId)
    } else if (loadedCanvasId) {
      // 没有完整的项目上下文（异常态）：至少把节点选中，别什么都不做
      useCanvasStore.getState().selectNodes([nodeId])
    }
    setTable(false)
  }, [])

  // 首次进入且画布已有内容后再引导（避免空画布没有 target 可指）
  useEffect(() => {
    if (!cfgLoaded || hasSeenOnboarding()) return
    const timer = window.setTimeout(() => setTourOpen(true), 1200)
    return () => window.clearTimeout(timer)
  }, [cfgLoaded])

  useEffect(() => {
    // 进画布第一件事就是拉双钱包：付费 + 免费额度（窗口/发放时刻也要拿到）
    // 走统一的受保护刷新：旧响应/换号/换服务器都会被丢弃，避免覆盖终态余额
    void refreshBalances().then((snap) => {
      if (snap) setBalances(snap.credits, snap.freeCredits, snap.freeWallet)
    })
  }, [setBalances])

  // 画布切换 / 首次进入 / 手动重载时加载
  useEffect(() => {
    if (!canvasId) return
    // 任务中心定位：直接用预取内容装载，**不再 GET**。
    // 第二次 GET 一旦 404，既会把用户带去别的画布，也白跑一次网络。
    // 消费记录放在 ref 上，StrictMode 把 effect 跑两次同样不会发请求。
    const prepared = useProjectStore.getState().preparedCanvas
    if (prepared && prepared.canvasId !== canvasId) {
      // 预取指向另一张画布：已经过期，别让它下次误命中
      useProjectStore.getState().clearPreparedCanvas(prepared.requestId)
    }
    if (prepared && prepared.canvasId === canvasId) {
      if (consumedPrepared.current !== prepared.requestId) {
        consumedPrepared.current = prepared.requestId
        setLoadError('')
        // state=null 是任务定位的显式 handoff：内容已在本地，不 GET、也不覆盖
        if (prepared.state) loadFromServer(prepared.state)
      }
      return
    }
    // 普通导航（启动/打开项目/切画布）一律按原路径重新拉取：
    // 服务器可能在别处被改过，只有任务定位才允许"保留本地内容不 GET"。
    let alive = true
    setLoadError('')
    getCanvas(canvasId)
      .then((state) => {
        if (alive) loadFromServer(state)
      })
      .catch((err) => {
        if (!alive) return
        // 当前画布已被别处删除：同步列表并切到仍然存在的那块
        if (err instanceof ApiError && err.status === 404) {
          void useProjectStore.getState().refreshCanvases()
          return
        }
        setLoadError(err instanceof Error ? err.message : '画布加载失败')
      })
    return () => {
      alive = false
    }
  }, [canvasId, loadFromServer, reloadKey])

  // 离开画布（切换或卸载）时：先留下本机草稿，再立刻落盘，不等防抖
  useEffect(() => {
    if (!canvasId) return
    return () => {
      const state = useCanvasStore.getState()
      if (!state.dirty) return
      state.writeDraftNow()
      void state.save()
    }
  }, [canvasId])

  // 关窗/刷新前的提醒。Electron 需要在主进程额外拦一次 will-prevent-unload，
  // 这里的渲染进程侧只负责把"有未保存内容"表达出来。
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      const state = useCanvasStore.getState()
      if (!shouldWarnBeforeUnload({ dirty: state.dirty, saveStatus: state.saveStatus })) return
      // 关窗时立刻同步写草稿：600ms 的防抖定时器可能等不到，不能把最后一段编辑丢掉
      if (state.dirty) state.writeDraftNow()
      event.preventDefault()
      // 旧浏览器要求设置 returnValue 才会弹确认框
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  const downloadBackup = useCallback(() => {
    const backup = useCanvasStore.getState().conflictBackup
    if (!backup) return
    try {
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `画布备份-${backup.canvasId}-${new Date(backup.savedAt)
        .toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch {
      /* 下载失败不影响编辑，草稿仍然在本机 */
    }
  }, [])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <CanvasPersistence canvasId={canvasId} />
      <TopBar
        onLogout={onLogout}
        onOpenTasks={onOpenTasks}
        interactionEnabled={interactionEnabled}
        onOpenStoryboardTable={openTable}
        onOpenMediaLibrary={openLibrary}
        onOpenSkillLibrary={openSkillLibrary}
        onOpenCaseLibrary={openCaseLibrary}
        onOpenSnapshots={() => setSnapshot(true)}
      />
      <NoticeBanner />
      {/*
       * overflow: hidden 让收起侧栏的滑出动画在视口右缘被裁住。
       * 否则 transform 出去的面板仍会撑大文档的横向可滚动宽度，
       * 焦点/脚本一滚就把整页连同顶栏一起推偏（左侧菜单被切掉）。
       */}
      <div style={{ flex: 1, display: 'flex', minHeight: 0, position: 'relative', overflow: 'hidden' }}>
        <div style={{ flex: 1, position: 'relative' }}>
          <Canvas
            onOpenTemplates={openGuided}
            onOpenPresets={() => setPreset(true)}
            interactionEnabled={interactionEnabled}
          />
          <Toolbar />
          <Dock
            onOpenTemplates={openGuided}
            onOpenStoryboard={openStoryboard}
            onOpenAssembly={openAssembly}
          />
          <div
            style={{
              position: 'absolute',
              top: 12,
              left: 12,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              maxWidth: 520,
              zIndex: 'var(--z-chrome, 30)',
            }}
          >
            {loadError && (
              <Banner tone="danger" title="画布没能加载">
                <div style={{ marginBottom: 8 }}>{loadError}</div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <SmallButton
                    onClick={() => {
                      // 手动重载是主动导航：先作废在飞的任务定位，再真的去服务器重取
                      useProjectStore.getState().cancelTaskNavigation()
                      setReloadKey((k) => k + 1)
                    }}
                  >
                    重新加载画布
                  </SmallButton>
                </div>
              </Banner>
            )}

            {conflict && (
              <Banner tone="danger" title="版本冲突，需要你决定">
                <div style={{ marginBottom: 8 }}>
                  {saveError || '服务器上的这张画布已被另一个窗口更新'}。
                  你的本地编辑已经保留，不会被自动丢弃。
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <SmallButton onClick={() => void useCanvasStore.getState().resolveConflict('keep-local')}>
                    以本地为准
                  </SmallButton>
                  <SmallButton onClick={() => void useCanvasStore.getState().resolveConflict('use-server')}>
                    载入服务器版本
                  </SmallButton>
                  <SmallButton onClick={downloadBackup} disabled={!conflictBackup}>
                    下载本地备份
                  </SmallButton>
                </div>
              </Banner>
            )}

            {!conflict && saveStatus === 'error' && (
              <Banner tone="danger" title="保存失败">
                <div style={{ marginBottom: 8 }}>
                  {saveError || '画布没能保存到服务器'}。内容还在这个窗口里，会自动重试。
                </div>
                <SmallButton onClick={() => void useCanvasStore.getState().retrySave()}>立即重试</SmallButton>
              </Banner>
            )}

            {draftOffer && (
              <Banner tone="warn" title="检测到未同步的本机草稿">
                <div style={{ marginBottom: 8 }}>
                  保存于 {stamp(draftOffer.draft.savedAt)}（基线版本 {draftOffer.draft.baseVersion}）。
                  {draftOffer.stale
                    ? ' 服务器在这之后已被别处更新（旧基线），恢复会用这份草稿覆盖服务器内容。'
                    : draftOffer.blank
                      ? ' 这份草稿是空画布，可能是在离线时清空的。'
                      : ' 服务器内容已载入，你可以选择用哪一份。'}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <SmallButton onClick={() => useCanvasStore.getState().restoreDraft()}>恢复草稿</SmallButton>
                  <SmallButton onClick={() => useCanvasStore.getState().discardDraft()}>丢弃</SmallButton>
                </div>
              </Banner>
            )}

            {!conflict && conflictBackup && (
              <Banner tone="warn" title="冲突已处理，本地备份仍然保留">
                <div style={{ marginBottom: 8 }}>
                  {describeConflictBackup({
                    resolution: conflictResolution,
                    saveStatus,
                    dirty,
                    saveError,
                  })}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <SmallButton onClick={downloadBackup}>下载本地备份</SmallButton>
                  <SmallButton onClick={() => useCanvasStore.getState().clearConflictBackup()}>知道了</SmallButton>
                </div>
              </Banner>
            )}

            {(draftStatus === 'failed' || draftStatus === 'unavailable') && (
              <Banner tone="warn" title="本机备份未写入">
                <div>{draftError || '本机存储不可用，编辑内容只在当前窗口里'}</div>
              </Banner>
            )}
          </div>
        </div>
        <SidePanel />
      </div>
      {guided && (
        <GuidedTemplateDialog origin={guided.origin} initialTemplateId={guided.templateId} onClose={() => setGuided(null)} />
      )}
      {preset && <DramaPresetDialog onClose={() => setPreset(false)} />}
      {snapshot && <SnapshotDialog onClose={() => setSnapshot(false)} />}
      {storyboard && (
        <StoryboardDialog origin={storyboard.origin} onClose={() => setStoryboard(null)} />
      )}
      {assembly && <VideoAssemblyDialog onClose={() => setAssembly(false)} />}
      {table && <StoryboardTableDialog onClose={() => setTable(false)} onRevealNode={revealNode} />}
      {library && <MediaLibraryDialog onClose={() => setLibrary(false)} />}
      {skillLibrary && <SkillLibraryDialog onClose={() => setSkillLibrary(false)} />}
      {caseLibrary && <CaseLibraryDialog onClose={() => setCaseLibrary(false)} />}
      {tourOpen && <Onboarding onFinish={() => setTourOpen(false)} />}
      <NodeGuide />
      <ToastStack />
      <StudioSessionHost />
      <ErrorDrawer />
    </div>
  )
}

const BANNER_COLOR: Record<'danger' | 'warn', string> = {
  danger: 'var(--danger, #ef4444)',
  warn: 'var(--warning, #f59e0b)',
}

function Banner({
  tone, title, children,
}: {
  tone: 'danger' | 'warn'
  title: string
  children: React.ReactNode
}) {
  return (
    <div
      role="status"
      style={{
        padding: '10px 12px',
        borderRadius: 'var(--radius-control, 10px)',
        background: 'var(--float-bg, #191e22)',
        border: `1px solid ${BANNER_COLOR[tone]}`,
        color: 'var(--text-primary, #f5f7fa)',
        fontSize: 12,
        lineHeight: 1.6,
        boxShadow: '0 10px 30px rgba(0,0,0,0.35)',
      }}
    >
      <div style={{ color: BANNER_COLOR[tone], marginBottom: 6 }}>{title}</div>
      {children}
    </div>
  )
}

function SmallButton({
  children, onClick, disabled,
}: {
  children: React.ReactNode
  onClick: () => void
  disabled?: boolean
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      style={{
        height: 26,
        padding: '0 10px',
        borderRadius: 'var(--radius-control, 10px)',
        border: '1px solid var(--border-l2, #ffffff1c)',
        background: disabled ? 'transparent' : 'var(--controls-bg, #20262b)',
        color: disabled ? 'var(--text-tertiary, #89949f)' : 'var(--text-primary, #f5f7fa)',
        fontSize: 12,
        cursor: disabled ? 'default' : 'pointer',
      }}
    >
      {children}
    </button>
  )
}
