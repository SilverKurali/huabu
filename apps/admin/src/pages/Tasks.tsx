import { Button, Drawer, Input, Popconfirm, Segmented, Space, Table, Tag, Tooltip, message } from 'antd'
import type { TableProps } from 'antd'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import {
  ApiError,
  adminCancelTask,
  adminTaskSummary,
  adminTasks,
  consoleTasks,
  downloadServerCsv,
  type ConsoleTaskQuery,
  type ConsoleTaskRow,
  type TaskSummary,
} from '../api'
import { FilterSelect } from '../components/FilterSelect'
import { CodeText, CopyButton, EmptyState, ErrorState, PageHeader } from '../components/ui'
import { fmtDuration, fmtTime, fmtWallet } from '../format'

import './console-pages.css'

const STATUS: Record<string, { text: string; color: string }> = {
  succeeded: { text: '成功', color: 'green' },
  failed: { text: '失败', color: 'red' },
  running: { text: '运行中', color: 'blue' },
  pending: { text: '排队中', color: 'default' },
  canceled: { text: '已取消', color: 'default' },
}

const PAGE_SIZE = 20

/** 筛选状态落盘：换页/刷新回来还是刚才那套条件 */
const STORAGE_KEY = 'huabu_admin_tasks_filters'

/** 状态分类 tab：key 为 '' 表示不筛 */
const STATUS_TABS = [
  { key: '', label: '全部' },
  { key: 'pending', label: '排队中' },
  { key: 'running', label: '运行中' },
  { key: 'succeeded', label: '已完成' },
  { key: 'failed', label: '失败' },
  { key: 'canceled', label: '已取消' },
] as const

type WindowKey = 'today' | '7d' | '30d' | 'custom' | 'all'

const WINDOW_CHIPS: { key: WindowKey; label: string }[] = [
  { key: 'today', label: '今天' },
  { key: '7d', label: '近 7 天' },
  { key: '30d', label: '近 30 天' },
  { key: 'custom', label: '自定义' },
  { key: 'all', label: '全部时间' },
]

const WALLET_CHIPS: { key: 'free' | 'paid'; label: string }[] = [
  { key: 'free', label: '免费' },
  { key: 'paid', label: '付费' },
]

type GroupMode = 'flat' | 'model' | 'provider'

const GROUP_OPTIONS: { value: GroupMode; label: string }[] = [
  { value: 'flat', label: '平铺' },
  { value: 'model', label: '按模型分组' },
  { value: 'provider', label: '按供应商分组' },
]

interface TaskFilters {
  q: string
  status: string
  /** 两个都在 = 不限（免费 + 付费 = 全部）；只剩一个才真的按钱包筛 */
  wallet: string[]
  onlyProblem: boolean
  window: WindowKey
  dateFrom: string
  dateTo: string
  modelId: string
  provider: string
  /** 点失败 Top 错误码标签进来的筛选 */
  errorCode: string
  group: GroupMode
}

const DEFAULT_FILTERS: TaskFilters = {
  q: '',
  status: '',
  wallet: ['free', 'paid'],
  onlyProblem: false,
  window: '7d',
  dateFrom: '',
  dateTo: '',
  modelId: '',
  provider: '',
  errorCode: '',
  group: 'flat',
}

function localDate(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 时间窗 → 闭区间日期。算不出来（例如自定义还没填）就返回空，等于不筛 */
function windowRange(f: TaskFilters): { date_from?: string; date_to?: string } {
  if (f.window === 'all') return {}
  if (f.window === 'custom') {
    const out: { date_from?: string; date_to?: string } = {}
    if (f.dateFrom) out.date_from = f.dateFrom
    if (f.dateTo) out.date_to = f.dateTo
    return out
  }
  const today = new Date()
  const back = f.window === 'today' ? 0 : f.window === '7d' ? 6 : 29
  const from = new Date(today.getFullYear(), today.getMonth(), today.getDate() - back)
  return { date_from: localDate(from), date_to: localDate(today) }
}

function isProblem(row: ConsoleTaskRow): boolean {
  return row.status === 'failed' || Boolean(row.error_code)
}

/**
 * 读回记忆的筛选。任何脏数据都退回默认值——一条坏记录不该让整页空白。
 */
function loadFilters(): TaskFilters {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_FILTERS
    const saved = JSON.parse(raw) as Partial<TaskFilters>
    const wallet = Array.isArray(saved.wallet)
      ? saved.wallet.filter((w): w is string => w === 'free' || w === 'paid')
      : DEFAULT_FILTERS.wallet
    const window = WINDOW_CHIPS.some((c) => c.key === saved.window)
      ? (saved.window as WindowKey)
      : DEFAULT_FILTERS.window
    const group = GROUP_OPTIONS.some((g) => g.value === saved.group)
      ? (saved.group as GroupMode)
      : DEFAULT_FILTERS.group
    return {
      q: typeof saved.q === 'string' ? saved.q : '',
      status: typeof saved.status === 'string' ? saved.status : '',
      wallet: wallet.length ? wallet : DEFAULT_FILTERS.wallet,
      onlyProblem: saved.onlyProblem === true,
      window,
      dateFrom: typeof saved.dateFrom === 'string' ? saved.dateFrom : '',
      dateTo: typeof saved.dateTo === 'string' ? saved.dateTo : '',
      modelId: typeof saved.modelId === 'string' ? saved.modelId : '',
      provider: typeof saved.provider === 'string' ? saved.provider : '',
      errorCode: typeof saved.errorCode === 'string' ? saved.errorCode : '',
      group,
    }
  } catch {
    return DEFAULT_FILTERS
  }
}

