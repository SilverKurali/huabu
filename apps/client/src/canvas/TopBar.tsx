import { useCallback, useEffect, useRef, useState } from 'react'

import { getCanvas, refreshBalances } from '@/api/client'
import { FormDialog } from '@/components/FormDialog'
import { Tooltip } from '@/components/Tooltip'
import { useDialogFocus } from '@/components/useDialogFocus'
import { BUILD_INFO, formatBuildDetail, formatBuildShort } from '@/build'
import { useNodeGuide } from '@/onboarding/nodeGuideStore'
import { resetOnboarding } from '@/onboarding/steps'
import { StudioMenu } from '@/studios/StudioMenu'
import { freeLabel, paidLabel } from './balances'
import { describeSaveStatus } from '@/store/saveState'
import { RunBar } from './RunBar'
import { useWalletRefresh } from './useWalletRefresh'
import { Onboarding } from '@/onboarding/Onboarding'
import { RechargeModal } from '@/pages/RechargeModal'
import { useProjectStore } from '@/project/store'
import { PublishCaseDialog } from './publish-case/PublishCaseDialog'
import { useCanvasStore } from '@/store/canvas'

import './TopBar.css'
import { currentIdentity } from '@/store/identity'
import { buildFlowFile, describeTrust } from '@/store/flowFile'

interface TopBarConfirmation {
  title: string
  description: string
  confirmLabel: string
  busyLabel: string
  onSubmit: () => void | Promise<unknown>
}

function useOutside(onClose: () => void, interactionEnabled: boolean) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!interactionEnabled) return
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose()
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [onClose, interactionEnabled])
  return ref
}

