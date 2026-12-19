import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'

import { useRunner } from '@/canvas/runnerStore'
import { FormDialog, ShareLayerContext } from '@/components/FormDialog'
import { holdPluginKeyPlaintext } from '@/pages/AgentAccessSection'
import CanvasPage from '@/pages/CanvasPage'
import Login from '@/pages/Login'
import ProfileView from '@/pages/ProfileView'
import ShareView from '@/pages/ShareView'
import CharacterMarketView from '@/project/CharacterMarketView'
import CoursesView from '@/project/CoursesView'
import EventsView from '@/project/EventsView'
import ExploreView from '@/project/ExploreView'
import MarketView from '@/project/MarketView'
import ProjectFailureDialog from '@/project/ProjectFailureDialog'
import ProjectsView from '@/project/ProjectsView'
import RecycleView from '@/project/RecycleView'
import VoiceLibraryView from '@/project/VoiceLibraryView'
import {
  registerCanvasLeaveConfirmation,
  useProjectStore,
  type CanvasLeaveConfirmationRequest,
} from '@/project/store'
import { useCanvasStore } from '@/store/canvas'
import { TaskCenterDialog } from '@/task/TaskCenterDialog'
import { useTaskStore } from '@/task/store'

/**
 * 退出登录时把"属于上一个账号"的内存状态全部清掉。
 * 钱包、模型目录、任务提示与轮询都必须一起清 —— 否则下一个账号会先看到
 * 上一个人的余额和"生成中"，那是当场就会被客户看到的串号。
 */
export function resetUserState() {
  useCanvasStore.setState({
    nodes: [],
    edges: [],
    groups: [],
    canvasId: null,
    version: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false,
    saveStatus: 'saved',
    saveError: '',
    saveAttempts: 0,
    conflict: null,
    conflictBackup: null,
    conflictResolution: null,
    draftStatus: 'idle',
    draftError: '',
    draftOffer: null,
    connectionNotice: '',
    placement: null,
    boxMode: false,
    boxRect: null,
    boxNodeIds: [],
    handMode: false,
    // 钱包与模型目录
    credits: 0,
    freeCredits: 0,
    freeWallet: null,
    models: [],
    modelsLoaded: false,
  })
  useTaskStore.setState({ notices: [], drawerOpen: false, activeId: null })
  // 运行器必须走它自己的 reset()：除了清进度，还要把**运行世代**推进一格。
  // 只用 setState 清字段的话，登出前那一批（可能还在轮询、迟到回执也可能落地）
  // 仍然算"当前实例"，会把旧镜头标题/未确认信息写回刚退出或新账号的运行条。
  useRunner.getState().reset()
}

const stopShareEvent = (event: SyntheticEvent) => event.stopPropagation()
const shareInteractionHandlers = {
  onKeyDown: stopShareEvent,
  onKeyUp: stopShareEvent,
  onKeyPress: stopShareEvent,
  onMouseDown: stopShareEvent,
  onMouseMove: stopShareEvent,
  onMouseUp: stopShareEvent,
  onClick: stopShareEvent,
  onDoubleClick: stopShareEvent,
  onContextMenu: stopShareEvent,
  onMouseOver: stopShareEvent,
  onMouseOut: stopShareEvent,
  onPointerDown: stopShareEvent,
  onPointerMove: stopShareEvent,
  onPointerUp: stopShareEvent,
  onPointerCancel: stopShareEvent,
  onWheel: stopShareEvent,
  onCopy: stopShareEvent,
  onCut: stopShareEvent,
  onPaste: stopShareEvent,
}

function readShareToken() {
  const match = window.location.hash.match(/^#\/share\/([^/]+)$/)
  if (!match) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return null
  }
}

