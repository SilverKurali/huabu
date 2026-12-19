import { useCallback, useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'

import {
  fetchAssetBlobData,
  getServerBase,
  listTaskHistory,
  type TaskHistoryItem,
  type TaskHistoryQuery,
  type TaskHistoryStatus,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'

import './TaskCenterDialog.css'

import {
  canDownloadResult,
  chargesSummary,
  errorSummary,
  formatTaskTime,
  settlementHint,
  stageLabel,
  targetAction,
} from './historyPresentation'

/**
 * 任务中心弹窗（只读）。
 *
 * 三件事，别的一概不做：查自己的历史、看结果与实际扣退、跳回原画布节点。
 * 不提供重试/取消/重新生成，也不在打开时预读任何媒体。
 *
 * 所有异步都过两道闸：
 * 1. `aliveRef` + `requestSeq`：关闭/卸载、筛选变化、刷新都会让旧请求作废；
 * 2. `identitySnapshot()`：token 或服务器地址一变（含**同账号重新登录**换发的
 *    新 token）旧响应一律丢弃——上一个登录态的列表/错误/下载都不能落到新会话。
 * 这样不需要把 token 存进任何 state，也不会写进日志或持久键。
 */
export interface TaskCenterDialogProps {
  onClose: () => void
}

const PAGE_SIZE = 20

type Filter = 'all' | TaskHistoryStatus

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'pending', label: '排队中' },
  { id: 'running', label: '运行中' },
  { id: 'succeeded', label: '成功' },
  { id: 'failed', label: '失败' },
]

interface IdentitySnapshot {
  token: string | null
  server: string
}

/** 只读两份本机状态，不落任何持久键：token 不进 React state、不进日志 */
function identitySnapshot(): IdentitySnapshot {
  return { token: localStorage.getItem('huabu_token'), server: getServerBase() }
}

const STALE_MESSAGE = '刷新失败，当前为上次结果'
const LOAD_FAILED = '任务历史加载失败'
const DOWNLOAD_FAILED = '素材不可用，无法下载'
const COPY_FAILED = '复制失败，请手动选中任务 ID'
const LOCATE_FAILED = '目标已删除或不可访问'

function extensionFor(kind: string): string {
  if (kind === 'video') return 'mp4'
  if (kind === 'audio') return 'mp3'
  if (kind === 'text') return 'txt'
  return 'png'
}