export function TopBar({
  onLogout,
  onOpenTasks,
  onOpenStoryboardTable,
  onOpenMediaLibrary,
  onOpenSkillLibrary,
  onOpenCaseLibrary,
  onOpenSnapshots,
  interactionEnabled = true,
}: {
  onLogout: () => void
  /** 任务中心入口；由登录后的 App 注入（弹窗也由 App 统一挂载） */
  onOpenTasks?: () => void
  /** 分镜表入口：窗口由 CanvasPage 挂载，并与另外三个创作窗口互斥 */
  onOpenStoryboardTable?: () => void
  /** 素材中心入口：窗口同样由 CanvasPage 挂载，与四个创作窗口互斥 */
  onOpenMediaLibrary?: () => void
  /** 技能库入口：参考包里的技能模板，插进画布就变成带提示词的节点 */
  onOpenSkillLibrary?: () => void
  /** 案例库入口：参考包里的成片案例，可一键转成创作提示词 */
  onOpenCaseLibrary?: () => void
  /** 画布版本（快照）入口：保存/回滚 */
  onOpenSnapshots?: () => void
  interactionEnabled?: boolean
}) {
  const credits = useCanvasStore((s) => s.credits)
  const freeCredits = useCanvasStore((s) => s.freeCredits)
  const freeWallet = useCanvasStore((s) => s.freeWallet)
  const dirty = useCanvasStore((s) => s.dirty)
  const saveStatus = useCanvasStore((s) => s.saveStatus)
  const saveAttempts = useCanvasStore((s) => s.saveAttempts)
  const retrySave = useCanvasStore((s) => s.retrySave)
  const draftStatus = useCanvasStore((s) => s.draftStatus)
  const draftError = useCanvasStore((s) => s.draftError)
  const projects = useProjectStore((s) => s.projects)
  const projectId = useProjectStore((s) => s.projectId)
  const canvases = useProjectStore((s) => s.canvases)
  const canvasId = useProjectStore((s) => s.canvasId)
  const goHome = useProjectStore((s) => s.goHome)
  const goProfile = useProjectStore((s) => s.goProfile)
  const newProject = useProjectStore((s) => s.newProject)
  const removeProject = useProjectStore((s) => s.removeProject)
  const openCanvas = useProjectStore((s) => s.openCanvas)
  const newCanvas = useProjectStore((s) => s.newCanvas)
  const removeCanvas = useProjectStore((s) => s.removeCanvas)
  const renameCanvas = useProjectStore((s) => s.renameCanvas)
  const loadFromServer = useCanvasStore((s) => s.loadFromServer)
  const bumpReload = useCanvasStore((s) => s.bumpReload)
  const loadModels = useCanvasStore((s) => s.loadModels)
  const [refreshing, setRefreshing] = useState(false)
  const [confirmation, setConfirmation] = useState<TopBarConfirmation | null>(null)
  /** 刷新失败的服务端原文：用 FormDialog 展示，不再用原生 alert */
  const [refreshError, setRefreshError] = useState('')
  const [rechargeOpen, setRechargeOpen] = useState(false)
  const [tourOpen, setTourOpen] = useState(false)
  const setBalances = useCanvasStore((s) => s.setBalances)

  // 双钱包的唯一定时刷新入口：按服务端 grant_at/expires_at 在 07:00 / 午夜边界自动刷新，
  // 并在窗口 focus/可见性恢复时补一次。TopBar 全页只有一个实例，所以只在这里注册一次，
  // 不放进每个节点；手动刷新/充值回补仍走下面的 refreshBalance。
  useWalletRefresh()

  /*
   * 模型目录自动同步（R90）：后台新增/停用/删除模型后客户端不用手动刷新。
   * TopBar 常驻且全页唯一，在这里挂一个 30s 轮询 + 窗口聚焦补拉；
   * refreshModelsIfStale 内部有 15s 新鲜度门闸，多入口叠加也不会打爆接口。
   * 目录一换，store.models 变更会让所有节点的下拉重渲染，已下架的选择
   * 会被 PromptPanel 现有的 stillValid 逻辑重置成有效模型。
   */
  const refreshModelsIfStale = useCanvasStore((s) => s.refreshModelsIfStale)
  // 目录读取失败是**另一件事**，不能和"后台没有模型"混成一句"没有可用模型"（§1.3）
  const modelsError = useCanvasStore((s) => s.modelsError)
  const retryModels = useCanvasStore((s) => s.retryModels)
  const [retryingModels, setRetryingModels] = useState(false)
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === 'visible') void refreshModelsIfStale(20000)
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') tick()
    }
    tick()
    const timer = window.setInterval(tick, 30000)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', tick)
    }
  }, [refreshModelsIfStale])

  /** 双钱包的唯一刷新入口：顶栏的手动刷新/充值回补都走这里 */
  function refreshBalance() {
    void refreshBalances().then((snap) => {
      if (snap) setBalances(snap.credits, snap.freeCredits, snap.freeWallet)
    })
  }

  /** 目录读取失败时的显式重试：只重拉模型目录，不重载画布（别丢未保存的改动） */
  async function retryModelCatalog() {
    if (retryingModels) return
    setRetryingModels(true)
    try {
      await retryModels()
    } finally {
      setRetryingModels(false)
    }
  }

  function requestRefresh() {
    if (!canvasId || refreshing) return
    if (dirty) {
      setConfirmation({
        title: '刷新画布',
        description: '当前有未保存的改动，刷新会丢弃它们。继续？',
        confirmLabel: '继续刷新',
        busyLabel: '刷新中…',
        onSubmit: refreshAll,
      })
      return
    }
    void refreshAll()
  }

  async function refreshAll() {
    if (!canvasId || refreshing) return
    // 显式刷新也是一次导航意图：先作废在飞的任务定位，别让它稍后把页面换走
    useProjectStore.getState().cancelTaskNavigation()
    setRefreshing(true)
    try {
      const state = await getCanvas(canvasId)
      loadFromServer(state)
      bumpReload()
      // 余额也一起重拉：别处充值/免费额度发放后，顶栏不该停在旧数字
      refreshBalance()
      // 模型目录也一起重拉：后台新上架的模型立刻出现在所有节点的下拉里
      await loadModels()
    } catch (err) {
      setRefreshError(err instanceof Error && err.message ? err.message : '刷新失败')
    } finally {
      setRefreshing(false)
    }
  }
  const refreshCanvases = useProjectStore((s) => s.refreshCanvases)

  const [menuOpen, setMenuOpen] = useState(false)
  const [canvasOpen, setCanvasOpen] = useState(false)
  /** 发布案例窗口：'open' 真开窗；'no-canvas' 是没画布时的提示 */
  const [publishCase, setPublishCase] = useState<'closed' | 'open' | 'no-canvas'>('closed')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const menuTriggerRef = useRef<HTMLButtonElement>(null)
  const canvasTriggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useOutside(() => setMenuOpen(false), interactionEnabled)
  const canvasRef = useOutside(() => setCanvasOpen(false), interactionEnabled)

  useEffect(() => {
    if (!menuOpen || !interactionEnabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setMenuOpen(false)
      menuTriggerRef.current?.focus()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [menuOpen, interactionEnabled])

  useEffect(() => {
    if (!canvasOpen || !interactionEnabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || editingId !== null) return
      event.preventDefault()
      event.stopPropagation()
      setCanvasOpen(false)
      canvasTriggerRef.current?.focus()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [canvasOpen, interactionEnabled, editingId])

  const project = projects.find((p) => p.id === projectId)
  const canvas = canvases.find((c) => c.id === canvasId)
  const [flowError, setFlowError] = useState('')
  const [pendingImport, setPendingImport] = useState<{
    preview: import('@/store/canvas').ImportPreview
    title: string
    note: string
  } | null>(null)
  const flowInputRef = useRef<HTMLInputElement>(null)
  const unsavedEdits = useCanvasStore((s) => s.dirty)

  /** 导出流程定义（不含登录态/钱包/素材字节） */
  function exportFlow() {
    const state = useCanvasStore.getState()
    const flow = buildFlowFile({
      nodes: state.nodes,
      edges: state.edges,
      groups: state.groups,
      viewport: state.viewport,
      // 场景跟着文件走：换机器/换浏览器时，导出再导入要能把摆位带过去
      studios: state.studioScenes,
      canvasName: canvas?.name ?? '画布',
      origin: currentIdentity(),
      appVersion: __APP_VERSION__,
    })
    try {
      const blob = new Blob([JSON.stringify(flow, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `${canvas?.name ?? '画布'}-流程.json`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
      state.setConnectionNotice(`已导出 ${flow.graph.nodes.length} 个节点的流程定义`)
    } catch {
      state.setConnectionNotice('导出失败：当前环境不允许下载文件')
    }
  }

  /** 导入流程 / 恢复画布备份（两种 schema 都认） */
  async function importFlow(file: File) {
    setFlowError('')
    const state = useCanvasStore.getState()
    // 体积预检、读取、校验都在 store 里完成，且从读取前就绑定了会话/画布
    const preview = await state.beginImport(file)
    if (!preview.ok) {
      // 失败零修改：只把问题说清楚，画布一个节点都不动
      setFlowError(`导入失败：${preview.issues.slice(0, 3).join('；')}`)
      return
    }
    const { plan } = preview.preview
    setPendingImport({
      preview: preview.preview,
      title: plan.fromBackup
        ? `画布备份（huabu.draft/1）：${plan.graph.nodes.length} 个节点、${plan.graph.edges.length} 条连线`
        : `流程文件（huabu.canvas/2）：${plan.graph.nodes.length} 个节点、${plan.graph.edges.length} 条连线`,
      note: describeTrust(plan),
    })
  }

  /** 三选：追加 / 替换 / 取消（关闭与 Esc 都等于取消，绝不"顺手"改画布） */
  const resolveImport = useCallback((mode: 'append' | 'replace' | 'cancel') => {
    const pending = pendingImport
    setPendingImport(null)
    if (!pending) return
    if (mode === 'cancel') {
      useCanvasStore.getState().setConnectionNotice('已取消导入，画布未改动')
      return
    }
    const state = useCanvasStore.getState()
    const result = state.applyImport(pending.preview, mode)
    if (!result.ok) {
      setFlowError(result.reason ?? '导入失败：画布未改动')
      return
    }
    state.setConnectionNotice(
      `${mode === 'replace' ? '已替换为' : '已追加'} ${result.added ?? 0} 个节点`
      + (pending.note ? `；${pending.note}` : ''),
    )
  }, [pendingImport])
  const importDialogFocus = useDialogFocus<HTMLDivElement>({
    onClose: () => resolveImport('cancel'),
    open: pendingImport !== null,
    windowEscape: true,
    canEscape: () => interactionEnabled,
  })

  return (
    <header className="tb-bar">
      {/* 文档导航组：菜单、项目名、画布切换。长名字在这里截断，不挤右侧 */}
      <div className="tb-group tb-group--doc">
        {/* 左上角菜单 */}
        <div ref={menuRef} style={{ position: 'relative' }}>
          <Tooltip content="项目、画布与流程操作">
            <button
              ref={menuTriggerRef}
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              aria-label="菜单"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                height: 30,
                padding: '0 8px',
                border: 'none',
                borderRadius: 'var(--radius-control, 10px)',
                background: menuOpen ? 'var(--controls-bg, #20262b)' : 'transparent',
                color: 'var(--text-primary, #f5f7fa)',
                cursor: 'pointer',
              }}
            >
              <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none">
                <rect x="3" y="5" width="18" height="14" rx="3.5" stroke="currentColor" strokeWidth="1.7" />
                <path d="M7 10h7M7 14h4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
              </svg>
              <svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="none">
                <path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
              </svg>
            </button>
          </Tooltip>

          {menuOpen && (
            <div style={menuStyle} role="menu" aria-label="项目菜单">
              <MenuItem
                label="返回全部项目"
                onClick={() => {
                  setMenuOpen(false)
                  goHome()
                }}
              />
              <div style={divider} />
              <MenuItem
                label="创建新项目"
                onClick={() => {
                  setMenuOpen(false)
                  void newProject()
                }}
              />
              <MenuItem
                label="导出流程（.json）"
                onClick={() => {
                  setMenuOpen(false)
                  exportFlow()
                }}
              />
              <MenuItem
                label="导入流程 / 恢复备份"
                onClick={() => {
                  setMenuOpen(false)
                  flowInputRef.current?.click()
                }}
              />
              <MenuItem
                label="把这张画布发布为案例"
                onClick={() => {
                  setMenuOpen(false)
                  setPublishCase(projectId && canvasId ? 'open' : 'no-canvas')
                }}
              />
              <div style={divider} />
              <MenuItem
                label="删除项目"
                danger
                onClick={() => {
                  setMenuOpen(false)
                  if (!projectId) return
                  const id = projectId
                  setConfirmation({
                    title: '删除项目',
                    description: `删除项目「${project?.name ?? ''}」？项目会移入回收站，可随时恢复。`,
                    confirmLabel: '删除项目',
                    busyLabel: '删除中…',
                    onSubmit: () => removeProject(id),
                  })
                }}
              />
            </div>
          )}
        </div>

        <span className="tb-project" title={project?.name ?? '未命名项目'}>
          {project?.name ?? '未命名项目'}
        </span>

        <span className="tb-divider" aria-hidden="true" />

        {/* 画布下拉 */}
        <div ref={canvasRef} style={{ position: 'relative' }}>
          <button
            ref={canvasTriggerRef}
            type="button"
            aria-haspopup="menu"
            aria-expanded={canvasOpen}
            onClick={() => {
              const next = !canvasOpen
              setCanvasOpen(next)
              // 打开下拉时同步一次，避免别处删过之后列表还显示旧数据
              if (next) void refreshCanvases()
            }}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              height: 28,
              padding: '0 8px',
              border: 'none',
              borderRadius: 'var(--radius-control, 10px)',
              background: canvasOpen ? 'var(--controls-bg, #20262b)' : 'transparent',
              color: 'var(--text-secondary, #b2bbc5)',
              fontSize: 13,
              cursor: 'pointer',
            }}
          >
            <span className="tb-canvas-name">{canvas?.name ?? '画布'}</span>
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none">
              <path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
            </svg>
          </button>

          {canvasOpen && (
            <div style={{ ...menuStyle, width: 200 }} role="menu" aria-label="切换画布">
              <div style={{ padding: '4px 10px 6px', fontSize: 11, color: 'var(--text-tertiary, #89949f)' }}>
                画布
              </div>
              {canvases.map((c) =>
                editingId === c.id ? (
                  <input
                    key={c.id}
                    autoFocus
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        void renameCanvas(c.id, draft)
                        setEditingId(null)
                      } else if (e.key === 'Escape') {
                        e.stopPropagation()
                        setEditingId(null)
                      }
                    }}
                    onBlur={() => {
                      if (draft.trim() && draft.trim() !== c.name) void renameCanvas(c.id, draft)
                      setEditingId(null)
                    }}
                    style={{
                      width: '100%',
                      height: 32,
                      margin: '2px 0',
                      padding: '0 10px',
                      borderRadius: 'var(--radius-control, 10px)',
                      border: '1px solid var(--brand, #04caf6)',
                      background: 'var(--canvas-node-bg, #171b1f)',
                      color: 'var(--text-primary, #f5f7fa)',
                      fontSize: 13,
                      outline: 'none',
                    }}
                  />
                ) : (
                  <MenuItem
                    key={c.id}
                    label={c.name}
                    active={c.id === canvasId}
                    onClick={() => {
                      setCanvasOpen(false)
                      void openCanvas(c.id)
                    }}
                    onRename={() => {
                      setEditingId(c.id)
                      setDraft(c.name)
                    }}
                    onDelete={
                      canvases.length > 1
                        ? () => {
                            setConfirmation({
                              title: '删除画布',
                              description: `删除画布「${c.name}」？画布会移入回收站，可随时恢复。`,
                              confirmLabel: '删除画布',
                              busyLabel: '删除中…',
                              onSubmit: () => removeCanvas(c.id),
                            })
                          }
                        : undefined
                    }
                  />
                ),
              )}
              <div style={divider} />
              <MenuItem
                label="新建画布"
                onClick={() => {
                  setCanvasOpen(false)
                  void newCanvas()
                }}
              />
            </div>
          )}
        </div>

      </div>

      {/* 执行组：保存状态、整条链路运行、重新拉取。异常信息在可访问提示中保留全文 */}
      <div className="tb-group tb-group--run">
        <SaveStatusHint
          dirty={dirty}
          saveStatus={saveStatus}
          saveAttempts={saveAttempts}
          onRetry={retrySave}
          draftStatus={draftStatus}
          draftError={draftError}
        />

        <RunBar />

        {modelsError && (
          <Tooltip content={modelsError}>
            <button
              type="button"
              className="tb-btn tb-models-error"
              onClick={() => void retryModelCatalog()}
              disabled={retryingModels}
              data-testid="topbar-models-error"
              style={{
                color: 'var(--warning, #f59e0b)',
                opacity: retryingModels ? 0.5 : 1,
                maxWidth: 200,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {retryingModels ? '重试中…' : '模型目录读取失败 · 重试'}
            </button>
          </Tooltip>
        )}

        <Tooltip content={refreshing ? '正在刷新画布…' : '刷新画布（重新拉取全部节点与产物）'}>
          <button
            type="button"
            className="tb-btn tb-icon-btn tb-refresh"
            onClick={requestRefresh}
            disabled={refreshing}
            aria-label="刷新"
            style={{ opacity: refreshing ? 0.5 : 1 }}
          >
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"
                 className="tb-refresh-icon" data-refreshing={refreshing}>
              <path d="M21 12a9 9 0 11-3-6.7M21 4v5h-5" />
            </svg>
          </button>
        </Tooltip>

        {onOpenSnapshots && (
          <Tooltip content="画布版本：保存当前版本、回滚到历史版本">
            <button
              type="button"
              className="tb-btn tb-icon-btn"
              onClick={onOpenSnapshots}
              aria-label="画布版本"
            >
              <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                <path d="M3 3v5h5M12 7v5l3 2" />
              </svg>
            </button>
          </Tooltip>
        )}
      </div>

      {/* 账户组：钱包（点开即充值）+ 创作入口 + 唯一的账户菜单（个人中心 / 设置 / 退出） */}
      <div className="tb-group tb-group--account">
        <Tooltip content={
          credits < 0
            ? `付费积分欠 ${-credits}，点击充值后恢复`
            : `付费积分 ${credits}，免费积分 ${freeWallet?.window_open ? freeCredits : 0}（点击充值）`
        }>
          <button
            data-tour="topbar-credits"
            onClick={() => setRechargeOpen(true)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '4px 10px',
              borderRadius: 'var(--radius-control, 10px)',
              background: credits < 0 ? 'color-mix(in srgb, var(--danger, #ef4444) 14%, transparent)' : 'var(--controls-bg, #20262b)',
              color: credits < 0 ? 'var(--danger, #ef4444)' : 'var(--text-primary, #f5f7fa)',
              fontSize: 12,
              border: 'none',
              cursor: 'pointer',
              fontFamily: 'inherit',
            }}
          >
            <span>{paidLabel(credits)}</span>
            <span style={{ color: freeWallet?.window_open ? 'var(--text-secondary, #b2bbc5)' : 'var(--text-tertiary, #89949f)' }}>
              {freeLabel(freeCredits, freeWallet)}
            </span>
          </button>
        </Tooltip>
        <ResourceMenu
          onOpenSkillLibrary={onOpenSkillLibrary}
          onOpenCaseLibrary={onOpenCaseLibrary}
          onOpenMediaLibrary={onOpenMediaLibrary}
          onOpenStoryboardTable={onOpenStoryboardTable}
          onOpenTasks={onOpenTasks}
          interactionEnabled={interactionEnabled}
        />
        <StudioMenu />
        <Tooltip content="节点图解：30 秒看懂每种节点是干嘛的、怎么连">
          <button
            type="button"
            className="tb-btn tb-icon-btn"
            data-testid="topbar-node-guide"
            onClick={() => useNodeGuide.getState().show()}
            aria-label="节点图解与帮助"
          >
            <span aria-hidden="true">？</span>
          </button>
        </Tooltip>
        {/*
          账户菜单：个人中心 / 设置 / 退出以前是三个平级按钮，右侧一共 5 个入口，
          谁都不是主次分明的。现在账户类动作只有一个「账户」入口。
          设置里的「重看引导 / 版本号」原样保留，只是换了位置；退出登录在底部单独一条。
        */}
        <AccountMenu
          onProfile={goProfile}
          onReplayTour={() => {
            // 与旧「设置 → 重新观看新手引导」完全一致：先清掉完成标记再放引导
            resetOnboarding()
            setTourOpen(true)
          }}
          onLogout={onLogout}
          interactionEnabled={interactionEnabled}
        />
      </div>

      <input
        ref={flowInputRef}
        type="file"
        accept=".json,application/json"
        data-testid="flow-file-input"
        style={{ display: 'none' }}
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) void importFlow(file)
        }}
      />
      {pendingImport && (
        <div
          {...importDialogFocus}
          role="dialog"
          aria-modal="true"
          aria-label="导入流程"
          onClick={(event) => {
            if (event.target === event.currentTarget) resolveImport('cancel')
          }}
          style={{
            position: 'fixed', inset: 0, zIndex: 'var(--z-modal, 80)',
            background: 'rgba(0,0,0,0.55)', display: 'grid', placeItems: 'center',
          }}
        >
          <div
            style={{
              width: 460, maxWidth: '92vw', padding: 18, borderRadius: 'var(--radius-lg, 14px)',
              background: 'var(--float-bg, #191e22)', border: '1px solid var(--border-l2, #ffffff1c)',
              color: 'var(--text-primary, #f5f7fa)', fontSize: 13, lineHeight: 1.7,
            }}
          >
            <div style={{ fontSize: 14, marginBottom: 8 }}>导入流程</div>
            <div style={{ color: 'var(--text-secondary, #b2bbc5)', marginBottom: 6 }}>{pendingImport.title}</div>
            {pendingImport.note && (
              <div style={{ color: 'var(--warning, #f59e0b)', marginBottom: 6 }}>{pendingImport.note}</div>
            )}
            {unsavedEdits && (
              <div style={{ color: 'var(--warning, #f59e0b)', marginBottom: 6 }}>
                当前画布还有未保存的编辑：追加会保留它们，替换会把它们丢弃（仍可撤销一次）。
              </div>
            )}
            <div style={{ fontSize: 11, color: 'var(--text-tertiary, #89949f)', marginBottom: 14 }}>
              追加：把导入的节点加到现有画布；替换：清空当前节点后导入；取消：什么都不改。
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button
                onClick={() => resolveImport('cancel')}
                style={{ ...flowButton, border: '1px solid var(--border-l2, #ffffff1c)', background: 'transparent', color: 'var(--text-secondary, #b2bbc5)' }}
              >
                取消
              </button>
              <button
                onClick={() => resolveImport('replace')}
                data-testid="import-replace"
                style={{ ...flowButton, border: '1px solid var(--danger, #ef4444)', background: 'transparent', color: 'var(--danger, #ef4444)' }}
              >
                替换当前画布
              </button>
              <button
                onClick={() => resolveImport('append')}
                data-testid="import-append"
                style={{ ...flowButton, border: 'none', background: 'var(--brand, #04caf6)', color: 'var(--on-brand, #000000)' }}
              >
                追加到当前画布
              </button>
            </div>
          </div>
        </div>
      )}
      {flowError && (
        <div
          role="alert"
          style={{
            position: 'fixed', top: 56, left: '50%', transform: 'translateX(-50%)',
            zIndex: 'var(--z-toast, 100)', maxWidth: 520, padding: '8px 12px', borderRadius: 'var(--radius-control, 10px)',
            background: 'var(--float-bg, #191e22)', border: '1px solid var(--danger, #ef4444)',
            color: 'var(--danger, #ef4444)', fontSize: 12, lineHeight: 1.6,
          }}
        >
          {flowError}
          <button
            onClick={() => setFlowError('')}
            aria-label="关闭提示"
            style={{ marginLeft: 8, background: 'none', border: 'none', color: 'inherit', cursor: 'pointer' }}
          >
            ×
          </button>
        </div>
      )}
      {tourOpen && <Onboarding onFinish={() => setTourOpen(false)} />}

      {rechargeOpen && (
        <RechargeModal
          onClose={() => {
            setRechargeOpen(false)
            // 用户可能刚在别处充过值：关掉弹窗也同步一次双钱包
            refreshBalance()
          }}
          onDone={() => {
            // 充值只动付费钱包，但免费窗口信息也可能随发放变化，统一走 refreshBalances
            refreshBalance()
          }}
        />
      )}
      {confirmation && (
        <FormDialog
          mode="confirm"
          title={confirmation.title}
          description={confirmation.description}
          confirmLabel={confirmation.confirmLabel}
          busyLabel={confirmation.busyLabel}
          onSubmit={confirmation.onSubmit}
          onClose={() => setConfirmation(null)}
        />
      )}
      {refreshError && (
        <FormDialog
          mode="alert"
          title="刷新失败"
          description={refreshError}
          onClose={() => setRefreshError('')}
        />
      )}
      {publishCase === 'open' && projectId && canvasId && (
        <PublishCaseDialog
          projectId={projectId}
          canvasId={canvasId}
          canvasName={canvas?.name ?? project?.name ?? ''}
          onClose={() => setPublishCase('closed')}
        />
      )}
      {publishCase === 'no-canvas' && (
        <FormDialog
          mode="alert"
          title="先打开一张画布"
          description="发布案例要绑定一张具体画布：先打开要发布的那张，再从项目菜单里点这一项。"
          onClose={() => setPublishCase('closed')}
        />
      )}
    </header>
  )
}