export default function App() {
  const [shareToken, setShareToken] = useState<string | null>(readShareToken)
  const shareVisible = shareToken !== null
  const shareFocusRef = useRef<HTMLDialogElement>(null)
  /**
   * 分享层原生 dialog 的挂载点：只传给分享页自己的弹窗。
   * 应用外壳拿不到它，内部的失败弹窗就不会被搬进公开页面。
   */
  const [shareLayerEl, setShareLayerEl] = useState<HTMLDialogElement | null>(null)
  const setShareDialogRef = useCallback((el: HTMLDialogElement | null) => {
    shareFocusRef.current = el
    setShareLayerEl((current) => (current === el ? current : el))
  }, [])
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  const shareWasVisibleRef = useRef(false)
  const captureRestoreFocus = useCallback(() => {
    restoreFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
  }, [])

  useEffect(() => {
    const onHashChange = () => {
      const nextShareToken = readShareToken()
      if (nextShareToken && !shareWasVisibleRef.current) captureRestoreFocus()
      setShareToken(nextShareToken)
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [captureRestoreFocus])

  useEffect(() => {
    const dialog = shareFocusRef.current
    if (shareToken) {
      if (!shareWasVisibleRef.current && !restoreFocusRef.current) captureRestoreFocus()
      if (dialog && !dialog.open) dialog.showModal()
      shareWasVisibleRef.current = true
      dialog?.focus()
      return
    }
    if (dialog?.open) dialog.close()
    if (!shareWasVisibleRef.current) return
    shareWasVisibleRef.current = false
    const dialogPanel = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-modal="true"] > .tc-panel',
    )
    const previous = restoreFocusRef.current
    if (dialogPanel) dialogPanel.focus()
    else if (previous?.isConnected) previous.focus()
    restoreFocusRef.current = null
  }, [shareToken, captureRestoreFocus])

  // 公开分享页不要求登录；覆盖期间保留认证外壳与页面状态。
  return (
    <>
      <div style={{ display: shareVisible ? 'none' : 'contents' }}>
        <AppContent shareVisible={shareVisible} />
      </div>
      {createPortal(
      <dialog
        ref={setShareDialogRef}
        aria-label="公开分享"
        tabIndex={-1}
        data-testid="share-focus"
        data-dialog-inert-exempt="true"
        data-share-interaction-boundary={shareVisible ? 'true' : undefined}
        onCancel={(event) => {
          event.preventDefault()
          window.location.hash = ''
        }}
        style={{
          position: 'fixed', inset: 0, width: '100%', height: '100%',
          maxWidth: 'none', maxHeight: 'none', margin: 0, padding: 0, border: 0,
          background: 'var(--surface-page, #0d1114)', color: 'var(--text-primary, #f5f7fa)',
          overscrollBehavior: 'contain',
        }}
        {...shareInteractionHandlers}
      >
        {shareToken && (
          <ShareLayerContext.Provider value={shareLayerEl}>
            <ShareView key={shareToken} token={shareToken} />
          </ShareLayerContext.Provider>
        )}
      </dialog>,
      document.body,
      )}
    </>
  )
}

type PendingLeaveConfirmation = CanvasLeaveConfirmationRequest & {
  respond: (confirmed: boolean) => void
}