function saveFilters(f: TaskFilters): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(f))
  } catch {
    /* 隐私模式/配额满：记不住就算了，不能因为存不下把页面弄挂 */
  }
}

/**
 * 时间条件只有一处算法，列表与汇总共用（"近 7 天"到底指哪几天，两边必须一致）：
 * 预设窗口交给服务端按上海日历日算边界；只有"自定义"才把具体日期传上去。
 */
function timeParams(f: TaskFilters): ConsoleTaskQuery {
  if (f.window !== 'custom') return { window: f.window }
  const range = windowRange(f)
  const out: ConsoleTaskQuery = {}
  if (range.date_from) out.date_from = range.date_from
  if (range.date_to) out.date_to = range.date_to
  return out
}

/** 筛选 → 请求参数：空值一律不带，避免 q= / model_id= 这种"筛了个空" */
function buildQuery(f: TaskFilters): ConsoleTaskQuery {
  const params: ConsoleTaskQuery = {}
  if (f.q.trim()) params.q = f.q.trim()
  if (f.status) params.status = f.status
  if (f.wallet.length === 1) params.wallet = f.wallet[0]
  if (f.onlyProblem) params.only_problem = 1
  if (f.modelId) params.model_id = f.modelId
  if (f.provider) params.provider = f.provider
  if (f.errorCode) params.error_code = f.errorCode
  Object.assign(params, timeParams(f))
  return params
}

/** 旧端点只认 q/status/wallet：降级时把别的条件留给前端过滤 */
function legacyQuery(params: ConsoleTaskQuery): ConsoleTaskQuery {
  const out: ConsoleTaskQuery = {}
  if (params.q) out.q = params.q
  if (params.status) out.status = params.status
  if (params.wallet) out.wallet = params.wallet
  return out
}

/** 契约端点还没上线（404/405/501）或响应形状不对 —— 只有这些才降级，鉴权/网络错照常报错 */
function isContractMissing(e: unknown): boolean {
  if (e instanceof ApiError) return e.status === 404 || e.status === 405 || e.status === 501
  return e instanceof Error && e.message === 'response-shape'
}

/**
 * 旧端点只有页码、没有游标：用一个带前缀的伪游标记住翻到第几页。
 * 带上前缀还有个好处——翻页时能一眼看出"这条游标来自旧端点"，
 * 不会拿旧页码去当新接口的游标用。
 */
const LEGACY_CURSOR_PREFIX = 'legacy:'

function legacyCursor(page: number): string {
  return `${LEGACY_CURSOR_PREFIX}${page}`
}

function isLegacyCursor(cursor: string | null | undefined): boolean {
  return typeof cursor === 'string' && cursor.startsWith(LEGACY_CURSOR_PREFIX)
}

function legacyCursorPage(cursor: string | null | undefined): number {
  const n = Number(String(cursor ?? '').slice(LEGACY_CURSOR_PREFIX.length))
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1
}

/** 降级路径的前端过滤：只用已加载的行，宁可在界面上说清楚，也不假装服务端筛过了 */
function matchesClient(row: ConsoleTaskRow, f: TaskFilters): boolean {
  if (f.modelId && row.model_id !== f.modelId) return false
  if (f.provider && (row.provider ?? '') !== f.provider) return false
  if (f.errorCode && (row.error_code ?? '') !== f.errorCode) return false
  if (f.onlyProblem && !isProblem(row)) return false
  const range = windowRange(f)
  if (!range.date_from && !range.date_to) return true
  // 后端时间可能是无时区的 UTC 串，这里只比日期前缀：降级路径允许一天以内的边界误差
  const day = (row.created_at ?? '').slice(0, 10)
  if (range.date_from && day < range.date_from) return false
  if (range.date_to && day > range.date_to) return false
  return true
}

/** 详情字段：标签 13、正文 14，只在详情内使用，不复用共享 KeyValue 的 12px */
function DetailField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="cp-field-row">
      <span className="cp-field-label">{label}</span>
      <span className="cp-field-value">{children}</span>
    </div>
  )
}

/**
 * 任务日志：出问题时运营第一站。
 *
 * 取消：只对**还没交给上游**的任务（pending / running）开放，走
 * ``POST /api/admin/tasks/{id}/cancel``（与用户自助取消同一份后端逻辑，钱退原钱包）。
 * 重试仍然没有接口，所以这里依然不放重试按钮——不放按钮比放个点了没反应的强。
 *
 * 一屏回答三个问题：哪类任务多（状态 tab 数量）、哪类老失败（汇总条的失败率与错误码 Top）、
 * 哪家模型最慢（P50/P95 + 按模型分组）。筛选条件记住，换页回来不用重填。
 */