function ResourceMenu({
  onOpenSkillLibrary,
  onOpenCaseLibrary,
  onOpenMediaLibrary,
  onOpenStoryboardTable,
  onOpenTasks,
  interactionEnabled,
}: {
  onOpenSkillLibrary?: () => void
  onOpenCaseLibrary?: () => void
  onOpenMediaLibrary?: () => void
  onOpenStoryboardTable?: () => void
  onOpenTasks?: () => void
  interactionEnabled: boolean
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const initialFocusRef = useRef<'first' | 'last'>('first')
  const hasResources = Boolean(
    onOpenSkillLibrary || onOpenCaseLibrary || onOpenMediaLibrary || onOpenStoryboardTable || onOpenTasks,
  )

  useEffect(() => {
    if (!open || !interactionEnabled) return
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
    const initialItem = initialFocusRef.current === 'last' ? items?.[items.length - 1] : items?.[0]
    initialItem?.focus()
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [open, interactionEnabled])

  if (!hasResources) return null

  function closeAndFocus() {
    setOpen(false)
    triggerRef.current?.focus()
  }

  function select(callback: () => void) {
    closeAndFocus()
    callback()
  }

  function onTriggerKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    initialFocusRef.current = event.key === 'ArrowUp' ? 'last' : 'first'
    setOpen(true)
  }

  function onMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeAndFocus()
      return
    }
    if (event.key === 'Tab') {
      closeAndFocus()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
    )
    if (items.length === 0) return
    event.preventDefault()
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : event.key === 'ArrowDown'
          ? (current + 1 + items.length) % items.length
          : (current - 1 + items.length) % items.length
    items[next]?.focus()
  }

  return (
    <div ref={rootRef} className="tb-menu-root">
      <Tooltip content="技能库、案例库、素材中心、分镜表与任务中心">
        <button
          ref={triggerRef}
          id="topbar-resource-trigger"
          type="button"
          className="tb-btn tb-menu-trigger"
          aria-label="创作资源"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls="topbar-resource-menu"
          onClick={() => {
            initialFocusRef.current = 'first'
            setOpen((value) => !value)
          }}
          onKeyDown={onTriggerKeyDown}
        >
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="7" height="7" rx="1.5" />
            <rect x="14" y="3" width="7" height="7" rx="1.5" />
            <rect x="3" y="14" width="7" height="7" rx="1.5" />
            <rect x="14" y="14" width="7" height="7" rx="1.5" />
          </svg>
          资源
          <svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="none">
            <path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </Tooltip>
      {open && (
        <div
          ref={menuRef}
          id="topbar-resource-menu"
          className="tb-menu"
          role="menu"
          aria-labelledby="topbar-resource-trigger"
          onKeyDown={onMenuKeyDown}
        >
          {onOpenSkillLibrary && (
            <ResourceMenuItem
              label="技能库"
              testId="topbar-skill-library"
              tour="topbar-skill-library"
              title="技能库：浏览技能模板，把它的提示词直接插进画布"
              onSelect={() => select(onOpenSkillLibrary)}
            />
          )}
          {onOpenCaseLibrary && (
            <ResourceMenuItem
              label="案例库"
              testId="topbar-case-library"
              tour="topbar-case-library"
              title="案例库：看参考包里的成片案例，一键转成创作提示词"
              onSelect={() => select(onOpenCaseLibrary)}
            />
          )}
          {onOpenMediaLibrary && (
            <ResourceMenuItem
              label="素材中心"
              testId="topbar-media-library"
              tour="topbar-media-library"
              title="素材中心：查找自己的图片、视频、音频，挑几项加进画布"
              onSelect={() => select(onOpenMediaLibrary)}
            />
          )}
          {onOpenStoryboardTable && (
            <ResourceMenuItem
              label="分镜表"
              testId="topbar-storyboard-table"
              tour="topbar-storyboard-table"
              title="分镜表：集中查看各镜头的画面、视频与提示词"
              onSelect={() => select(onOpenStoryboardTable)}
            />
          )}
          {onOpenTasks && (onOpenSkillLibrary || onOpenCaseLibrary || onOpenMediaLibrary || onOpenStoryboardTable) && (
            <div className="tb-menu-separator" role="separator" />
          )}
          {onOpenTasks && (
            <ResourceMenuItem
              label="任务中心"
              title="任务中心：查看生成历史、任务状态与失败原因"
              onSelect={() => select(onOpenTasks)}
            />
          )}
        </div>
      )}
    </div>
  )
}