export function TaskCenterDialog({ onClose }: TaskCenterDialogProps) {
  const [filter, setFilter] = useState<Filter>('all')
  const [items, setItems] = useState<TaskHistoryItem[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  /** 当前世代在飞请求数：旧世代/被取代的请求不计入，避免永久"忙" */
  const [busyCount, setBusyCount] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [stale, setStale] = useState(false)
  const [expanded, setExpanded] = useState<string[]>([])
  const [notice, setNotice] = useState('')
  const [downloading, setDownloading] = useState<string | null>(null)
  const [locating, setLocating] = useState(false)

  /**
   * 节点名从**当前画布**的节点里取（历史 DTO 不返回节点名，服务端白名单也不加字段）。
   * 只有同画布的行才查得到：别的画布的节点不在内存里，那时回退模型名，不留空白。
   */
  const canvasId = useCanvasStore((state) => state.canvasId)
  const nodes = useCanvasStore(useShallow((state) => state.nodes))
  const nodeTitleById = new Map(nodes.map((node) => [node.id, node.data.title?.trim() ?? ''] as const))
  const nodeTitleFor = (item: TaskHistoryItem): string => {
    if (!item.node_id || !item.canvas_id || item.canvas_id !== canvasId) return ''
    return nodeTitleById.get(item.node_id) ?? ''
  }

  const aliveRef = useRef(true)
  const requestSeq = useRef(0)
  /**
   * 本弹窗所属的登录会话（打开那一刻的 token + server）。
   *
   * 弹窗的整条寿命只服务这一次登录：期间 token（含**同账号重新登录**换发的新 token）
   * 或服务器地址一变，旧行/旧错误/旧提示全部清空并按新身份重取；
   * 每一个 await 之后都要拿它复核，旧会话的响应不许写进新会话。
   */
  const ownerRef = useRef<IdentitySnapshot>(identitySnapshot())
  /**
   * 会话世代：每次身份变化重置时 +1。
   * 每个异步动作在发起时捕获自己的世代，回来时只认这个世代——
   * 旧世代的结果既不能写界面，也不能动新世代的忙/闲状态。
   */
  const generationRef = useRef(0)
  /** 本世代在飞的请求 id（用集合而不是计数器：旧 finally 删不到新请求的 id） */
  const inflightRef = useRef<Set<number>>(new Set())
  const requestIdRef = useRef(0)
  /** 最近的筛选值：身份切换后按用户当前选择重取 */
  const filterRef = useRef<Filter>('all')
  /** 身份切换后的重置+重取入口（每次渲染刷新，避免闭包拿到旧 filter） */
  const restartRef = useRef<() => void>(() => {})
  /** 同一页的"加载更多"只允许一个在飞：双击/连点不会发两次 */
  const moreLock = useRef(false)
  /** 当前"加载更多"请求 id：只有它自己能解除分页忙旗标 */
  const moreRequest = useRef<number | null>(null)
  /** 定位请求：关闭弹窗/换会话时 abort，让 store 里尚未提交的导航失效 */
  const locateAbort = useRef<AbortController | null>(null)
  /** 定位序号：旧定位的 finally 不能解除新定位的"定位中" */
  const locateSeq = useRef(0)
  const downloadSeq = useRef(0)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      // 关闭/卸载：在飞的请求与下载全部作废；定位要用 signal 让 store 里的导航也停下
      aliveRef.current = false
      requestSeq.current++
      downloadSeq.current++
      locateSeq.current++
      locateAbort.current?.abort()
      locateAbort.current = null
    }
  }, [])

  const syncBusy = () => {
    if (aliveRef.current) setBusyCount(inflightRef.current.size)
  }

  const ownsSession = () => {
    const current = identitySnapshot()
    return current.token === ownerRef.current.token && current.server === ownerRef.current.server
  }

  /** 动作发起时快照：世代 + 当时的会话（后面只和它比，不和"当前 owner"比） */
  const captureAction = () => ({
    generation: generationRef.current,
    session: identitySnapshot(),
  })

  /** 这份动作快照是否仍然有效：世代没被重置，且会话仍是当初那个 */
  const actionStillValid = (action: { generation: number; session: IdentitySnapshot }) => {
    if (!aliveRef.current) return false
    if (action.generation !== generationRef.current) return false
    const current = identitySnapshot()
    return current.token === action.session.token && current.server === action.session.server
  }

  const load = useCallback(async (
    mode: 'first' | 'refresh' | 'more',
    nextFilter: Filter,
    nextCursor: string | null,
  ) => {
    if (mode === 'more' && (moreLock.current || inflightRef.current.size > 0)) return
    if (!ownsSession()) {
      // 请求还没发出去就已经换了登录态：先把上一位的行清干净，再按新身份重取
      restartRef.current()
      return
    }
    const action = captureAction()
    const requestId = ++requestIdRef.current
    const seq = ++requestSeq.current
    if (mode === 'more') {
      moreRequest.current = requestId
      moreLock.current = true
      setLoadingMore(true)
    } else {
      // 首屏/刷新取代此前所有列表请求：它们的结果与"忙"都不再属于现在。
      // 在飞的分页请求同样被取代——它的旗标要立刻交还给新页面，不能等它自己结束。
      if (moreRequest.current !== null) {
        moreRequest.current = null
        moreLock.current = false
        setLoadingMore(false)
      }
      inflightRef.current.clear()
      if (mode === 'refresh') {
        // 刷新期间挂起游标：不能拿上一页的 cursor 继续追加
        setCursor(null)
      }
    }
    inflightRef.current.add(requestId)
    syncBusy()

    const query: TaskHistoryQuery = { limit: PAGE_SIZE }
    if (nextFilter !== 'all') query.status = nextFilter
    if (mode === 'more' && nextCursor) query.cursor = nextCursor

    try {
      const page = await listTaskHistory(query)
      if (!aliveRef.current) return
      if (!actionStillValid(action)) {
        // 会话已经重启过（世代不同）：这次结果整段丢弃，不去打扰新会话
        if (action.generation === generationRef.current && !ownsSession()) restartRef.current()
        return
      }
      if (seq !== requestSeq.current) return
      if (mode === 'more') {
        setItems((prev) => {
          const seen = new Set(prev.map((item) => item.id))
          return [...prev, ...page.items.filter((item) => !seen.has(item.id))]
        })
      } else {
        setItems(page.items)
      }
      setCursor(page.next_cursor)
      setError('')
      setStale(false)
      setNotice('')
    } catch (err) {
      if (!aliveRef.current) return
      if (!actionStillValid(action)) {
        if (action.generation === generationRef.current && !ownsSession()) restartRef.current()
        return
      }
      if (seq !== requestSeq.current) return
      const message = err instanceof Error && err.message ? err.message : LOAD_FAILED
      if (mode === 'more') {
        setNotice(message)
      } else if (mode === 'refresh') {
        // 刷新失败：保留上一次的结果，并明确它是过期的（不伪装成空历史）
        setStale(true)
      } else {
        setError(message)
      }
    } finally {
      // 只删自己的 id：旧世代的 finally 删不到新请求的 id，也就改不动新 busy
      inflightRef.current.delete(requestId)
      if (mode === 'more' && moreRequest.current === requestId) {
        // 只有当前这次分页请求有权解除分页旗标（旧请求已被新筛选取代时不再动它）
        moreRequest.current = null
        moreLock.current = false
        if (aliveRef.current) setLoadingMore(false)
      }
      syncBusy()
    }
  }, [])

  // 换会话后：清掉上一位登录的一切痕迹，再按当前筛选重取第一页
  restartRef.current = () => {
    if (!aliveRef.current) return
    generationRef.current++
    ownerRef.current = identitySnapshot()
    requestSeq.current++
    downloadSeq.current++
    moreLock.current = false
    moreRequest.current = null
    inflightRef.current.clear()
    locateSeq.current++
    locateAbort.current?.abort()
    locateAbort.current = null
    setBusyCount(0)
    setItems([])
    setCursor(null)
    setError('')
    setStale(false)
    setNotice('')
    setExpanded([])
    setDownloading(null)
    setLocating(false)
    setLoadingMore(false)
    void load('first', filterRef.current, null)
  }

  // 打开取第一页；没有高频轮询
  useEffect(() => {
    void load('first', 'all', null)
  }, [load])

  // 其它标签页/窗口改了登录态、或窗口重新获得焦点时补一次会话复核
  useEffect(() => {
    const check = () => {
      if (!aliveRef.current || ownsSession()) return
      restartRef.current()
    }
    window.addEventListener('storage', check)
    window.addEventListener('focus', check)
    return () => {
      window.removeEventListener('storage', check)
      window.removeEventListener('focus', check)
    }
    // ownsSession 只读 ref，不需要进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function changeFilter(next: Filter) {
    if (!ownsSession()) {
      filterRef.current = next
      setFilter(next)
      restartRef.current()
      return
    }
    if (next === filter && !error && !stale) return
    filterRef.current = next
    setFilter(next)
    setItems([])
    setCursor(null)
    setExpanded([])
    setNotice('')
    setError('')
    setStale(false)
    void load('first', next, null)
  }

  function toggleExpanded(id: string) {
    setExpanded((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]))
  }

  async function copyId(id: string) {
    if (!ownsSession()) {
      restartRef.current()
      return
    }
    // 发起时就把会话与世代钉住：回来后只认这一份，不认"当前 owner"
    const action = captureAction()
    try {
      await navigator.clipboard.writeText(id)
      // 剪贴板是系统级副作用：会话重启过（哪怕现在又登录回同一账号）就不能给新会话反馈
      if (!actionStillValid(action)) return
      setNotice('已复制任务 ID')
    } catch {
      if (!actionStillValid(action)) return
      setNotice(COPY_FAILED)
    }
  }

  async function download(item: TaskHistoryItem) {
    const result = item.result
    if (!result || !canDownloadResult(result) || downloading !== null) return
    if (!ownsSession()) {
      restartRef.current()
      return
    }
    const action = captureAction()
    const seq = ++downloadSeq.current
    setNotice('')
    setDownloading(item.id)
    try {
      const { blob } = await fetchAssetBlobData(result.asset_id)
      // 关掉了 / 会话重启了 / 又点了别的下载：这次结果直接丢弃，不触发下载
      if (!actionStillValid(action) || seq !== downloadSeq.current) return
      const url = URL.createObjectURL(blob)
      try {
        const link = document.createElement('a')
        link.href = url
        link.download = `${item.model_id}-${item.id}.${extensionFor(result.kind)}`
        document.body.appendChild(link)
        link.click()
        link.remove()
      } finally {
        URL.revokeObjectURL(url)
      }
    } catch {
      if (!actionStillValid(action) || seq !== downloadSeq.current) return
      setNotice(DOWNLOAD_FAILED)
    } finally {
      if (aliveRef.current && seq === downloadSeq.current) setDownloading(null)
    }
  }

  async function locate(item: TaskHistoryItem) {
    const target = item.target
    if (!target.canvas_available || !target.project_id || locating) return
    if (!ownsSession()) {
      restartRef.current()
      return
    }
    const action = captureAction()
    const myLocate = ++locateSeq.current
    locateAbort.current?.abort()
    const controller = new AbortController()
    locateAbort.current = controller
    setNotice('')
    setLocating(true)
    try {
      const result = await useProjectStore
        .getState()
        .openTaskTarget(target.project_id, item.canvas_id, item.node_id, {
          signal: controller.signal,
        })
      // 定位是"跨页面跳转"：会话重启后旧动作绝不能替新会话关弹窗/宣称成功
      if (!actionStillValid(action)) return
      if (result.ok) {
        onClose()
        return
      }
      // 用户取消未保存确认、目标被删、身份变了：留在弹窗里说明原因
      setNotice(result.message ?? LOCATE_FAILED)
    } finally {
      // 只清自己的"定位中"：会话重启或更新的定位已经接管了这个旗标
      if (aliveRef.current && locateSeq.current === myLocate) {
        setLocating(false)
        locateAbort.current = null
      }
    }
  }

  const panelRef = useRef<HTMLDivElement>(null)
  /** 打开前的焦点：关闭后要还回去，不能让键盘用户回到页面顶部 */
  const restoreFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    restoreFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    // 打开即把焦点送进弹窗；键盘用户不会还停在背后的画布上
    const timer = window.setTimeout(() => panelRef.current?.focus(), 0)
    return () => {
      window.clearTimeout(timer)
      restoreFocusRef.current?.focus?.()
    }
  }, [])

  /** Esc 关闭；Tab 在弹窗内循环，不把焦点漏到背后的画布 */
  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key !== 'Tab') return
    const focusables = panelRef.current?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )
    if (!focusables || focusables.length === 0) return
    const list = Array.from(focusables)
    const first = list[0]
    const last = list[list.length - 1]
    if (event.shiftKey && (document.activeElement === first || document.activeElement === panelRef.current)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  const busy = busyCount > 0
  const empty = !busy && !error && items.length === 0
  const refreshing = busy && items.length > 0

  return (
    <div
      className="tc-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="tc-title"
      aria-describedby="tc-desc"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="tc-panel" ref={panelRef} tabIndex={-1} onKeyDown={handleKeyDown}>
        <header className="tc-head">
          <div className="tc-head-main">
            <h2 className="tc-title" id="tc-title">任务中心</h2>
            <p className="tc-sub" id="tc-desc">
              只显示你自己的生成任务；展开可看结果、失败原因与结算记录。
            </p>
          </div>
          <div className="tc-head-actions">
            <button
              type="button"
              className="tc-btn"
              onClick={() => void load('refresh', filter, null)}
              disabled={busy}
            >
              刷新
            </button>
            <button type="button" className="tc-btn" onClick={onClose}>
              关闭
            </button>
          </div>
        </header>

        <div className="tc-filters" role="group" aria-label="按状态筛选任务">
          {FILTERS.map((option) => (
            <button
              key={option.id}
              type="button"
              className="tc-filter"
              aria-pressed={filter === option.id}
              onClick={() => changeFilter(option.id)}
            >
              {option.label}
            </button>
          ))}
          {refreshing && <span className="tc-meta" role="status">正在刷新…</span>}
        </div>

        {stale && (
          <div role="status" className="tc-banner tc-banner--warn">{STALE_MESSAGE}</div>
        )}
        {notice && (
          <div role="status" className="tc-banner">{notice}</div>
        )}

        <div className="tc-list">
          {busy && items.length === 0 && !error && (
            <div className="tc-state" role="status">正在读取任务历史…</div>
          )}

          {error && (
            <div className="tc-state tc-state--error" role="alert">
              <div>{error}</div>
              <button
                type="button"
                className="tc-btn"
                onClick={() => void load('first', filter, null)}
              >
                重试
              </button>
            </div>
          )}

          {empty && (
            <div className="tc-state">
              <div>暂无任务记录</div>
              <div className="tc-meta">
                这里只记录你自己发起的生成任务；在画布上跑一次生成后，任务状态、结果与实际扣退都会出现在这里。
              </div>
            </div>
          )}

          {items.map((item) => {
            const isOpen = expanded.includes(item.id)
            const charges = chargesSummary(item.charges)
            const failure = errorSummary(item)
            const action = targetAction(item.target)
            const result = item.result
            const tone = STATUS_TONE[item.status as TaskHistoryStatus] ?? 'muted'
            // 行首优先节点名（同画布才能在内存里查到），拿不到回退模型名，绝不空白
            const nodeTitle = nodeTitleFor(item)
            const modelLabel = item.model_id?.trim() || '模型未记录'
            const primaryLabel = nodeTitle || modelLabel
            const sourceText = item.target.canvas_available && item.target.canvas_name
              ? `${item.target.project_name ?? '未命名项目'} / ${item.target.canvas_name}`
              : '目标画布已删除或不可访问'
            const resultNote = result
              ? (result.available ? null : '结果文件已不存在，无法下载')
              : item.status === 'failed'
                ? '这次任务没有产出结果'
                : item.status === 'succeeded'
                  ? '这次任务没有可下载的结果'
                  : '任务还没结束，暂无结果'
            return (
              <article
                key={item.id}
                data-testid="task-item"
                data-task-id={item.id}
                className="tc-item"
              >
                <div className="tc-item-head">
                  <span className={`tc-status tc-status--${tone}`}>
                    <span className="tc-status-dot" aria-hidden="true" />
                    {stageLabel(item.status, item.phase)}
                  </span>
                  <span
                    className="tc-item-title"
                    title={nodeTitle ? `${nodeTitle} · ${modelLabel}` : primaryLabel}
                  >
                    {primaryLabel}
                  </span>
                  {nodeTitle && (
                    <span className="tc-item-model" title={modelLabel}>{modelLabel}</span>
                  )}
                  {result?.kind && <span className="tc-chip">{kindLabel(result.kind)}</span>}
                  <span className="tc-item-source" title={sourceText}>{sourceText}</span>
                  <time className="tc-item-time" dateTime={item.created_at}>
                    {formatTaskTime(item.created_at)}
                  </time>
                  <button
                    type="button"
                    className="tc-btn tc-btn--quiet tc-item-toggle"
                    aria-label={`${isOpen ? '收起' : '展开'}任务 ${item.id}`}
                    aria-expanded={isOpen}
                    onClick={() => toggleExpanded(item.id)}
                  >
                    {isOpen ? '收起' : '展开'}
                  </button>
                </div>

                {/* 失败原因常显：不必先展开才看得到「为什么没出图」 */}
                {failure && (
                  <div className="tc-item-failure">
                    <span className="tc-item-failure-text" title={failure.message}>{failure.message}</span>
                    {failure.code && <span className="tc-item-code" title={failure.code}>{failure.code}</span>}
                  </div>
                )}

                {isOpen && (
                  <div className="tc-detail">
                    <section className="tc-block">
                      <h3 className="tc-block-title">结果</h3>
                      {resultNote && <div className="tc-meta">{resultNote}</div>}
                      {action.hint && <div className="tc-meta">{action.hint}</div>}
                      <div className="tc-actions">
                        {result && canDownloadResult(result) && (
                          <button
                            type="button"
                            className="tc-btn tc-btn--primary"
                            onClick={() => void download(item)}
                            disabled={downloading === item.id}
                          >
                            {downloading === item.id ? '下载中…' : '下载结果'}
                          </button>
                        )}
                        {action.canLocate && (
                          <button
                            type="button"
                            className="tc-btn"
                            onClick={() => void locate(item)}
                            disabled={locating}
                          >
                            {action.label}
                          </button>
                        )}
                        {!action.canLocate && item.target.canvas_available && (
                          <button
                            type="button"
                            className="tc-btn"
                            onClick={() => void locate(item)}
                            disabled={locating}
                          >
                            {action.label}
                          </button>
                        )}
                      </div>
                    </section>

                    {failure && (
                      <section className="tc-block">
                        <h3 className="tc-block-title">失败原因</h3>
                        {/* 中文原因已经常显在行内，这里只补行内放不下的：错误码与供应商原文 */}
                        <div className="tc-failure">
                          <div className="tc-meta">错误码：{failure.code || '—'}</div>
                          {failure.raw !== '' && failure.raw !== failure.message && (
                            <div className="tc-meta tc-raw" title={failure.raw}>原始信息：{failure.raw}</div>
                          )}
                        </div>
                      </section>
                    )}

                    <section className="tc-block">
                      <h3 className="tc-block-title">费用与结算</h3>
                      <div className="tc-charges">
                        {charges.hasRecords
                          ? charges.lines.map((line) => (
                            <div key={`${line.wallet}-${line.bucket ?? 'paid'}`}>
                              <div>{line.text}</div>
                              {line.note && <div className="tc-meta">{line.note}</div>}
                            </div>
                          ))
                          : <div>{charges.headline}</div>}
                        {charges.hint && <div className="tc-meta">{charges.hint}</div>}
                      </div>
                      {settlementHint(item.status) && (
                        <div className="tc-settle">{settlementHint(item.status)}</div>
                      )}
                    </section>

                    <section className="tc-block">
                      <h3 className="tc-block-title">任务标识</h3>
                      <div className="tc-id" title={item.id}>{item.id}</div>
                      <div className="tc-meta" title={item.node_id}>节点 {item.node_id}</div>
                      <div className="tc-actions">
                        <button
                          type="button"
                          className="tc-btn"
                          onClick={() => void copyId(item.id)}
                        >
                          复制任务 ID
                        </button>
                      </div>
                    </section>
                  </div>
                )}
              </article>
            )
          })}

          {cursor && (
            <div className="tc-more">
              <button
                type="button"
                className="tc-btn"
                onClick={() => void load('more', filter, cursor)}
                disabled={loadingMore || busy}
              >
                {loadingMore ? '加载中…' : '加载更多'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/** 状态色只用来辅助识别，文字与圆点同时表达，不靠颜色单独承载信息 */
const STATUS_TONE: Record<string, 'ok' | 'danger' | 'running' | 'queued' | 'muted'> = {
  succeeded: 'ok',
  failed: 'danger',
  running: 'running',
  pending: 'queued',
}

/** 结果类型：只用服务端返回的真实 kind，未知就照原样显示 */
function kindLabel(kind: string): string {
  const map: Record<string, string> = {
    image: '图片',
    video: '视频',
    audio: '音频',
    text: '文本',
    transcribe: '转文字',
  }
  return map[kind] ?? kind
}