export default function Tasks() {
  const initial = useRef<TaskFilters>(loadFilters())
  const [filters, setFilters] = useState<TaskFilters>(initial.current)
  /** 搜索框草稿：只有 Enter / 查询才真的发请求（沿用原有交互） */
  const [qDraft, setQDraft] = useState(initial.current.q)

  const [rows, setRows] = useState<ConsoleTaskRow[]>([])
  const [total, setTotal] = useState(0)
  const [totalCapped, setTotalCapped] = useState(false)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')

  const [summary, setSummary] = useState<TaskSummary | null>(null)
  const [summaryError, setSummaryError] = useState('')

  /**
   * 这一次加载探测到新端点不可用（404/405/501 或形状不对）：退回旧端点 + 前端过滤。
   * 刻意**不缓存**这个结论——下一次加载（改条件、刷页、重开页面）都会先试新端点，
   * 后端升级上线后自动恢复，横幅自己消失。
   */
  const [degraded, setDegraded] = useState(false)

  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([])
  const [detail, setDetail] = useState<ConsoleTaskRow | null>(null)

  // 条件变了才重拉；group 只是视图切换，不该再打一次接口
  const queryKey = JSON.stringify(buildQuery(filters))
  const rangeKey = JSON.stringify(timeParams(filters))

  const fetchList = useCallback(
    async (params: ConsoleTaskQuery, append: boolean, cursor: string | null) => {
      if (append) setLoadingMore(true)
      else setLoading(true)
      try {
        let items: ConsoleTaskRow[] = []
        let next: string | null = null
        let nextTotal = 0
        let capped = false

        if (append && isLegacyCursor(cursor)) {
          // 上一页来自旧端点：继续按页码翻（不拿旧页码去当新接口的游标）
          const page = legacyCursorPage(cursor)
          const res = await consoleTasks({ ...legacyQuery(params), page, size: PAGE_SIZE })
          const pageItems = Array.isArray(res?.items) ? res.items : []
          const size = res?.size ?? PAGE_SIZE
          items = pageItems
          next = pageItems.length >= size ? legacyCursor(page + 1) : null
          nextTotal = typeof res?.total === 'number' ? res.total : pageItems.length
          setDegraded(true)
        } else {
          try {
            const res = await adminTasks({
              ...params,
              size: PAGE_SIZE,
              ...(append && cursor ? { cursor } : {}),
            })
            if (!Array.isArray(res?.items)) throw new Error('response-shape')
            items = res.items
            next = res.next_cursor ?? null
            nextTotal = typeof res.total === 'number' ? res.total : items.length
            capped = res.total_capped === true
            setDegraded(false)
          } catch (e) {
            if (!isContractMissing(e)) throw e
            // 退回旧端点，但只清这一屏：能力判断不落盘、不进 ref，下次加载照样先试新端点
            const res = await consoleTasks({ ...legacyQuery(params), page: 1, size: PAGE_SIZE })
            const pageItems = Array.isArray(res?.items) ? res.items : []
            const size = res?.size ?? PAGE_SIZE
            items = pageItems
            next = pageItems.length >= size ? legacyCursor(2) : null
            nextTotal = typeof res?.total === 'number' ? res.total : pageItems.length
            capped = false
            setDegraded(true)
          }
        }

        setRows((cur) => (append ? [...cur, ...items] : items))
        setNextCursor(next)
        setTotal(nextTotal)
        setTotalCapped(capped)
        setError('')
      } catch (e) {
        setError((e as Error).message)
        if (!append) {
          setRows([])
          setTotal(0)
          setNextCursor(null)
        }
      } finally {
        setLoading(false)
        setLoadingMore(false)
      }
    },
    [],
  )

  const fetchSummary = useCallback(
    async (range: { window?: string; date_from?: string; date_to?: string }) => {
      try {
        const res = await adminTaskSummary(range)
        if (!res || typeof res !== 'object' || !res.status_counts || !res.latency) {
          throw new Error('字段缺失')
        }
        setSummary({
          status_counts: res.status_counts ?? {},
          model_counts: Array.isArray(res.model_counts) ? res.model_counts : [],
          error_top: Array.isArray(res.error_top) ? res.error_top : [],
          latency: {
            p50_ms: res.latency?.p50_ms ?? null,
            p95_ms: res.latency?.p95_ms ?? null,
            sample: res.latency?.sample ?? 0,
          },
        })
        setSummaryError('')
      } catch (e) {
        // 汇总拿不到不是故障：隐藏数字，明说一句，列表照旧能用
        setSummary(null)
        setSummaryError((e as Error).message || '接口不可用')
      }
    },
    [],
  )

  useEffect(() => {
    void fetchList(JSON.parse(queryKey) as ConsoleTaskQuery, false, null)
  }, [queryKey, fetchList])

  useEffect(() => {
    void fetchSummary(JSON.parse(rangeKey) as { window?: string; date_from?: string; date_to?: string })
  }, [rangeKey, fetchSummary])

  useEffect(() => {
    saveFilters(filters)
  }, [filters])

  function patch(p: Partial<TaskFilters>) {
    setFilters((f) => ({ ...f, ...p }))
  }

  // 钱包两枚 chip：两个都亮 = 不限；点谁就只看谁；再点一下回到不限
  function toggleWallet(key: string) {
    setFilters((f) => {
      if (f.wallet.includes(key) && f.wallet.length === 2) return { ...f, wallet: [key] }
      if (f.wallet.includes(key) && f.wallet.length === 1) return { ...f, wallet: ['free', 'paid'] }
      return { ...f, wallet: [...f.wallet, key] }
    })
  }

  function toggleErrorCode(code: string) {
    setFilters((f) => ({ ...f, errorCode: f.errorCode === code ? '' : code }))
  }

  async function exportCsv() {
    const params = new URLSearchParams()
    const applied = buildQuery(filters)
    if (applied.q) params.set('q', applied.q)
    if (applied.status) params.set('status', applied.status)
    if (applied.wallet) params.set('wallet', applied.wallet)
    try {
      await downloadServerCsv(`/api/admin/console/tasks/export?${params.toString()}`, 'tasks.csv')
      message.success('已导出')
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  // 降级时把服务端不支持的条件在已加载的行上补做一遍
  const visibleRows = useMemo(
    () => (degraded ? rows.filter((r) => matchesClient(r, filters)) : rows),
    [rows, degraded, filters],
  )

  const groups = useMemo(() => {
    if (filters.group === 'flat') return []
    const map = new Map<string, ConsoleTaskRow[]>()
    for (const r of visibleRows) {
      const key =
        filters.group === 'model' ? r.model_id || '未标注模型' : r.provider || '未标注供应商'
      const list = map.get(key)
      if (list) list.push(r)
      else map.set(key, [r])
    }
    return [...map.entries()]
      .map(([key, items]) => ({
        key,
        items,
        failed: items.filter((r) => r.status === 'failed').length,
      }))
      .sort((a, b) => b.items.length - a.items.length || a.key.localeCompare(b.key, 'zh-Hans-CN'))
  }, [visibleRows, filters.group])

  const windowLabel = WINDOW_CHIPS.find((c) => c.key === filters.window)?.label ?? '当前时间段'
  /** 时间窗之外还叠了别的条件——空结果可能只是筛太窄，而不是这段时间真的没任务 */
  const narrowed =
    Boolean(filters.q.trim()) ||
    Boolean(filters.status) ||
    filters.wallet.length === 1 ||
    filters.onlyProblem ||
    Boolean(filters.modelId) ||
    Boolean(filters.provider) ||
    Boolean(filters.errorCode)

  const modelOptions = useMemo(() => {
    const fromSummary = (summary?.model_counts ?? []).map((m) => ({
      value: m.model_id,
      label: `${m.model_id}（${m.count}）`,
    }))
    if (fromSummary.length) return fromSummary
    const set = new Set<string>()
    for (const r of rows) if (r.model_id) set.add(r.model_id)
    return [...set].sort().map((v) => ({ value: v, label: v }))
  }, [summary, rows])

  const providerOptions = useMemo(() => {
    const set = new Set<string>()
    for (const r of rows) if (r.provider) set.add(r.provider)
    return [...set].sort().map((v) => ({ value: v, label: v }))
  }, [rows])

  /**
   * 窗口内一条任务都没有时，服务端如实返回 `status_counts: {}`。
   * 这不是故障（演示库最新任务停在 11-06，近 7 天天然为空），
   * 所以此时把计数当"无数据"：tab 不挂 0 徽标、KPI 写 —，再由空窗口引导指路。
   */
  const statusCounts =
    summary && Object.keys(summary.status_counts ?? {}).length > 0 ? summary.status_counts : null
  const windowTotal = useMemo(() => {
    if (!statusCounts) return 0
    return Object.values(statusCounts).reduce((sum, n) => sum + (Number(n) || 0), 0)
  }, [statusCounts])
  const failedCount = statusCounts?.failed ?? 0
  const failRate = windowTotal > 0 ? (failedCount / windowTotal) * 100 : 0

  const activeChips = useMemo(() => {
    const out: { key: string; label: string; onClose: () => void }[] = []
    if (filters.status) {
      const label = STATUS_TABS.find((t) => t.key === filters.status)?.label ?? filters.status
      out.push({ key: `status:${filters.status}`, label: `状态：${label}`, onClose: () => patch({ status: '' }) })
    }
    if (filters.wallet.length === 1) {
      const label = filters.wallet[0] === 'free' ? '免费' : '付费'
      out.push({
        key: `wallet:${filters.wallet[0]}`,
        label: `钱包：${label}`,
        onClose: () => patch({ wallet: ['free', 'paid'] }),
      })
    }
    if (filters.onlyProblem) {
      out.push({ key: 'problem', label: '只看有问题的', onClose: () => patch({ onlyProblem: false }) })
    }
    if (filters.window !== '7d') {
      const label = WINDOW_CHIPS.find((c) => c.key === filters.window)?.label ?? filters.window
      const range = windowRange(filters)
      const extra = filters.window === 'custom' && (range.date_from || range.date_to)
        ? `（${range.date_from || '不限'} ~ ${range.date_to || '不限'}）`
        : ''
      out.push({ key: 'window', label: `时间：${label}${extra}`, onClose: () => patch({ window: '7d' }) })
    }
    if (filters.modelId) {
      out.push({ key: 'model', label: `模型：${filters.modelId}`, onClose: () => patch({ modelId: '' }) })
    }
    if (filters.provider) {
      out.push({ key: 'provider', label: `供应商：${filters.provider}`, onClose: () => patch({ provider: '' }) })
    }
    if (filters.errorCode) {
      out.push({ key: 'error', label: `错误码：${filters.errorCode}`, onClose: () => patch({ errorCode: '' }) })
    }
    if (filters.q.trim()) {
      out.push({
        key: 'q',
        label: `关键词：${filters.q.trim()}`,
        onClose: () => {
          patch({ q: '' })
          setQDraft('')
        },
      })
    }
    return out
  }, [filters])

  function clearAllFilters() {
    setFilters({ ...DEFAULT_FILTERS })
    setQDraft('')
  }

  /** 空结果引导用：只放宽条件，不动用户刚选的时间窗 */
  function clearNarrowing() {
    setFilters((f) => ({
      ...f,
      q: '',
      status: '',
      wallet: ['free', 'paid'],
      onlyProblem: false,
      modelId: '',
      provider: '',
      errorCode: '',
    }))
    setQDraft('')
  }

  function toggleGroup(key: string) {
    setCollapsedGroups((cur) => (cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key]))
  }

  /** 只有还没交给上游的任务能取消：与后端 task_cancel 的可取消条件同界 */
  function isCancellable(row: ConsoleTaskRow): boolean {
    return row.status === 'pending' || row.status === 'running'
  }

  async function cancelRow(row: ConsoleTaskRow) {
    try {
      const res = await adminCancelTask(row.id)
      message.success(
        res.refunded > 0
          ? `已取消 ${row.id.slice(0, 8)}…，退回 ${res.refunded} 积分`
          : `已取消 ${row.id.slice(0, 8)}…`,
      )
      // 列表与汇总都要重拉：状态、失败率、错误码 Top 缓存会变
      void fetchList(JSON.parse(queryKey) as ConsoleTaskQuery, false, null)
      void fetchSummary(JSON.parse(rangeKey) as {
        window?: string
        date_from?: string
        date_to?: string
      })
    } catch (e) {
      const code = e instanceof ApiError ? e.code : ''
      if (code === 'task_already_submitted') {
        message.warning('这条任务已经交给上游了，取消无法中止；它跑完会按结果结算')
      } else if (code === 'task_not_cancellable') {
        message.info('任务已经结束，不能取消')
      } else if (code === 'not_found') {
        message.warning('任务不存在，可能已经被清理')
      } else {
        message.error(e instanceof ApiError ? e.message : '取消失败，请稍后再试')
      }
    }
  }

  const columns: TableProps<ConsoleTaskRow>['columns'] = [
    {
      title: '时间',
      dataIndex: 'created_at',
      width: 170,
      render: (v: string) => <span className="cp-num" style={{ fontSize: 13 }}>{fmtTime(v)}</span>,
    },
    { title: '用户', dataIndex: 'account', width: 120, ellipsis: true },
    {
      title: '模型',
      dataIndex: 'model_id',
      width: 200,
      ellipsis: { showTitle: false },
      render: (v: string) => (
        <Tooltip title={v} placement="topLeft">
          <span>
            <CodeText>{v}</CodeText>
          </span>
        </Tooltip>
      ),
    },
    {
      title: '钱包',
      dataIndex: 'wallet',
      width: 110,
      render: (v: string) => <Tag color={v === 'free' ? 'green' : 'blue'}>{fmtWallet(v)}</Tag>,
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 96,
      render: (v: string) => {
        const s = STATUS[v] ?? { text: v, color: 'default' }
        return <Tag color={s.color}>{s.text}</Tag>
      },
    },
    {
      title: '扣费',
      dataIndex: 'credit_cost',
      width: 88,
      render: (v: number) => <span className="cp-num">{v}</span>,
    },
    {
      title: '耗时',
      dataIndex: 'latency_ms',
      width: 96,
      render: (v: number) => <span className="cp-num">{fmtDuration(v)}</span>,
    },
    {
      /* 失败原因留出可读的最小宽度：截断但全文可 tooltip / 详情 / 复制 */
      title: '失败原因',
      dataIndex: 'error_message',
      width: 300,
      ellipsis: { showTitle: false },
      render: (v: string | null, row) =>
        v ? (
          <span style={{ display: 'flex', gap: 8, alignItems: 'center', minWidth: 0 }}>
            <Tooltip title={v} placement="topLeft">
              <span
                style={{
                  flex: '1 1 auto',
                  minWidth: 0,
                  fontSize: 13,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {v}
              </span>
            </Tooltip>
            <CopyButton value={v} label={`复制任务 ${row.id} 的失败原因`} />
          </span>
        ) : (
          <span style={{ color: 'var(--text-tertiary)' }}>—</span>
        ),
    },
    {
      title: '操作',
      width: 132,
      fixed: 'right',
      render: (_, row) => (
        <Space size={0}>
          <Button size="small" type="link" onClick={() => setDetail(row)}>
            详情
          </Button>
          {isCancellable(row) && (
            <Popconfirm
              title="取消这条任务？"
              description="预扣的积分会原路退回；已经交给上游的任务无法取消。"
              okText="取消任务"
              cancelText="再想想"
              onConfirm={() => void cancelRow(row)}
            >
              <Button size="small" type="link" danger data-testid={`task-cancel-${row.id}`}>
                取消
              </Button>
            </Popconfirm>
          )}
        </Space>
      ),
    },
  ]

  function renderTable(data: ConsoleTaskRow[], emptyText: string) {
    return (
      <Table<ConsoleTaskRow>
        rowKey="id"
        size="small"
        loading={loading}
        dataSource={data}
        pagination={false}
        scroll={{ x: 1220 }}
        locale={{ emptyText: <EmptyState text={emptyText} /> }}
        columns={columns}
      />
    )
  }

  return (
    <div className="console-page cp-tasks">
      <PageHeader
        title="任务日志"
        hint="按状态/钱包/关键词查每一次生成。失败原因可一键复制，贴进工单或群里。"
        extra={
          <Space size={8}>
            <Button size="small" onClick={() => void exportCsv()}>
              导出 CSV
            </Button>
            <Button
              size="small"
              onClick={() => {
                void fetchList(JSON.parse(queryKey) as ConsoleTaskQuery, false, null)
                void fetchSummary(JSON.parse(rangeKey) as { window?: string; date_from?: string; date_to?: string })
              }}
            >
              刷新
            </Button>
          </Space>
        }
      />

      {/* 顶部汇总条：本窗口任务数 / 失败率 / P50·P95 / 失败 Top 错误码（点一下即筛） */}
      <div className="cp-summary" role="group" aria-label="本窗口任务汇总" data-testid="tasks-summary">
        {summary ? (
          <>
            <span className="cp-kpi">
              任务 <span className="cp-kpi-num">{statusCounts ? windowTotal : '—'}</span>
            </span>
            <span className="cp-kpi">
              失败率{' '}
              {statusCounts ? (
                <>
                  <span className={`cp-kpi-num${failedCount > 0 ? ' cp-kpi-num--warn' : ''}`}>
                    {failRate.toFixed(1)}%
                  </span>
                  <span className="cp-kpi-sub">（{failedCount} 个）</span>
                </>
              ) : (
                <span className="cp-kpi-num">—</span>
              )}
            </span>
            <span className="cp-kpi">
              P50 <span className="cp-kpi-num">{fmtDuration(summary.latency.p50_ms)}</span>
            </span>
            <span className="cp-kpi">
              P95 <span className="cp-kpi-num">{fmtDuration(summary.latency.p95_ms)}</span>
            </span>
            <span className="cp-kpi cp-kpi-sub">样本 {summary.latency.sample}</span>
            {summary.error_top.length > 0 && (
              <div className="cp-err-tags" role="group" aria-label="失败 Top 错误码">
                <span className="cp-chip-label">失败 Top</span>
                {summary.error_top.slice(0, 6).map((e) => (
                  <button
                    key={e.error_code}
                    type="button"
                    className="cp-err-tag"
                    aria-pressed={filters.errorCode === e.error_code}
                    onClick={() => toggleErrorCode(e.error_code)}
                  >
                    {e.error_code}
                    <span className="cp-err-count">{e.count}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        ) : (
          <span className="cp-sub" data-testid="tasks-summary-unavailable">
            汇总暂不可用{summaryError ? `：${summaryError}` : ''}
          </span>
        )}
      </div>

      {/* 筛选面板：状态分类 + 快捷筛选 + 搜索收在同一容器 */}
      <div className="cp-filter-box">
        {/* 状态分类 tab：数量来自汇总；汇总拿不到就不显示数字（别拿本页计数冒充窗口计数） */}
        <div className="cp-kinds" role="group" aria-label="任务状态分类">
        <Segmented
          value={filters.status || 'all'}
          onChange={(v) => patch({ status: String(v) === 'all' ? '' : String(v) })}
          options={STATUS_TABS.map((t) => {
            const n = statusCounts ? (t.key ? (statusCounts[t.key] ?? 0) : windowTotal) : null
            return { value: t.key || 'all', label: n === null ? t.label : `${t.label} ${n}` }
          })}
        />
      </div>

      {/* 快捷筛选：chip 点一下就生效、再点一下取消 */}
      <div className="cp-filterbar">
        <div className="cp-chip-group" role="group" aria-label="钱包筛选">
          <span className="cp-chip-label">钱包</span>
          {WALLET_CHIPS.map((c) => (
            <button
              key={c.key}
              type="button"
              className="cp-chip"
              aria-pressed={filters.wallet.includes(c.key)}
              onClick={() => toggleWallet(c.key)}
            >
              {c.label}
            </button>
          ))}
        </div>
        <div className="cp-chip-group" role="group" aria-label="时间窗筛选">
          <span className="cp-chip-label">时间</span>
          {WINDOW_CHIPS.map((c) => (
            <button
              key={c.key}
              type="button"
              className="cp-chip"
              aria-pressed={filters.window === c.key}
              onClick={() => patch({ window: c.key })}
            >
              {c.label}
            </button>
          ))}
          {filters.window === 'custom' && (
            <span className="cp-date-range">
              <Input
                type="date"
                size="small"
                aria-label="开始日期"
                value={filters.dateFrom}
                onChange={(e) => patch({ dateFrom: e.target.value })}
              />
              <span className="cp-chip-label">至</span>
              <Input
                type="date"
                size="small"
                aria-label="结束日期"
                value={filters.dateTo}
                onChange={(e) => patch({ dateTo: e.target.value })}
              />
            </span>
          )}
        </div>
        <div className="cp-chip-group" role="group" aria-label="问题任务筛选">
          <button
            type="button"
            className="cp-chip"
            aria-pressed={filters.onlyProblem}
            onClick={() => patch({ onlyProblem: !filters.onlyProblem })}
          >
            只看有问题的
          </button>
        </div>
        <div className="cp-chip-group cp-chip-group--grow">
          <span className="cp-chip-label">模型</span>
          <FilterSelect
            value={filters.modelId || undefined}
            onChange={(v) => patch({ modelId: v ?? '' })}
            options={modelOptions}
            placeholder="全部模型"
            aria-label="模型筛选"
            width={220}
          />
        </div>
        {/* 供应商：只有真正拿到 provider 字段才出现，避免挂一个空下拉 */}
        {providerOptions.length > 0 && (
          <div className="cp-chip-group">
            <span className="cp-chip-label">供应商</span>
            <FilterSelect
              value={filters.provider || undefined}
              onChange={(v) => patch({ provider: v ?? '' })}
              options={providerOptions}
              placeholder="全部供应商"
              aria-label="供应商筛选"
              width={200}
            />
          </div>
        )}
        <div className="cp-chip-group" role="group" aria-label="分组视图">
          <span className="cp-chip-label">视图</span>
          <Segmented
            value={filters.group}
            onChange={(v) => patch({ group: String(v) as GroupMode })}
            options={GROUP_OPTIONS}
          />
        </div>
      </div>

      <div className="cp-filters" role="group" aria-label="任务筛选">
        <div className="cp-field">
          <label className="cp-label" htmlFor="task-q">搜索</label>
          <Input
            id="task-q"
            aria-label="搜索任务"
            allowClear
            value={qDraft}
            onChange={(e) => setQDraft(e.target.value)}
            onPressEnter={() => patch({ q: qDraft.trim() })}
            placeholder="账号 / 模型 / 错误码"
            style={{ width: 240 }}
          />
        </div>
        {/* 已选条件回显：逐条可删，另有「清除全部」 */}
        <div className="cp-active-filters" role="group" aria-label="已选筛选条件">
          {activeChips.length > 0 ? (
            <>
              <span className="cp-sub">已选：</span>
              {activeChips.map((c) => (
                <Tag
                  key={c.key}
                  closable
                  onClose={(e) => {
                    e.preventDefault()
                    c.onClose()
                  }}
                >
                  {c.label}
                </Tag>
              ))}
              <Button size="small" type="link" onClick={clearAllFilters}>
                清除全部
              </Button>
            </>
          ) : (
            <span className="cp-sub">按状态、钱包、时间、模型任意组合筛选，条件会记住</span>
          )}
        </div>
        {/* 关键词不是即选即查：显式按钮与 Enter 走同一个请求 */}
        <div className="cp-actions">
          <Button size="small" type="primary" onClick={() => patch({ q: qDraft.trim() })}>
            查询
          </Button>
        </div>
      </div>
      </div>

      {degraded && (
        <p className="cp-degraded" data-testid="tasks-degraded">
          数据服务升级中：模型 / 时间等筛选暂时只作用于当前已加载的条目，稍后自动恢复。
        </p>
      )}

      {error ? (
        <ErrorState
          error={error}
          onRetry={() => void fetchList(JSON.parse(queryKey) as ConsoleTaskQuery, false, null)}
        />
      ) : (
        <>
          {!loading && visibleRows.length === 0 ? (
            <div className="cp-empty-guide" data-testid="tasks-empty-guide">
              <p className="cp-empty-title">
                {filters.window === 'all'
                  ? narrowed
                    ? '没有符合当前条件的任务'
                    : '还没有任务'
                  : narrowed
                    ? `${windowLabel}没有符合条件的任务`
                    : `${windowLabel}没有任务`}
              </p>
              <p className="cp-sub">
                {narrowed
                  ? '条件可能太窄：先放宽时间窗，或者清掉模型 / 错误码这些附加条件。'
                  : '这段时间没有生成记录，往前放宽一点时间窗就能看到更早的任务。'}
              </p>
              <Space size={8} wrap>
                {filters.window !== '30d' && (
                  <Button size="small" onClick={() => patch({ window: '30d' })}>
                    查看近 30 天
                  </Button>
                )}
                {filters.window !== 'all' && (
                  <Button
                    size="small"
                    onClick={() => patch({ window: 'all', dateFrom: '', dateTo: '' })}
                  >
                    查看全部时间
                  </Button>
                )}
                {narrowed && (
                  <Button size="small" type="link" onClick={clearNarrowing}>
                    清除其它筛选
                  </Button>
                )}
              </Space>
            </div>
          ) : filters.group === 'flat' ? (
            <div className="cp-table">{renderTable(visibleRows, '没有符合条件的任务')}</div>
          ) : (
            <div className="cp-groups" data-testid="tasks-grouped">
              {groups.length === 0 ? (
                <div className="cp-state">没有符合条件的任务</div>
              ) : (
                groups.map((g) => {
                  const open = !collapsedGroups.includes(g.key)
                  const bodyId = `task-group-${filters.group}-${g.key}`
                  return (
                    <div className="cp-group" key={g.key}>
                      <button
                        type="button"
                        className="cp-group-head"
                        aria-expanded={open}
                        aria-controls={bodyId}
                        onClick={() => toggleGroup(g.key)}
                      >
                        <span className="cp-group-caret" aria-hidden="true">
                          {open ? '▾' : '▸'}
                        </span>
                        <span className="cp-group-title">
                          {g.key} · {g.items.length} 个
                          {g.failed > 0 ? ` · 失败 ${g.failed}` : ' · 无失败'}
                        </span>
                        <span className="cp-group-meta">{open ? '收起' : '展开'}</span>
                      </button>
                      {open && <div id={bodyId}>{renderTable(g.items, '没有符合条件的任务')}</div>}
                    </div>
                  )
                })
              )}
            </div>
          )}
          <div className="cp-loadmore">
            <span className="cp-sub" data-testid="tasks-total">
              共 {totalCapped ? `≥${total}` : total} 个
              {degraded ? `（已加载 ${rows.length} 个）` : ''}
            </span>
            {nextCursor ? (
              <Button
                size="small"
                loading={loadingMore}
                onClick={() => void fetchList(JSON.parse(queryKey) as ConsoleTaskQuery, true, nextCursor)}
              >
                加载更多
              </Button>
            ) : (
              <span className="cp-sub">{visibleRows.length > 0 ? '没有更多了' : ''}</span>
            )}
          </div>
        </>
      )}

      <Drawer
        open={Boolean(detail)}
        onClose={() => setDetail(null)}
        width="min(520px, 92vw)"
        title="任务详情"
        footer={
          <Button onClick={() => setDetail(null)} style={{ float: 'right' }}>
            关闭
          </Button>
        }
      >
        {detail && (
          /*
           * Drawer 默认 portal 到 body：它不是页面 .console-page 的后代，
           * 所以这里自带一个 console-page 根边界，局部样式才匹配得到。
           */
          <div className="console-page cp-detail-root">
            <div className="cp-detail">
              <section className="cp-detail-block">
                <h4 className="cp-detail-title">任务与用户</h4>
                <DetailField label="任务号"><CodeText>{detail.id}</CodeText></DetailField>
                <DetailField label="用户">{detail.account}</DetailField>
                <DetailField label="模型">
                  <CodeText>{detail.model_id}</CodeText>
                  {detail.model_uid ? <span> · {detail.model_uid}</span> : null}
                </DetailField>
                <DetailField label="创建">{fmtTime(detail.created_at)}</DetailField>
                <DetailField label="结束">{fmtTime(detail.finished_at)}</DetailField>
              </section>

              <section className="cp-detail-block">
                <h4 className="cp-detail-title">执行与费用</h4>
                <DetailField label="状态">{(STATUS[detail.status] ?? { text: detail.status }).text}</DetailField>
                <DetailField label="钱包">{fmtWallet(detail.wallet)}</DetailField>
                <DetailField label="扣费"><span className="cp-num">{detail.credit_cost} 积分</span></DetailField>
                {/* 毫秒精度保持原样；没有值就写 —，不出现裸 " ms" */}
                <DetailField label="耗时">
                  <span className="cp-num">
                    {detail.latency_ms == null ? '—' : `${detail.latency_ms} ms`}
                  </span>
                </DetailField>
                <DetailField label="产物">{detail.asset_id ?? '—'}</DetailField>
              </section>

              {(detail.error_code || detail.error_message) && (
                <section className="cp-detail-block">
                  <h4 className="cp-detail-title">
                    失败原因
                    {detail.error_message && (
                      <CopyButton
                        value={detail.error_message}
                        label={`复制任务 ${detail.id} 的失败原因`}
                      />
                    )}
                  </h4>
                  {detail.error_code && (
                    <DetailField label="错误码"><CodeText>{detail.error_code}</CodeText></DetailField>
                  )}
                  {detail.error_message && (
                    <div className="cp-error-text">{detail.error_message}</div>
                  )}
                </section>
              )}
            </div>
          </div>
        )}
      </Drawer>
    </div>
  )
}