function ResourceMenuItem({
  label,
  title,
  testId,
  tour,
  onSelect,
}: {
  label: string
  title: string
  testId?: string
  tour?: string
  onSelect: () => void
}) {
  return (
    <Tooltip content={title} className="ui-tooltip--block">
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        className="tb-menu-item"
        data-testid={testId}
        data-tour={tour}
        onClick={onSelect}
      >
        {label}
      </button>
    </Tooltip>
  )
}

function MenuItem({
  label,
  onClick,
  active,
  danger,
  onRename,
  onDelete,
}: {
  label: string
  onClick: () => void
  active?: boolean
  danger?: boolean
  onRename?: () => void
  onDelete?: () => void
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center' }}>
      <button
        onClick={onClick}
        style={{
        flex: 1,
        minWidth: 0,
        textAlign: 'left',
        padding: '8px 10px',
        border: 'none',
        borderRadius: 'var(--radius-control, 10px)',
        background: active ? 'var(--controls-bg, #20262b)' : 'transparent',
        color: danger ? 'var(--danger, #ef4444)' : active ? 'var(--text-primary, #f5f7fa)' : 'var(--text-secondary, #b2bbc5)',
        fontSize: 13,
        cursor: 'pointer',
      }}
      onMouseEnter={(e) => {
        if (!active) e.currentTarget.style.background = 'var(--controls-bg, #20262b)'
      }}
        onMouseLeave={(e) => {
          if (!active) e.currentTarget.style.background = 'transparent'
        }}
      >
        {label}
      </button>
      {onRename && <RenameButton onClick={onRename} name={label} />}
      {onDelete && <TrashButton onClick={onDelete} name={label} />}
    </div>
  )
}

