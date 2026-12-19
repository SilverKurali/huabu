import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'

import {
  CASE_PAGE_SIZE,
  fetchCaseCatalog,
  type CaseCatalogPage,
  type CaseSummary,
} from '@/api/client'
import { useCanvasStore } from '@/store/canvas'

import {
  AUTH_EXPIRED_HINT,
  EMPTY_HINT,
  FINAL_OUTPUT_LABEL,
  LIST_FAILED_HINT,
  NO_MATCH_HINT,
  SEARCH_DEBOUNCE_MS,
  SEARCH_MAX_LENGTH,
  composeCasePrompt,
  insertPosition,
  isAuthExpired,
  likeText,
  pageCount,
  publishedText,
  rangeText,
  searchTooLong,
  splitTags,
} from './casePrompt'
import { buildWorkflowGraph, centerWorkflowOrigin, channelOf, workflowKindSummary } from './workflowInsert'

import './CaseLibraryDialog.css'
import { useCaseMediaUrl } from '@/api/useCaseMediaUrl'

/**
 * 「案例库」：看别人用同类工具做出的成片，觉得方向对就一键把参考变成提示词。
 *
 * 三条边界（对应契约 §5.2）：
 * 1. **只读参考，不搬运**：封面/成片都是竞品 CDN 上的 URL，窗口里不内嵌 `<video>`/`<img>` 播放器，
 *    成片只给一个文案链接；封面加载失败就静默留白，绝不让裂图标占位。
 * 2. **插入是纯文本**：点「插入到画布」建一个 `text` 节点，标题＝案例名，提示词由
 *    `composeCasePrompt(item)` 纯函数给出（名称/描述/标签）。走 store 的一次
 *    `addFilledNode`，所以一次撤销就能整条撤回。插完不关窗，用户还能接着挑。
 * 3. **错误不得伪装成空列表**：失败给「重试」，401 单独说"登录状态已失效"，
 *    搜索无结果和"库里真的没有"用两套中文文案分开说。
 *
 * 所有在飞请求都在 effect 清理里作废：切标签/翻页/搜索/关窗之后，晚到的响应一律不写状态。
 *
 * 观感按 `docs/design/2026-12-01-dialog-pattern.md` 的「选卡片 → 答一句 → 结果预览」走：
 * 上面一排带数量的分类 chip、中间是案例卡片、右侧是「这一条 + 插入后画布上会出现什么」的链路预览。
 * 这次只动排版与措辞，请求参数、store 动作、状态机一行没改。
 */
/**
 * 画布可视区域的中心（flow 坐标）。
 *
 * React Flow 的容器（``.react-flow``）就是节点真正能落的区域，它已经排除了右侧面板；
 * ``viewport`` 是容器内偏移，所以 ``(容器中心 - 平移) / 缩放`` 就是 flow 坐标。
 * 量不到容器时退回窗口中心（老行为），不让测量失败把插入卡死。
 */
function flowAreaCenter(viewport: { x: number; y: number; zoom: number }): { x: number; y: number } {
  const rect = document.querySelector<HTMLElement>('.react-flow')?.getBoundingClientRect()
  const zoom = viewport.zoom || 1
  if (!rect || rect.width === 0 || rect.height === 0) {
    return insertPosition(viewport, { width: window.innerWidth, height: window.innerHeight })
  }
  return {
    x: (rect.width / 2 - viewport.x) / zoom,
    y: (rect.height / 2 - viewport.y) / zoom,
  }
}

export interface CaseLibraryDialogProps {
  onClose: () => void
}

/** 焦点环：窗口内所有可聚焦控件（含「看成片」外链） */
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'

type ListStatus = 'loading' | 'ready' | 'error'
type Notice = { tone: 'ok' | 'error'; text: string }

/**
 * 卡片上的一句话说明：只取描述的第一行。
 *
 * 描述里常常带换行（别人写故事梗概的习惯），整段塞进卡片会变成一面文字墙；
 * 取第一行 + CSS 两行截断，卡片高度就齐整了。纯展示，不影响插入的提示词。
 */
function oneLine(text: string | null | undefined): string {
  const lines = (text ?? '').split('\n')
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.length > 0) return trimmed
  }
  return ''
}

