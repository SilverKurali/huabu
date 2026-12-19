import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { closeProjectShare, openProjectShare, setProjectFolder, type ShareInfo } from '@/api/client'
import { useAsset } from '@/api/useAsset'
import { FormDialog } from '@/components/FormDialog'
import { useDialogFocus } from '@/components/useDialogFocus'
import CollaboratorDialog from '@/project/CollaboratorDialog'
import { useProjectStore } from '@/project/store'
import ProjectOverview from '@/project/ProjectOverview'
import PublishDialog from '@/project/PublishDialog'
import { useTheme } from '@/theme/ThemeProvider'

import './ProjectsView.css'

/**
 * 项目工作台：登录后的第一屏。
 *
 * 只展示接口真实给出的信息（id / name / folder / coverAssetId）：没有封面就保留首字，
 * 不编造最近修改时间或完成度，也不为每张卡额外请求画布列表。
 * 品牌名与标记来自 useTheme，白标换名/换色不需要改这里。
 */
export default function ProjectsView({
  onLogout,
  onOpenTasks,
}: {
  onLogout: () => void
  /** 任务中心入口（与画布页共用同一个弹窗） */
  onOpenTasks?: () => void
}) {
  const theme = useTheme()
  const projects = useProjectStore((s) => s.projects)
  const loadProjects = useProjectStore((s) => s.loadProjects)
  const openProject = useProjectStore((s) => s.openProject)
  const newProject = useProjectStore((s) => s.newProject)
  const duplicateProject = useProjectStore((s) => s.duplicateProject)
  const removeProject = useProjectStore((s) => s.removeProject)
  const goMarket = useProjectStore((s) => s.goMarket)
  const goCharacters = useProjectStore((s) => s.goCharacters)
  const goRecycle = useProjectStore((s) => s.goRecycle)
  const goExplore = useProjectStore((s) => s.goExplore)
  const goEvents = useProjectStore((s) => s.goEvents)
  const goCourses = useProjectStore((s) => s.goCourses)
  const goVoices = useProjectStore((s) => s.goVoices)
  const goProfile = useProjectStore((s) => s.goProfile)
  const loading = useProjectStore((s) => s.loading)
  const error = useProjectStore((s) => s.error)

  /**
   * 正在处理的项目 id（或 'new'）。
   *
   * state 负责渲染（按钮文案/禁用），ref 负责并发互斥：
   * 连续双击或两个动作同时点下时，只有第一个能真正发请求。
   */
  const [busyId, setBusyId] = useState<string | null>(null)
  const busyRef = useRef<string | null>(null)
  /** 单个操作自己的失败原因（新建/删除抛错时不吞掉，也不冒充列表为空） */
  const [actionError, setActionError] = useState('')
  const [deletingProject, setDeletingProject] = useState<{ id: string; name: string } | null>(null)
  const [folderProject, setFolderProject] = useState<{ id: string; current: string } | null>(null)
  /** 正在看总览的项目（null = 没开）；同一时刻只开一个 */
  const [overviewProject, setOverviewProject] = useState<{ id: string; name: string } | null>(null)
  /** 正在发布的项目（null = 没开发布对话框） */
  const [publishingProject, setPublishingProject] = useState<{ id: string; name: string } | null>(null)
  /** 正在展示分享链接的项目（null = 没开） */
  const [shareInfo, setShareInfo] = useState<{ project: { id: string; name: string }; info: ShareInfo } | null>(null)
  /** 停止分享的二次确认：链接一停就失效，不给"点错了也还能撤回"的错觉 */
  const [confirmCloseShare, setConfirmCloseShare] = useState(false)
  const [closingShare, setClosingShare] = useState(false)
  const [shareCopied, setShareCopied] = useState(false)
  const shareCopyTimerRef = useRef<number | null>(null)
  const shareUrlRef = useRef<HTMLInputElement>(null)
  const closeShareModal = useCallback(() => {
    setConfirmCloseShare(false)
    setShareCopied(false)
    if (shareCopyTimerRef.current !== null) {
      window.clearTimeout(shareCopyTimerRef.current)
      shareCopyTimerRef.current = null
    }
    setShareInfo(null)
  }, [])
  const shareDialogFocus = useDialogFocus<HTMLDivElement>({
    onClose: closeShareModal,
    initialFocusRef: shareUrlRef,
    open: shareInfo !== null,
  })

  /** 已被用户确认过的列表错误：同一条不再反复弹 */
  const [dismissedError, setDismissedError] = useState('')
  const [collaboratingProject, setCollaboratingProject] = useState<{ id: string; name: string } | null>(null)
  /** 文件夹筛选（'' = 全部，'__ungrouped__' = 未分组）与快速搜索（项目数 ≥ 2 时显示） */
  const [selectedFolder, setSelectedFolder] = useState('')
  const [searchQuery, setSearchQuery] = useState('')

  useEffect(() => {
    void loadProjects()
  }, [loadProjects])

  useEffect(
    () => () => {
      if (shareCopyTimerRef.current !== null) window.clearTimeout(shareCopyTimerRef.current)
    },
    [],
  )

  /** 抢占一次操作权：同一时刻只允许一个新建/打开/删除在飞 */
  const beginBusy = useCallback((id: string) => {
    if (busyRef.current) return false
    busyRef.current = id
    setBusyId(id)
    return true
  }, [])

  const endBusy = useCallback(() => {
    busyRef.current = null
    setBusyId(null)
  }, [])

  const empty = projects.length === 0
  /** 列表一个都没有、并且有错误：这是失败，不是「还没有项目」 */
  const blockingError = Boolean(error) && empty && !loading
  const brandName = theme.brand.name || '创作工作台'
  const brandMark = (theme.brand.name || '创').trim().charAt(0).toUpperCase()

  const folders = useMemo(() => {
    const seen = new Set<string>()
    for (const p of projects) {
      const f = p.folder.trim()
      if (f) seen.add(f)
    }
    return [...seen]
  }, [projects])

  const hasUngrouped = useMemo(
    () => folders.length > 0 && projects.some((p) => !p.folder.trim()),
    [folders.length, projects],
  )

  const activeFolder = selectedFolder === '__ungrouped__'
    ? (hasUngrouped ? '__ungrouped__' : '')
    : (selectedFolder && folders.includes(selectedFolder) ? selectedFolder : '')

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return projects.filter((p) => {
      const folder = p.folder.trim()
      if (activeFolder === '__ungrouped__' && folder) return false
      if (activeFolder && activeFolder !== '__ungrouped__' && folder !== activeFolder) return false
      if (q && !p.name.toLowerCase().includes(q) && !folder.toLowerCase().includes(q)) return false
      return true
    })
  }, [activeFolder, projects, searchQuery])

  const isFiltered = Boolean(activeFolder || searchQuery.trim())

  const handleOpen = useCallback(async (id: string) => {
    if (!beginBusy(id)) return
    setActionError('')
    try {
      await openProject(id)
    } catch (err) {
      setActionError(err instanceof Error && err.message ? err.message : '打开项目失败')
    } finally {
      endBusy()
    }
  }, [beginBusy, endBusy, openProject])

  const handleNew = useCallback(async () => {
    if (!beginBusy('new')) return
    setActionError('')
    try {
      await newProject()
    } catch (err) {
      setActionError(err instanceof Error && err.message ? err.message : '新建项目失败')
    } finally {
      endBusy()
    }
  }, [beginBusy, endBusy, newProject])

  const handleDelete = useCallback((id: string, name: string) => {
    setDeletingProject({ id, name })
  }, [])

  const confirmDelete = useCallback(async () => {
    if (!deletingProject || !beginBusy(deletingProject.id)) return
    setActionError('')
    try {
      await removeProject(deletingProject.id)
    } finally {
      endBusy()
    }
  }, [beginBusy, deletingProject, endBusy, removeProject])

  const handleShare = useCallback(async (id: string, name: string) => {
    if (!beginBusy(id)) return
    setActionError('')
    try {
      const info = await openProjectShare(id)
      setShareInfo({ project: { id, name }, info })
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '开启分享失败')
    } finally {
      endBusy()
    }
  }, [beginBusy, endBusy])

  const handleCopyShareUrl = useCallback(async (url: string) => {
    let ok = false
    try {
      await navigator.clipboard.writeText(url)
      ok = true
    } catch {
      try {
        const input = shareUrlRef.current
        if (input) {
          input.select()
          ok = document.execCommand('copy')
        }
      } catch {
        ok = false
      }
    }
    if (!ok) return
    setShareCopied(true)
    if (shareCopyTimerRef.current !== null) window.clearTimeout(shareCopyTimerRef.current)
    shareCopyTimerRef.current = window.setTimeout(() => {
      setShareCopied(false)
      shareCopyTimerRef.current = null
    }, 2000)
  }, [])

  const handleCloseShare = useCallback(async () => {
    if (!shareInfo || closingShare) return
    setClosingShare(true)
    setActionError('')
    try {
      await closeProjectShare(shareInfo.project.id)
      closeShareModal()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '停止分享失败')
    } finally {
      setClosingShare(false)
    }
  }, [closeShareModal, closingShare, shareInfo])

  const handleDuplicate = useCallback(async (id: string) => {
    if (!beginBusy(id)) return
    setActionError('')
    try {
      await duplicateProject(id)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '复制项目失败')
    } finally {
      endBusy()
    }
  }, [beginBusy, endBusy, duplicateProject])

  const handleMoveFolder = useCallback((id: string, current: string) => {
    setActionError('')
    setFolderProject({ id, current })
  }, [])

  const confirmMoveFolder = useCallback(async (folder: string) => {
    if (!folderProject || !beginBusy(folderProject.id)) return
    try {
      await setProjectFolder(folderProject.id, folder.trim())
      await useProjectStore.getState().loadProjects()
    } finally {
      endBusy()
    }
  }, [beginBusy, endBusy, folderProject])

  return (
    <div className="pw-shell">
      <aside className="pw-rail" aria-label="项目导航">
        <div className="pw-brand">
          <span className="pw-brand-mark" aria-hidden="true">
            {theme.brand.logoUrl
              ? <img src={theme.brand.logoUrl} alt="" />
              : brandMark}
          </span>
          <span className="pw-brand-name" title={brandName}>{brandName}</span>
        </div>

        <nav className="pw-nav" aria-label="主导航">
          <div className="pw-nav-group">
            <div className="pw-nav-group-label">创作</div>
            <button
              type="button"
              className="pw-nav-item"
              aria-current="page"
              aria-label="全部项目"
              onClick={() => void loadProjects()}
            >
              <ProjectsIcon />
              <span className="pw-nav-label">全部项目</span>
            </button>
            <button
              type="button"
              className="pw-nav-item"
              aria-label="音色库"
              onClick={goVoices}
            >
              <VoiceIcon />
              <span className="pw-nav-label">音色库</span>
            </button>
            <button
              type="button"
              className="pw-nav-item"
              aria-label="回收站"
              onClick={goRecycle}
            >
              <RecycleIcon />
              <span className="pw-nav-label">回收站</span>
            </button>
          </div>

          <div className="pw-nav-group">
            <div className="pw-nav-group-label">发现与社区</div>
            <button
              type="button"
              className="pw-nav-item"
              aria-label="广场"
              onClick={goExplore}
            >
              <ExploreIcon />
              <span className="pw-nav-label">广场</span>
            </button>
            <button
              type="button"
              className="pw-nav-item"
              aria-label="模板市场"
              onClick={goMarket}
            >
              <MarketIcon />
              <span className="pw-nav-label">模板市场</span>
            </button>
            <button
              type="button"
              className="pw-nav-item"
              aria-label="角色社区"
              onClick={goCharacters}
            >
              <CharacterIcon />
              <span className="pw-nav-label">角色社区</span>
            </button>
            <button
              type="button"
              className="pw-nav-item"
              aria-label="活动"
              onClick={goEvents}
            >
              <EventIcon />
              <span className="pw-nav-label">活动</span>
            </button>
            <button
              type="button"
              className="pw-nav-item"
              aria-label="学院"
              onClick={goCourses}
            >
              <CourseIcon />
              <span className="pw-nav-label">学院</span>
            </button>
          </div>

          <div className="pw-nav-group">
            <div className="pw-nav-group-label">账户与记录</div>
            <button
              type="button"
              className="pw-nav-item"
              aria-label="个人中心"
              onClick={goProfile}
            >
              <ProfileIcon />
              <span className="pw-nav-label">个人中心</span>
            </button>
            {onOpenTasks && (
              <button
                type="button"
                className="pw-nav-item"
                aria-label="任务中心"
                onClick={onOpenTasks}
              >
                <TasksIcon />
                <span className="pw-nav-label">任务中心</span>
              </button>
            )}
          </div>
        </nav>

        <div className="pw-rail-foot">
          <button type="button" className="pw-nav-item" aria-label="退出" onClick={onLogout}>
            <ExitIcon />
            <span className="pw-nav-label">退出</span>
          </button>
        </div>
      </aside>

      <main className="pw-main">
        <div className="pw-main-inner">
          <header className="pw-head">
            <div>
              <h1 className="pw-title">创作工作台</h1>
              <p className="pw-sub">从想法到画面，在画布中连接你的创作</p>
            </div>
            <div className="pw-actions">
              <button
                type="button"
                className="pw-btn pw-btn--primary"
                aria-label="新建项目"
                onClick={() => void handleNew()}
                disabled={busyId !== null}
                aria-busy={busyId === 'new'}
              >
                {busyId === 'new' ? '正在创建…' : '+ 新建项目'}
              </button>
            </div>
          </header>

          <section aria-labelledby="pw-projects-title">
            <div className="pw-section-head">
              <h2 className="pw-section-title" id="pw-projects-title">全部项目</h2>
              {!empty && (
                <span className="pw-count">
                  {isFiltered ? `${filteredProjects.length} / ${projects.length} 个` : `${projects.length} 个`}
                </span>
              )}
            </div>

            {projects.length >= 2 && (
              <div className="pw-toolbar">
                <div className="pw-search-wrap">
                  <input
                    type="search"
                    className="pw-search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="搜索项目或文件夹…"
                    aria-label="搜索项目"
                  />
                </div>
                {folders.length > 0 && (
                  <div className="pw-filter-chips" role="group" aria-label="按文件夹筛选">
                    <button
                      type="button"
                      className={`pw-chip${activeFolder === '' ? ' is-active' : ''}`}
                      aria-pressed={activeFolder === ''}
                      onClick={() => setSelectedFolder('')}
                    >
                      全部
                    </button>
                    {folders.map((folder) => (
                      <button
                        key={folder}
                        type="button"
                        className={`pw-chip${activeFolder === folder ? ' is-active' : ''}`}
                        aria-pressed={activeFolder === folder}
                        onClick={() => setSelectedFolder(folder)}
                      >
                        {folder}
                      </button>
                    ))}
                    {hasUngrouped && (
                      <button
                        type="button"
                        className={`pw-chip${activeFolder === '__ungrouped__' ? ' is-active' : ''}`}
                        aria-pressed={activeFolder === '__ungrouped__'}
                        onClick={() => setSelectedFolder('__ungrouped__')}
                      >
                        未分组
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {actionError && (
              <div className="pw-banner" role="alert">
                <span className="pw-banner-text">{actionError}</span>
                <button
                  type="button"
                  className="pw-btn pw-btn--quiet"
                  onClick={() => setActionError('')}
                >
                  知道了
                </button>
              </div>
            )}

            {error && !blockingError && error !== dismissedError && (
              <div className="pw-banner" role="status">
                <span className="pw-banner-text">{error}</span>
                <button
                  type="button"
                  className="pw-btn pw-btn--quiet"
                  onClick={() => setDismissedError(error)}
                >
                  知道了
                </button>
              </div>
            )}

            {loading && empty && (
              <div className="pw-state pw-state--loading" role="status">
                <span className="pw-spinner" aria-hidden="true" />
                <span className="pw-state-text">正在读取项目…</span>
              </div>
            )}

            {blockingError && (
              <div className="pw-state pw-state--error" role="alert">
                <span className="pw-state-title">项目列表没能加载</span>
                <span className="pw-state-text">{error}</span>
                <button type="button" className="pw-btn" onClick={() => void loadProjects()}>
                  重试
                </button>
              </div>
            )}

            {!loading && !blockingError && empty && (
              <div className="pw-state">
                <span className="pw-state-title">还没有项目</span>
                <span className="pw-state-text">
                  新建一个项目，第一张画布会自动建好；节点、生成结果和积分消耗都留在这个项目里。
                </span>
                <button
                  type="button"
                  className="pw-btn pw-btn--primary"
                  onClick={() => void handleNew()}
                  disabled={busyId !== null}
                >
                  创建第一个项目
                </button>
              </div>
            )}

            {!empty && filteredProjects.length === 0 && (
              <div className="pw-state">
                <span className="pw-state-title">没有匹配的项目</span>
                <span className="pw-state-text">
                  当前筛选或搜索条件下没有找到项目，试试调整关键词或切换文件夹。
                </span>
                <button
                  type="button"
                  className="pw-btn"
                  onClick={() => {
                    setSelectedFolder('')
                    setSearchQuery('')
                  }}
                >
                  清除筛选
                </button>
              </div>
            )}

            {!empty && filteredProjects.length > 0 && (
              <ul className="pw-grid" role="list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {filteredProjects.map((project) => (
                  <li key={project.id} className="pw-card" aria-busy={busyId === project.id}>
                    <div
                      className={`pw-card-main${busyId !== null ? ' is-busy' : ''}`}
                      onClick={() => {
                        if (busyId === null) void handleOpen(project.id)
                      }}
                    >
                      <ProjectCover name={project.name} assetId={project.coverAssetId} />
                      <div className="pw-card-copy">
                        <div className="pw-card-head">
                          <div className="pw-card-name" title={project.name}>{project.name}</div>
                          {project.folder && (
                            <span className="pw-card-folder" title={`文件夹：${project.folder}`}>
                              {project.folder}
                            </span>
                          )}
                        </div>
                        <div className="pw-card-kind">画布项目</div>
                      </div>
                    </div>
                    <div className="pw-card-foot">
                      {/* 打开是当前卡片的主路径；页头新建项目仍是全页唯一实心主操作 */}
                      <button
                        type="button"
                        className="pw-open pw-open--primary"
                        onClick={() => void handleOpen(project.id)}
                        disabled={busyId !== null}
                      >
                        {busyId === project.id ? '正在打开…' : '打开画布'}
                      </button>
                      {/* 六个低频操作 + 危险的删除收进菜单：卡面上不再长一排痘 */}
                      <MoreMenu label={`项目「${project.name}」的更多操作`} disabled={busyId !== null}>
                        <button
                          type="button"
                          className="pw-menu-item"
                          aria-label={`查看项目「${project.name}」的总览`}
                          onClick={() => setOverviewProject({ id: project.id, name: project.name })}
                        >
                          总览
                        </button>
                        <button
                          type="button"
                          className="pw-menu-item"
                          aria-label={`发布项目「${project.name}」为模板`}
                          onClick={() => setPublishingProject({ id: project.id, name: project.name })}
                        >
                          发布为模板
                        </button>
                        <button
                          type="button"
                          className="pw-menu-item"
                          aria-label={`分享项目「${project.name}」`}
                          onClick={() => void handleShare(project.id, project.name)}
                        >
                          分享
                        </button>
                        <button
                          type="button"
                          className="pw-menu-item"
                          aria-label={`复制项目「${project.name}」`}
                          onClick={() => void handleDuplicate(project.id)}
                        >
                          复制项目
                        </button>
                        <button
                          type="button"
                          className="pw-menu-item"
                          aria-label={`移动项目「${project.name}」到文件夹`}
                          onClick={() => void handleMoveFolder(project.id, project.folder)}
                        >
                          移动到文件夹
                        </button>
                        <button
                          type="button"
                          className="pw-menu-item"
                          aria-label={`管理项目「${project.name}」的协作者`}
                          onClick={() => setCollaboratingProject({ id: project.id, name: project.name })}
                        >
                          协作
                        </button>
                        <div className="pw-menu-divider" />
                        <button
                          type="button"
                          className="pw-menu-item pw-menu-item--danger"
                          aria-label={`删除项目「${project.name}」`}
                          onClick={() => void handleDelete(project.id, project.name)}
                        >
                          删除项目
                        </button>
                      </MoreMenu>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </main>
      {overviewProject && (
        <ProjectOverview
          projectId={overviewProject.id}
          onClose={() => setOverviewProject(null)}
          onOpenCanvas={(canvasId) => {
            /**
             * 打开某一集：沿用既有导航链路。
             * `openCanvas` 要求 `projectId` 已经就位（它只在项目内切画布），
             * 所以先 `openProject` 进项目，再切到目标那一集 —— 不在这里另写跳转。
             */
            const projectId = overviewProject.id
            setOverviewProject(null)
            void (async () => {
              await useProjectStore.getState().openProject(projectId)
              await useProjectStore.getState().openCanvas(canvasId)
            })()
          }}
        />
      )}
      {publishingProject && (
        <PublishDialog
          projectId={publishingProject.id}
          projectName={publishingProject.name}
          onClose={() => setPublishingProject(null)}
        />
      )}
      {shareInfo && (
        <div {...shareDialogFocus} className="pw-modal" role="dialog" aria-modal="true" aria-label="分享链接">
          <div className="pw-modal-card">
            <h2 className="pw-modal-title">分享「{shareInfo.project.name}」</h2>
            <p className="pw-modal-hint">任何人打开下面的链接都能查看这个项目的成片，无需登录。</p>
            <input
              ref={shareUrlRef}
              className="pw-modal-url"
              readOnly
              value={`${window.location.origin}${shareInfo.info.share_url}`}
              onFocus={(e) => e.currentTarget.select()}
              aria-label="分享链接"
            />
            {confirmCloseShare && (
              <p className="pw-modal-hint" role="alert" data-testid="close-share-warning">
                停止后这个链接立刻失效，已经打开的人刷新也看不到内容了。
              </p>
            )}
            <div className="pw-modal-actions">
              {confirmCloseShare ? (
                <>
                  <button
                    type="button"
                    className="pw-btn pw-btn--quiet"
                    data-testid="close-share-confirm"
                    disabled={closingShare}
                    onClick={() => void handleCloseShare()}
                  >
                    {closingShare ? '停止中…' : '确认停止分享'}
                  </button>
                  <button
                    type="button"
                    className="pw-btn pw-btn--quiet"
                    onClick={() => setConfirmCloseShare(false)}
                  >
                    取消
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="pw-btn pw-btn--primary"
                    onClick={() => void handleCopyShareUrl(`${window.location.origin}${shareInfo.info.share_url}`)}
                  >
                    {shareCopied ? '已复制' : '复制链接'}
                  </button>
                  <button
                    type="button"
                    className="pw-btn pw-btn--quiet"
                    data-testid="close-share-start"
                    onClick={() => setConfirmCloseShare(true)}
                  >
                    停止分享
                  </button>
                  <button
                    type="button"
                    className="pw-btn pw-btn--quiet"
                    onClick={closeShareModal}
                  >
                    关闭
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
      {collaboratingProject && (
        <CollaboratorDialog
          projectId={collaboratingProject.id}
          projectName={collaboratingProject.name}
          onClose={() => setCollaboratingProject(null)}
        />
      )}
      {deletingProject && (
        <FormDialog
          mode="confirm"
          title="删除项目"
          description={`将项目「${deletingProject.name}」移入回收站？删除后可在回收站中随时恢复。`}
          confirmLabel="删除项目"
          busyLabel="删除中…"
          errorFallback="删除项目失败"
          onSubmit={confirmDelete}
          onClose={() => setDeletingProject(null)}
        />
      )}
      {folderProject && (
        <FormDialog
          mode="text"
          title="移动到文件夹"
          description="移动到文件夹（留空 = 取消分组）："
          label="文件夹名称"
          initialValue={folderProject.current}
          confirmLabel="移动"
          busyLabel="移动中…"
          errorFallback="移动失败"
          onSubmit={confirmMoveFolder}
          onClose={() => setFolderProject(null)}
        />
      )}
    </div>
  )
}

function ProjectCover({ name, assetId }: { name: string; assetId?: string | null }) {
  const asset = useAsset(assetId ?? undefined)
  const [failedUrl, setFailedUrl] = useState<string>()
  const url = asset?.type === 'image' ? asset.url : undefined

  if (!assetId || !url || failedUrl === url) {
    return (
      <span className="pw-card-symbol" aria-hidden="true">
        {(name.trim().charAt(0) || '创').toUpperCase()}
      </span>
    )
  }

  return (
    <img
      className="pw-card-cover"
      src={url}
      alt={`项目「${name}」的封面`}
      width={58}
      height={58}
      onError={() => setFailedUrl(url)}
    />
  )
}

/**
 * 项目卡的「更多操作」菜单：低频操作（总览/发布/分享/复制/移动/协作）和
 * 危险的删除都收在这里，卡面上只留唯一的主操作。轻量自建（外点/Esc 关闭），
 * 不为这一个菜单引入组件库。
 */
function MoreMenu({
  label,
  disabled,
  children,
}: {
  label: string
  disabled?: boolean
  children: React.ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [flipUp, setFlipUp] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  // 默认向下弹；菜单底缘出视口就翻到按钮上方（最后一行卡片/短窗口场景）
  useEffect(() => {
    if (!open) return
    const raf = requestAnimationFrame(() => {
      const menu = ref.current?.querySelector<HTMLElement>('.pw-menu')
      if (!menu) return
      setFlipUp(menu.getBoundingClientRect().bottom > window.innerHeight - 8)
    })
    return () => cancelAnimationFrame(raf)
  }, [open])

  return (
    <div className="pw-more" ref={ref} data-testid="pw-more">
      <button
        type="button"
        className="pw-more-trigger"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        title="更多操作"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="1.8" />
          <circle cx="12" cy="12" r="1.8" />
          <circle cx="19" cy="12" r="1.8" />
        </svg>
      </button>
      {open && (
        <div className={`pw-menu${flipUp ? ' pw-menu--up' : ''}`} role="menu" aria-label={label}>
          {children}
        </div>
      )}
    </div>
  )
}

const iconProps = {
  width: 16,
  height: 16,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
}

function ProjectsIcon() {
  return (
    <svg {...iconProps}>
      <path d="M3 7.5A2.5 2.5 0 015.5 5h3.2c.6 0 1.2.25 1.6.7l1 1.2h6.2A2.5 2.5 0 0120 9.4v7.1A2.5 2.5 0 0117.5 19h-12A2.5 2.5 0 013 16.5z" />
    </svg>
  )
}

function MarketIcon() {
  return (
    <svg {...iconProps}>
      <rect x="4" y="4" width="7" height="7" rx="1.5" />
      <rect x="13" y="4" width="7" height="7" rx="1.5" />
      <rect x="4" y="13" width="7" height="7" rx="1.5" />
      <rect x="13" y="13" width="7" height="7" rx="1.5" />
    </svg>
  )
}

function ExploreIcon() {
  return (
    <svg {...iconProps}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M15.5 8.5l-2 5-5 2 2-5z" />
    </svg>
  )
}

function CharacterIcon() {
  return (
    <svg {...iconProps}>
      <circle cx="12" cy="8" r="3.2" />
      <path d="M5.5 19c1-3.2 3.4-5 6.5-5s5.5 1.8 6.5 5" />
    </svg>
  )
}

function RecycleIcon() {
  return (
    <svg {...iconProps}>
      <path d="M4 7h11l-1.5 5H5.5z" />
      <path d="M8 7V5.5A1.5 1.5 0 019.5 4H17" />
      <path d="M6 12v3a3 3 0 003 3h1" />
    </svg>
  )
}

function EventIcon() {
  return (
    <svg {...iconProps}>
      <path d="M5 4h11v5a4 4 0 01-4 4h-3a4 4 0 01-4-4V4z" />
      <path d="M16 6h2a2 2 0 012 2v1a3 3 0 01-3 3h-1" />
      <path d="M9 13v4M6 21h6" />
    </svg>
  )
}

function CourseIcon() {
  return (
    <svg {...iconProps}>
      <path d="M4 5a2 2 0 012-2h13v18H6a2 2 0 01-2-2V5z" />
      <path d="M4 19a2 2 0 012-2h13" />
      <path d="M9 7h6M9 11h6" />
    </svg>
  )
}

function VoiceIcon() {
  return (
    <svg {...iconProps}>
      <path d="M4 12a8 8 0 0116 0" />
      <rect x="8" y="3" width="8" height="12" rx="4" />
      <path d="M12 19v2M8 21h8" />
    </svg>
  )
}

function ProfileIcon() {
  return (
    <svg {...iconProps}>
      <circle cx="12" cy="8" r="3.2" />
      <path d="M5 19.5a7 7 0 0114 0" />
    </svg>
  )
}

function TasksIcon() {
  return (
    <svg {...iconProps}>
      <path d="M4 7h10M4 12h10M4 17h6" />
      <path d="M17.5 12.5l1.8 1.8 3-3.4" />
    </svg>
  )
}

function ExitIcon() {
  return (
    <svg {...iconProps}>
      <path d="M15 4h3a2 2 0 012 2v12a2 2 0 01-2 2h-3" />
      <path d="M10 8l-4 4 4 4M6 12h9" />
    </svg>
  )
}