/**
 * 账户菜单：顶栏右侧唯一的账户类入口。
 *
 * 之前「个人中心 / 齿轮设置 / 退出」是三个平级小按钮，视觉权重与「创作资源」
 * 「工作台」一样重，右侧一屏 5 个入口谁也不突出。现在合并成一枚「账户」按钮：
 * 个人中心点一下进、设置里的「重看引导 + 版本号」原样搬进菜单、退出登录单独
 * 放在底部并标成危险动作。功能一个没少，只是入口收敛。
 *
 * 交互与顶栏其它菜单一致：点外关闭、Esc 关闭并把焦点还给触发按钮、
 * `interactionEnabled=false`（弹窗/引导接管键盘时）不响应外点。
 */
function AccountMenu({
  onProfile,
  onReplayTour,
  onLogout,
  interactionEnabled = true,
}: {
  onProfile: () => void
  onReplayTour: () => void
  onLogout: () => void
  interactionEnabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const rootRef = useOutside(() => setOpen(false), interactionEnabled)

  function close(focusBack = false) {
    setOpen(false)
    if (focusBack) triggerRef.current?.focus()
  }

  function act(run: () => void) {
    close(true)
    run()
  }

  return (
    <div ref={rootRef} className="tb-menu-root">
      <button
        ref={triggerRef}
        type="button"
        data-testid="topbar-account"
        className="tb-btn tb-account-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="账户菜单"
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' && !open) {
            event.preventDefault()
            setOpen(true)
            requestAnimationFrame(() => {
              menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
            })
          }
        }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
          <circle cx="12" cy="8.5" r="3.4" />
          <path d="M4.8 20c.9-3.6 3.7-5.4 7.2-5.4s6.3 1.8 7.2 5.4" />
        </svg>
        账户
        <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>

      {open && (
        <div
          ref={menuRef}
          className="tb-menu tb-account-menu"
          role="menu"
          aria-label="账户"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              close(true)
            }
          }}
        >
          <button
            type="button"
            role="menuitem"
            className="tb-menu-item"
            data-testid="topbar-profile"
            onClick={() => act(onProfile)}
          >
            个人中心
          </button>

          <div className="tb-menu-separator" role="separator" />

          <button
            type="button"
            role="menuitem"
            className="tb-menu-item"
            onClick={() => act(onReplayTour)}
          >
            重新观看新手引导
          </button>
          <div className="tb-menu-meta" title={formatBuildDetail(BUILD_INFO)}>
            {formatBuildShort(BUILD_INFO)}
          </div>

          <div className="tb-menu-separator" role="separator" />

          <button
            type="button"
            role="menuitem"
            className="tb-menu-item tb-menu-item--danger"
            onClick={() => act(onLogout)}
          >
            退出登录
          </button>
        </div>
      )}
    </div>
  )
}