export function CaseLibraryDialog({ onClose }: CaseLibraryDialogProps) {
  const [searchDraft, setSearchDraft] = useState('')
  const [query, setQuery] = useState('')
  /** 空串＝「全部」；非空时是标签的 label（服务端按 label 精确匹配） */
  const [tag, setTag] = useState('')
  // 19 个分类全铺开会吃掉近 80px 高度、最底下一行还是 8px 小字；
  // 默认只露前 8 个，其余收进「更多分类」。已选中的分类即使被折叠也保持可见，
  // 否则用户看不到自己当前筛的是什么。
  const [tagsExpanded, setTagsExpanded] = useState(false)
  const [page, setPage] = useState(1)
  const [reloadKey, setReloadKey] = useState(0)

  const [status, setStatus] = useState<ListStatus>('loading')
  const [errorText, setErrorText] = useState('')
  const [needLogin, setNeedLogin] = useState(false)
  const [data, setData] = useState<CaseCatalogPage | null>(null)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [closed, setClosed] = useState(false)

  const panelRef = useRef<HTMLDivElement>(null)
  const restoreFocusRef = useRef<HTMLElement | null>(null)
  /** 关窗只发生一次；也是"所有在飞续体作废"的总闸 */
  const closedRef = useRef(false)
  /** 请求序号：早发晚到的响应不许覆盖新的筛选结果 */
  const loadSeq = useRef(0)

  /**
   * 父组件（CanvasPage）每次渲染都会传进来一个新的 `onClose`，所以用 ref 存最新那个，
   * `close` 自己保持稳定：父组件重渲染不会重跑下面的挂载效果，焦点目标也不会被覆盖。
   */
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const close = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    loadSeq.current++
    setClosed(true)
    onCloseRef.current()
  }, [])

  // 打开时把焦点收进窗口；卸载（含父组件强制关闭）后把焦点还给入口按钮
  useEffect(() => {
    restoreFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    panelRef.current?.focus()
    return () => {
      // 卸载即作废：晚到的列表响应不再写任何状态
      loadSeq.current++
      const restore = restoreFocusRef.current
      restoreFocusRef.current = null
      if (restore && document.contains(restore)) restore.focus()
    }
  }, [])

  // 焦点守卫：某个按钮点完就消失时焦点会掉到 body，下一次 Tab 会跑到背后的画布上
  useEffect(() => {
    if (closed) return
    const panel = panelRef.current
    if (!panel) return
    const active = document.activeElement
    if (!active || active === document.body || !panel.contains(active)) panel.focus()
  })

  // 搜索防抖：300ms 内继续打字就重新计时，只把「停下来的那一刻」发出去
  useEffect(() => {
    const next = searchDraft.trim()
    // 已经是当前查询词（例如刚由防抖写回）就不必再排一次
    if (next === query) return
    const timer = setTimeout(() => {
      setQuery(next)
      setPage(1)
      setSelectedId(null)
    }, SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [searchDraft, query])

  // 列表：每次请求一个序号 + 一个 AbortController，cleanup 里一起作废
  useEffect(() => {
    if (closed) return
    const seq = ++loadSeq.current
    const controller = new AbortController()
    setStatus('loading')
    setErrorText('')
    setNeedLogin(false)
    fetchCaseCatalog({
      // 空搜索词等于不过滤：不往查询串里塞 q
      q: query || undefined,
      tag: tag || undefined,
      page,
      page_size: CASE_PAGE_SIZE,
    })
      .then((next) => {
        // fetchCaseCatalog 自己带超时 signal，调用方拿不到句柄；
        // 所以用"序号 + aborted 标记"两把锁：关窗/换筛选之后的结果一律丢弃
        if (controller.signal.aborted || seq !== loadSeq.current || closedRef.current) return
        setData(next)
        setStatus('ready')
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || seq !== loadSeq.current || closedRef.current) return
        setData(null)
        setStatus('error')
        setNeedLogin(isAuthExpired(error))
        setErrorText(
          isAuthExpired(error)
            ? AUTH_EXPIRED_HINT
            : error instanceof Error && error.message
              ? error.message
              : LIST_FAILED_HINT,
        )
      })
    return () => controller.abort()
  }, [query, tag, page, reloadKey, closed])

  const items = data?.items ?? []
  const tags = data?.tags ?? []
  const total = data?.total ?? 0
  const TAG_LIMIT = 8
  const headTags = tags.slice(0, TAG_LIMIT)
  const hiddenTags = tags.slice(TAG_LIMIT)
  const shownTags =
    !tagsExpanded && tag && hiddenTags.some((entry) => entry.label === tag)
      ? [...headTags, ...hiddenTags.filter((entry) => entry.label === tag)]
      : tagsExpanded
        ? tags
        : headTags
  const pageSize = data?.page_size && data.page_size > 0 ? data.page_size : CASE_PAGE_SIZE
  const pages = pageCount(total, pageSize)
  const filtered = query.length > 0 || tag.length > 0
  const selected = selectedId ? items.find((item) => item.id === selectedId) ?? null : null
  /** 详情面板里的全部标签（卡片上只露前 3 个，这里给全） */
  const detailTags = selected ? splitTags(selected.tags, Number.POSITIVE_INFINITY).shown : []

  function dropSelection() {
    setSelectedId(null)
  }

  function chooseTag(next: string) {
    if (next === tag) return
    // 换标签必须回第 1 页：旧页码在新标签下大概率越界，会白给一次空列表
    setTag(next)
    setPage(1)
    dropSelection()
    setNotice(null)
  }

  function clearSearch() {
    setSearchDraft('')
    setQuery('')
    setPage(1)
    dropSelection()
  }

  function retryList() {
    setReloadKey((key) => key + 1)
  }

  function goPage(next: number) {
    const target = Math.min(Math.max(1, next), pages)
    if (target === page) return
    setPage(target)
    dropSelection()
  }

  /**
   * 插入到画布：只走 store 的一次 `addFilledNode`（建节点 + 填标题/提示词在同一条历史里）。
   * 窗口不关：用户通常是连着插好几条的。
   */
  function insert(item: CaseSummary) {
    const point = insertPosition(useCanvasStore.getState().viewport, {
      width: window.innerWidth,
      height: window.innerHeight,
    })
    useCanvasStore.getState().addFilledNode('text', point, {
      title: item.name,
      prompt: composeCasePrompt(item),
    })
    setNotice({ tone: 'ok', text: `已插入到画布：《${item.name}》。撤销一次就能整条撤回。` })
  }

  /**
   * 把这条案例的**整条工作流**放进画布（只有带 workflow 的案例才有这个入口）。
   *
   * 与 `insert()` 的区别：那个只给一个提示词节点；这个按 `nodes/edges` 建多节点并连线。
   * 模型由当前画布目录挑（`channelOf` 把节点品类换成生成通道），一个都挑不到的品类
   * 直接拦住并说清缺什么——插进去一堆 "模型不存在" 的节点比不插更糟。
   * 一次 `insertGraph` = 一条历史，撤销一次整条撤回。
   */
  function insertFlow(item: CaseSummary) {
    const flow = item.workflow
    if (!flow || flow.nodes.length === 0) return
    const state = useCanvasStore.getState()
    const modelFor = (kind: string) => {
      const channel = channelOf(kind)
      const hit = state.models.find((model) => model.kind === channel)
      return hit?.uid ?? hit?.id
    }
    // 落点用**画布区域**的中心，不是窗口中心：右侧还压着「画布助手」面板，
    // 用 window.innerWidth/2 算出来的中心偏右 170px 左右，三列流程的第三列会被面板盖住。
    const point = flowAreaCenter(state.viewport)
    // 整块居中：三列流程从中心往右铺会顶到右侧面板，所以先按包围盒退到左上方
    const { graph, missing } = buildWorkflowGraph(flow, {
      origin: centerWorkflowOrigin(flow, point),
      newId: (kind) => `${kind}-${crypto.randomUUID()}`,
      modelFor,
    })
    if (missing.length > 0) {
      const names = missing.join('、')
      setNotice({
        tone: 'error',
        text: `后台还没有配置「${names}」通道的模型，这条流程放进来也跑不起来，所以没有插入。`,
      })
      return
    }
    const result = state.insertGraph(graph, 'append')
    if (result.blocked.length > 0) {
      setNotice({ tone: 'error', text: result.blocked[0] })
      return
    }
    setNotice({
      tone: 'ok',
      text: `已把「${item.name}」的整条流程放进画布（${result.added} 个节点，未生成、未扣费）。撤销一次就能整条撤回。`,
    })
  }

  /** 窗口内键盘语义：Esc 关窗；Tab / Shift+Tab 在窗口内循环 */
  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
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

  return (
    <div
      className="cl-backdrop"
      data-testid="cl-backdrop"
      onMouseDown={(event) => { if (event.target === event.currentTarget) close() }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="案例库"
        data-testid="case-library"
        className="cl-panel"
        ref={panelRef}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <header className="cl-head">
          <div className="cl-head-main">
            <div className="cl-title">案例库</div>
            <div className="cl-sub">
              别人的成片都在这儿，看完觉得对路，就把它变成你画布上的一张提示词卡片。
            </div>
          </div>
          <button type="button" className="cl-link" data-testid="cl-close" onClick={close}>
            关闭
          </button>
        </header>

        {/* 第 1 层：先挑一类，再挑一条。分类是带数量的 chip，不是一段筛选项。 */}
        <div className="cl-ask">
          <form
            className="cl-find"
            onSubmit={(event) => {
              event.preventDefault()
              const keyword = searchDraft.trim()
              if (searchTooLong(keyword)) {
                setNotice({ tone: 'error', text: `搜索词最多 ${SEARCH_MAX_LENGTH} 个字，请缩短后再搜` })
                return
              }
              // 立即生效：把输入框内容直接推到当前查询，防抖会被下面的依赖比较跳过
              setNotice(null)
              setQuery(keyword)
              setPage(1)
              dropSelection()
            }}
          >
            <div className="cl-ask-top">
              <span className="cl-ask-q">想找什么样的故事？</span>
              <span className="cl-ask-limit">≤ {SEARCH_MAX_LENGTH} 字</span>
            </div>
            <div className="cl-find-line">
              <input
                className="cl-search-input"
                type="text"
                value={searchDraft}
                placeholder="说个关键词就行，比如「长安」「同桌」"
                aria-label="搜索案例"
                data-testid="cl-search"
                maxLength={SEARCH_MAX_LENGTH * 4}
                onChange={(event) => setSearchDraft(event.target.value)}
              />
              <button type="submit" className="cl-chip-btn" data-testid="cl-search-submit">
                搜索
              </button>
              {(searchDraft || query) && (
                <button type="button" className="cl-chip-btn" data-testid="cl-search-clear" onClick={clearSearch}>
                  清空搜索
                </button>
              )}
            </div>
          </form>

          <div className={`cl-tags${tagsExpanded ? ' cl-tags--all' : ''}`} role="group" aria-label="案例标签">
            <button
              type="button"
              className="cl-tab"
              aria-pressed={tag === ''}
              data-testid="cl-tag-all"
              onClick={() => chooseTag('')}
            >
              全部
              <span className="cl-tab-count">{total}</span>
            </button>
            {shownTags.map((entry) => (
              <button
                key={entry.key}
                type="button"
                className="cl-tab"
                aria-pressed={tag === entry.label}
                data-testid={`cl-tag-${entry.key}`}
                onClick={() => chooseTag(entry.label)}
              >
                {entry.label}
                <span className="cl-tab-count">{entry.total}</span>
              </button>
            ))}
            {hiddenTags.length > 0 && (
              <button
                type="button"
                className="cl-tab cl-tab--more"
                aria-expanded={tagsExpanded}
                data-testid="cl-tag-more"
                onClick={() => setTagsExpanded((v) => !v)}
              >
                {tagsExpanded ? '收起' : `更多分类 +${hiddenTags.length}`}
              </button>
            )}
          </div>
        </div>

        {notice && (
          <div
            className="cl-notice"
            data-tone={notice.tone}
            data-testid={notice.tone === 'error' ? 'cl-notice-error' : 'cl-notice'}
            role={notice.tone === 'error' ? 'alert' : 'status'}
          >
            {notice.text}
          </div>
        )}

        <div className="cl-body">
          <section className="cl-list" aria-label="案例列表">
            {status === 'loading' && (
              <div className="cl-state" data-testid="cl-loading">正在读取案例…</div>
            )}

            {status === 'error' && (
              <div className="cl-state cl-state--error" data-testid="cl-error" role="alert">
                <div>{errorText || LIST_FAILED_HINT}</div>
                {/* 401 重试也没用：先把"去重新登录"说清楚，不给假动作 */}
                {!needLogin && (
                  <button type="button" className="cl-chip-btn" data-testid="cl-retry" onClick={retryList}>
                    重试
                  </button>
                )}
              </div>
            )}

            {status === 'ready' && items.length === 0 && (
              <div className="cl-state" data-testid="cl-empty">
                {filtered ? NO_MATCH_HINT : EMPTY_HINT}
              </div>
            )}

            {status === 'ready' && items.length > 0 && (
              <ul className="cl-grid" data-testid="cl-grid">
                {items.map((item) => (
                  <CaseCard
                    key={item.id}
                    item={item}
                    selected={item.id === selectedId}
                    onSelect={() => setSelectedId(item.id)}
                  />
                ))}
              </ul>
            )}

            {status === 'ready' && (
              <div className="cl-pager">
                <button
                  type="button"
                  className="cl-chip-btn"
                  data-testid="cl-prev"
                  onClick={() => goPage(page - 1)}
                  disabled={page <= 1}
                >
                  上一页
                </button>
                <span className="cl-pager-text" data-testid="cl-page-text">
                  {rangeText(page, pageSize, total)}
                  {pages > 1 ? ` · 第 ${page}/${pages} 页` : ''}
                </span>
                <button
                  type="button"
                  className="cl-chip-btn"
                  data-testid="cl-next"
                  onClick={() => goPage(page + 1)}
                  disabled={page >= pages}
                >
                  下一页
                </button>
              </div>
            )}
          </section>

          <aside className="cl-detail" data-testid="cl-detail" aria-label="案例详情">
            {!selected && (
              <div className="cl-detail-empty" data-testid="cl-detail-empty">
                <svg
                  className="cl-detail-empty-icon"
                  width="22"
                  height="22"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="3" y="4" width="18" height="16" rx="3" />
                  <path d="M8 9h8M8 13h5" />
                </svg>
                <div className="cl-detail-empty-title">选一条案例查看详情</div>
                <div className="cl-detail-empty-desc">
                  左边随便点开一条 —— 它讲了什么、原作在哪儿，还有插入之后画布上会多出什么，都会摆在这里。
                </div>
              </div>
            )}

            {selected && (
              <>
                <div className="cl-detail-head">
                  <div className="cl-detail-title" data-testid="cl-detail-name">{selected.name}</div>
                  <div className="cl-detail-meta">
                    {selected.author ? `${selected.author} · ` : ''}
                    {likeText(selected.like_count)}
                    {' · '}
                    {publishedText(selected.published_at)}
                  </div>
                </div>

                <p className="cl-detail-text" data-testid="cl-detail-desc">
                  {selected.description || '这条案例没有附带描述。'}
                </p>

                {/* 标签在卡片上已经露了前 3 个，这里只是补全，默认折叠、DOM 照常渲染 */}
                <details className="cl-more">
                  <summary>
                    {detailTags.length > 0 ? `另外 ${detailTags.length} 个标签，点开看全` : '标签：这条没有'}
                  </summary>
                  <div className="cl-more-body">
                    {detailTags.length > 0 ? (
                      <ul className="cl-tag-list" data-testid="cl-detail-tags">
                        {detailTags.map((entry) => (
                          <li key={entry} className="cl-tag-pill">{entry}</li>
                        ))}
                      </ul>
                    ) : (
                      <p className="cl-detail-text">没有标签。</p>
                    )}
                  </div>
                </details>

                <div className="cl-src">
                  <CaseFinalLink url={selected.final_output} />
                  <span className="cl-detail-note">
                    构建产物的成片跳到原作者那边，本地案例的成片由本站代理。这里不内嵌播放器，也不转存任何图片或视频。
                  </span>
                </div>

                {/* 第 3 层：结果预览。一条链路说清"选了什么 → 画布上多出什么"，不是一张价格表 */}
                <div className="cl-preview">
                  <div className="cl-preview-head">
                    <span className="cl-preview-title">插入后画布上会出现</span>
                    <span className="cl-preview-count">
                      {selected.workflow
                        ? `${selected.workflow.nodes.length} 个节点 · ${selected.workflow.edges.length} 条连线`
                        : '1 个节点'}
                    </span>
                  </div>
                  <div className="cl-chain">
                    <span className="cl-chain-node cl-chain-node--case">案例 · {selected.name}</span>
                    <span className="cl-chain-arrow" aria-hidden="true">→</span>
                    {selected.workflow ? (
                      <span className="cl-chain-node">
                        流程 · {workflowKindSummary(selected.workflow)}
                      </span>
                    ) : (
                      <span className="cl-chain-node">文本节点 · text</span>
                    )}
                  </div>
                  <div className="cl-preview-note">
                    {selected.workflow
                      ? selected.workflow.note
                        || '一条已经连好的流程：节点和连线一次放好，不提交任务、不扣费。'
                      : '插入只是把提示词摆成一个节点：不提交任务、不扣费。想真的生成，再去画布上点它。'}
                  </div>
                </div>

                <div className="cl-detail-actions">
                  {selected.workflow ? (
                    <button
                      type="button"
                      className="cl-cta"
                      data-testid="cl-insert-flow"
                      onClick={() => insertFlow(selected)}
                    >
                      把这条流程放到画布
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={selected.workflow ? 'cl-cta-quiet' : 'cl-cta'}
                    data-testid="cl-insert"
                    onClick={() => insert(selected)}
                  >
                    {selected.workflow ? '只要提示词' : '插入到画布'}
                  </button>
                </div>
              </>
            )}
          </aside>
        </div>
      </div>
    </div>
  )
}

/**
 * 详情里的「看成片」。
 *
 * 构建产物的成片是 https 绝对地址（直连作者那边）；本地案例是 `/api/cases/local:<id>/final`
 * 相对路径且需要登录，`<a href>` 直接指过去同样会 401，所以先带鉴权拉成 blob URL 再给链接。
 */
function CaseFinalLink({ url }: { url?: string }) {
  const { src, failed } = useCaseMediaUrl(url)
  if (!url) return <span className="cl-detail-note">这条案例没有留下成片链接。</span>
  if (failed) return <span className="cl-detail-note">成片暂时取不到，稍后再试。</span>
  if (!src) return <span className="cl-detail-note">正在准备成片链接…</span>
  return (
    <a
      className="cl-detail-link"
      data-testid="cl-final-output"
      href={src}
      target="_blank"
      rel="noreferrer"
    >
      {FINAL_OUTPUT_LABEL}
    </a>
  )
}

interface CaseCardProps {
  item: CaseSummary
  selected: boolean
  onSelect: () => void
}

/**
 * 一张案例卡。
 *
 * 封面是外部 URL：加载失败就静默留白（契约要求），所以失败态记在本地 state 里，
 * 而不是拿 `onError` 去改 DOM 或者 console 报错。
 */
function CaseCard({ item, selected, onSelect }: CaseCardProps) {
  // 封面可能是外部 https（构建产物）也可能是需要登录的相对路径（本地案例），
  // 统一交给 useCaseMediaUrl 决定要不要带鉴权拉 blob。
  const { src: coverSrc, failed: mediaFailed } = useCaseMediaUrl(item.cover_url)
  const [imgBroken, setImgBroken] = useState(false)
  const coverFailed = mediaFailed || imgBroken
  const { shown, hidden } = splitTags(item.tags)
  const note = oneLine(item.description)

  return (
    <li className="cl-card-item">
      <button
        type="button"
        className="cl-card"
        aria-pressed={selected}
        data-testid={`cl-card-${item.id}`}
        onClick={onSelect}
      >
        <span className="cl-cover">
          {coverSrc && !coverFailed ? (
            <img
              src={coverSrc}
              alt=""
              loading="lazy"
              referrerPolicy="no-referrer"
              onError={() => setImgBroken(true)}
            />
          ) : (
            <span
              className="cl-cover-fallback"
              data-testid={`cl-cover-fallback-${item.id}`}
              aria-hidden="true"
            >
              <svg
                className="cl-cover-fallback-icon"
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3" y="5" width="7" height="6" rx="1.5" />
                <rect x="14" y="13" width="7" height="6" rx="1.5" />
                <path d="M10 8h2.5a1.5 1.5 0 0 1 1.5 1.5V16" />
              </svg>
              <span className="cl-cover-fallback-label">
                {item.workflow ? `${item.workflow.nodes.length} 节点流程` : '提示词案例'}
              </span>
            </span>
          )}
        </span>
        <span className="cl-card-body">
          <span className="cl-card-name" data-testid={`cl-name-${item.id}`}>{item.name}</span>
          {note.length > 0 && <span className="cl-card-note">{note}</span>}
          <span className="cl-card-meta">
            <span className="cl-card-author" data-testid={`cl-author-${item.id}`}>
              {item.author || '未署名'}
            </span>
            <span className="cl-card-likes" data-testid={`cl-likes-${item.id}`}>
              {likeText(item.like_count)}
            </span>
          </span>
          {shown.length > 0 && (
            <span className="cl-card-tags" data-testid={`cl-tags-${item.id}`}>
              {shown.map((entry) => (
                <span key={entry} className="cl-tag-pill cl-tag-pill--sm">{entry}</span>
              ))}
              {hidden > 0 && <span className="cl-tag-more" data-testid={`cl-tags-more-${item.id}`}>+{hidden}</span>}
            </span>
          )}
        </span>
        {selected && <span className="cl-card-check" aria-hidden="true">✓</span>}
      </button>
    </li>
  )
}