function AppContent({ shareVisible }: { shareVisible: boolean }) {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem('huabu_token'))
  /**
   * 任务中心弹窗的打开状态。
   *
   * 弹窗放在 App（登录后的统一外壳）里，画布页与项目页共用同一个实例；
   * 关闭即卸载，内部状态与在飞请求一起作废，不做全局历史缓存。
   */
  const [tasksOpen, setTasksOpen] = useState(false)
  const leaveConfirmationRef = useRef<PendingLeaveConfirmation | null>(null)
  const [leaveConfirmation, setLeaveConfirmation] = useState<PendingLeaveConfirmation | null>(null)
  const requestLeaveConfirmation = useCallback((request: CanvasLeaveConfirmationRequest) => {
    if (leaveConfirmationRef.current) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      let settled = false
      const pending: PendingLeaveConfirmation = {
        ...request,
        respond: (confirmed) => {
          if (settled) return
          settled = true
          leaveConfirmationRef.current = null
          setLeaveConfirmation(null)
          resolve(confirmed)
        },
      }
      leaveConfirmationRef.current = pending
      setLeaveConfirmation(pending)
    })
  }, [])
  useEffect(
    () => registerCanvasLeaveConfirmation(requestLeaveConfirmation),
    [requestLeaveConfirmation],
  )
  const view = useProjectStore((s) => s.view)
  const boot = useProjectStore((s) => s.boot)
  const retryBoot = useProjectStore((s) => s.retryBoot)
  const resetProjects = useProjectStore((s) => s.reset)
  const loading = useProjectStore((s) => s.loading)
  const error = useProjectStore((s) => s.error)
  const canvasId = useProjectStore((s) => s.canvasId)

  useEffect(() => {
    if (!token) return
    // 新 token ＝ 新会话：作废旧排队快照、旧重试与旧的版本记忆
    useCanvasStore.getState().beginSession()
    void boot()
  }, [token, boot])

  const logout = useCallback(async () => {
    const canvas = useCanvasStore.getState()
    if (canvas.canvasId && canvas.dirty) {
      // 顺序要紧：登录态还在时先把未保存内容落成本机草稿（身份才解得出），
      // 再保存一次；保存成功会顺手删掉刚写的这份草稿。
      canvas.writeDraftNow()
      try {
        await canvas.flushSave()
      } catch (error) {
        // 保存失败并不等于内容已经保住：本机备份也可能因为配额/禁存储写不进去
        const draftWritten = useCanvasStore.getState().draftStatus === 'written'
        if (!draftWritten) {
          const confirmed = await requestLeaveConfirmation({
            description: `画布没能保存到服务器（${error instanceof Error ? error.message : '原因未知'}），`
              + '本机备份也没有写入成功。现在退出会丢失这些编辑。仍要退出？',
            confirmLabel: '仍要退出',
          })
          if (!confirmed) return
        }
      }
    }
    // 明文 key 是模块级单例，不在这里清掉的话，同一个窗口里换账号登录后
    // 新用户能在「Agent 接入」点「显示」看到上一个账号的凭据。
    holdPluginKeyPlaintext(null)
    localStorage.removeItem('huabu_token')
    resetProjects()
    resetUserState()
    setTasksOpen(false)
    setToken(null)
  }, [requestLeaveConfirmation, resetProjects])

  const leaveConfirmationDialog = leaveConfirmation && (
    <FormDialog
      mode="confirm"
      title="未保存的修改"
      description={leaveConfirmation.description}
      confirmLabel={leaveConfirmation.confirmLabel}
      onSubmit={() => leaveConfirmation.respond(true)}
      onClose={() => leaveConfirmation.respond(false)}
    />
  )

  if (!token) {
    return (
      <>
        <Login
          onSuccess={(next: string) => {
            localStorage.setItem('huabu_token', next)
            setToken(next)
          }}
        />
        {leaveConfirmationDialog}
      </>
    )
  }

  // 还在连服务器：给一句真实的进度，不要先摆一张能编辑的空画布
  if (loading && !canvasId) {
    return (
      <>
        <div style={centerStyle}>
          <div style={{ fontSize: 13, color: 'var(--text-secondary, #b2bbc5)' }}>正在连接服务器…</div>
        </div>
        {leaveConfirmationDialog}
      </>
    )
  }

  // 启动失败：显示真实原因 + 重试 / 返回登录。失败状态绝不允许进入可编辑画布。
  if (error && !canvasId) {
    return (
      <>
        <div style={centerStyle}>
          <div style={cardStyle}>
            <div style={{ fontSize: 14, color: 'var(--text-primary, #f5f7fa)', marginBottom: 8 }}>启动失败</div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary, #b2bbc5)', lineHeight: 1.7, marginBottom: 16 }}>
              {error}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                onClick={() => void retryBoot()}
                style={{ ...primaryButton }}
              >
                重试
              </button>
              <button
                onClick={() => void logout()}
                style={{ ...secondaryButton }}
              >
                返回登录
              </button>
            </div>
          </div>
        </div>
        {leaveConfirmationDialog}
      </>
    )
  }

  return (
    <>
      {view === 'market'
        ? <MarketView />
        : view === 'characters'
          ? <CharacterMarketView />
          : view === 'recycle'
            ? <RecycleView />
            : view === 'explore'
              ? <ExploreView />
              : view === 'events'
                ? <EventsView />
                : view === 'courses'
                  ? <CoursesView />
                  : view === 'voices'
                    ? <VoiceLibraryView />
                    : view === 'profile'
                      ? <ProfileView onLogout={logout} />
                      : view === 'projects'
                      ? <ProjectsView onLogout={logout} onOpenTasks={() => setTasksOpen(true)} />
                      : (
                        <CanvasPage
                          onLogout={logout}
                          onOpenTasks={() => setTasksOpen(true)}
                          interactionEnabled={!shareVisible}
                        />
                      )}
      {tasksOpen && <TaskCenterDialog onClose={() => setTasksOpen(false)} />}
      {/* 复制/删除/重命名的失败出口：store 不渲染，统一挂在外壳上；公开分享时外壳隐藏，不弹内部错误 */}
      {!shareVisible && <ProjectFailureDialog />}
      {leaveConfirmationDialog}
    </>
  )
}

const centerStyle: React.CSSProperties = {
  height: '100%',
  display: 'grid',
  placeItems: 'center',
  background: 'var(--body-bg, #0d1114)',
  padding: 'var(--space-6, 24px)',
}

const cardStyle: React.CSSProperties = {
  width: '100%',
  maxWidth: 420,
  padding: 'var(--space-5, 20px)',
  borderRadius: 'var(--radius-lg, 14px)',
  border: '1px solid var(--border-l2, #ffffff1c)',
  background: 'var(--float-bg, #191e22)',
}

const primaryButton: React.CSSProperties = {
  height: 32,
  padding: '0 14px',
  borderRadius: 'var(--radius-control, 10px)',
  border: 'none',
  background: 'var(--brand, #04caf6)',
  color: 'var(--on-brand, #000000)',
  fontSize: 13,
  cursor: 'pointer',
}

const secondaryButton: React.CSSProperties = {
  height: 32,
  padding: '0 14px',
  borderRadius: 'var(--radius-control, 10px)',
  border: '1px solid var(--border-l2, #ffffff1c)',
  background: 'transparent',
  color: 'var(--text-secondary, #b2bbc5)',
  fontSize: 13,
  cursor: 'pointer',
}