function RenameButton({ onClick, name }: { onClick: () => void; name: string }) {
  const [hover, setHover] = useState(false)
  return (
    <Tooltip content={`重命名 ${name}`}>
      <button
        onClick={(e) => {
          e.stopPropagation()
          onClick()
        }}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        aria-label={`重命名 ${name}`}
        style={{
          width: 26,
          height: 26,
          display: 'grid',
          placeItems: 'center',
          border: 'none',
          borderRadius: 'var(--radius-control, 10px)',
          background: hover ? 'var(--controls-bg, #20262b)' : 'transparent',
          color: hover ? 'var(--text-primary, #f5f7fa)' : 'var(--text-tertiary, #89949f)',
          cursor: 'pointer',
          flex: '0 0 auto',
        }}
      >
        <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 20h4l10-10a2.8 2.8 0 10-4-4L4 16z" />
          <path d="M13.5 6.5l4 4" />
        </svg>
      </button>
    </Tooltip>
  )
}

function TrashButton({ onClick, name }: { onClick: () => void; name: string }) {
  const [hover, setHover] = useState(false)
  return (
    <Tooltip content={`删除 ${name}`}>
      <button
        onClick={(e) => {
          e.stopPropagation()
          onClick()
        }}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        aria-label={`删除 ${name}`}
        style={{
          width: 26,
          height: 26,
          marginRight: 4,
          display: 'grid',
          placeItems: 'center',
          border: 'none',
          borderRadius: 'var(--radius-control, 10px)',
          background: hover ? 'color-mix(in srgb, var(--danger, #ef4444) 14%, transparent)' : 'transparent',
          color: hover ? 'var(--danger, #ef4444)' : 'var(--text-tertiary, #89949f)',
          cursor: 'pointer',
          flex: '0 0 auto',
        }}
      >
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6" />
        </svg>
      </button>
    </Tooltip>
  )
}

const menuStyle: React.CSSProperties = {
  position: 'absolute',
  top: 38,
  left: 0,
  width: 190,
  padding: 6,
  borderRadius: 'var(--radius-md, 12px)',
  background: 'var(--float-bg, #191e22)',
  border: '1px solid var(--border-l2, #ffffff1c)',
  boxShadow: '0 16px 40px rgba(0,0,0,0.6)',
  zIndex: 'var(--z-overlay, 90)',
}

const divider: React.CSSProperties = {
  height: 1,
  background: 'var(--border-l1, #ffffff12)',
  margin: '5px 0',
}

const SAVE_TONE_COLOR: Record<string, string> = {
  ok: 'var(--text-tertiary, #89949f)',
  muted: 'var(--text-tertiary, #89949f)',
  warn: 'var(--warning, #f59e0b)',
  danger: 'var(--danger, #ef4444)',
}

/**
 * 保存状态提示。
 *
 * 以前这里用 `dirty ? '保存中…' : '已保存'` 推导，保存失败时会永远停在"保存中…"，
 * 等于对用户说谎。现在状态来自真实保存结果，失败给原因与重试入口；
 * 本机草稿写不进去也要如实说出来，不能假装本地已备份。
 */
function SaveStatusHint({
  dirty, saveStatus, saveAttempts, onRetry, draftStatus, draftError,
}: {
  dirty: boolean
  saveStatus: import('@/store/saveState').SaveStatus
  saveAttempts: number
  onRetry: () => void | Promise<void>
  draftStatus: 'idle' | 'written' | 'failed' | 'unavailable'
  draftError: string
}) {
  const view = describeSaveStatus({ dirty, saveStatus, saveAttempts })
  const draftBroken = draftStatus === 'failed' || draftStatus === 'unavailable'
  return (
    <span className="tb-save" style={{ marginLeft: 4 }}>
      <Tooltip content={view.text}>
        <span className="tb-save-text" tabIndex={0} style={{ color: SAVE_TONE_COLOR[view.tone] }}>
          {view.text}
        </span>
      </Tooltip>
      {view.canRetry && (
        <Tooltip content="立即重试保存">
          <button
            className="tb-save-retry"
            onClick={() => void onRetry()}
            style={{
              height: 20,
              padding: '0 7px',
              borderRadius: 'var(--radius-control, 10px)',
              border: '1px solid var(--border-l2, #ffffff1c)',
              background: 'transparent',
              color: 'var(--text-secondary, #b2bbc5)',
              fontSize: 11,
              cursor: 'pointer',
            }}
          >
            重试
          </button>
        </Tooltip>
      )}
      {draftBroken && (
        <Tooltip content={draftError || '本机备份未写入'}>
          <span className="tb-draft-error" tabIndex={0} style={{ color: 'var(--warning, #f59e0b)' }}>
            {draftError || '本机备份未写入'}
          </span>
        </Tooltip>
      )}
    </span>
  )
}

const flowButton: React.CSSProperties = {
  height: 30, padding: '0 12px', borderRadius: 'var(--radius-control, 10px)', fontSize: 12, cursor: 'pointer',
}
