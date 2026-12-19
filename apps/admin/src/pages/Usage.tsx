import { Button, DatePicker, InputNumber, Modal, Segmented, Table, Tooltip, message } from 'antd'
import type { ColumnsType } from 'antd/es/table'
import dayjs from 'dayjs'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'

import {
  getUsage,
  setUsageBudget,
  type UsageBudget,
  type UsageByModel,
  type UsageByProvider,
  type UsageData,
  type UsageSeriesPoint,
  type UsageWindow
} from '../api'
import { ErrorState, PageHeader } from '../components/ui'
import {
  KIND_LABEL,
  ShareBar,
  UsageCards,
  UsageKpi,
  deltaOf,
  kindLabel,
  moneyText,
  n,
  pctText,
  providerLabel,
  rateText,
  shortMs,
  shortNum
} from './UsageCards'
import './console-pages.css'

const STORAGE_KEY = 'huabu_admin_usage_window'

const WINDOW_OPTIONS: { label: string; value: UsageWindow }[] = [
  { label: '今天', value: 'today' },
  { label: '近 7 天', value: '7d' },
  { label: '近 30 天', value: '30d' },
  { label: '近 90 天', value: '90d' },
  { label: '自定义', value: 'custom' }
]

const SORT_OPTIONS = [
  { label: '按花费', value: 'credits' },
  { label: '按 token', value: 'tokens' },
  { label: '按请求', value: 'requests' }
]

const VIEW_OPTIONS = [
  { label: '表格', value: 'table' },
  { label: '卡片', value: 'cards' }
]

type SortBy = 'credits' | 'tokens' | 'requests'
type ViewMode = 'table' | 'cards'

const isWindow = (v: string | null): v is UsageWindow =>
  v === 'today' || v === '7d' || v === '30d' || v === '90d' || v === 'custom'

/** 失败次数的同环比：成功率卡只说次数变化，不再重复一遍失败率 */
function failedCompare(failed: number, prev: { failed?: number; has_data?: boolean } | null) {
  if (!prev || !prev.has_data || typeof prev.failed !== 'number') return ''
  const diff = failed - prev.failed
  if (diff === 0) return '（与上期持平）'
  return `（较上期 ${diff > 0 ? '+' : '-'}${n(Math.abs(diff))} 次）`
}

/** 空态标题：自定义区间说「A 至 B 之间没有调用」，预设窗口说「近 7 天没有调用」 */
function emptyTitle(w: UsageWindow, from: string, to: string) {
  if (w === 'custom' && from && to) return `${from} 至 ${to} 之间没有调用`
  return `${windowText(w, from, to)}没有调用`
}

/** 窗口的人话文案：近 7 天 / 今天 / 所选区间 */
function windowText(w: UsageWindow | null, from?: string, to?: string) {
  switch (w) {
    case 'today':
      return '今天'
    case '7d':
      return '近 7 天'
    case '30d':
      return '近 30 天'
    case '90d':
      return '近 90 天'
    case 'custom':
      return from && to ? `${from} 至 ${to}` : '所选区间'
    default:
      return '这段时间'
  }
}

function readStoredWindow(): UsageWindow | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return isWindow(raw) ? raw : null
  } catch {
    return null
  }
}

/** 空的桶：后端只返回有数据的桶，没有调用的日子由前端按窗口补轴，别让两根柱子贴在一起造成误读 */
const emptyPoint = (date: string): UsageSeriesPoint => ({
  date,
  requests: 0,
  tasks: 0,
  succeeded: 0,
  failed: 0,
  credits: 0,
  cny: 0,
  free_tasks: 0,
  free_credits: 0,
  tokens: 0,
  prompt_tokens: 0,
  completion_tokens: 0,
  total_tokens: 0
})

/** 把最大值向上取到 1/2/5×10^n 的整数刻度，让坐标轴读数好看 */
function niceCeil(v: number) {
  if (!(v > 0)) return 0
  const exp = Math.pow(10, Math.floor(Math.log10(v)))
  const f = v / exp
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10
  return nice * exp
}

/** 按 meta.date_from..date_to 把有数据的桶铺到完整时间轴上（今天窗口铺 24 小时） */
function padSeries(
  points: UsageSeriesPoint[],
  grain: 'day' | 'hour',
  dateFrom?: string,
  dateTo?: string
): UsageSeriesPoint[] {
  if (!dateFrom || !dateTo) return points
  const byDate = new Map(points.map((p) => [p.date, p]))
  const out: UsageSeriesPoint[] = []
  if (grain === 'hour') {
    const start = dayjs(`${dateFrom} 00:00:00`)
    if (!start.isValid()) return points
    for (let i = 0; i < 24; i += 1) {
      const key = start.add(i, 'hour').format('YYYY-MM-DD HH:00')
      out.push(byDate.get(key) ?? emptyPoint(key))
    }
    return out
  }
  const start = dayjs(dateFrom)
  const end = dayjs(dateTo)
  if (!start.isValid() || !end.isValid()) return points
  const total = end.diff(start, 'day')
  // 超大自定义区间不补轴（避免几千个 DOM 节点），只画有数据的桶
  if (total < 0 || total > 400) return points
  for (let i = 0; i <= total; i += 1) {
    const key = start.add(i, 'day').format('YYYY-MM-DD')
    out.push(byDate.get(key) ?? emptyPoint(key))
  }
  return out
}

/**
 * 主图：成功/失败堆叠柱 + 花费折线（右轴）。
 * 没有图表库，手写内联 SVG：viewBox 固定、宽度交给 CSS，每个柱子带 <title> 支持 hover 读数。
 */
function UsageChart({ points, grain }: { points: UsageSeriesPoint[]; grain: 'day' | 'hour' }) {
  if (points.length === 0) return <div className="usage-empty-inline">这段时间每天都没有调用</div>
  const W = 760
  const H = 260
  const padL = 42
  const padR = 62
  const padT = 18
  const padB = 34
  const innerW = W - padL - padR
  const innerH = H - padT - padB
  const maxReq = Math.max(1, ...points.map((p) => p.tasks))
  const rawCny = Math.max(0, ...points.map((p) => p.cny))
  const hasCny = rawCny > 0
  // 有花费时才画右轴；刻度取 1/2/5 的整数档，避免出现 ¥0.0075 这种"看起来很精确"的假精度
  const maxCny = hasCny ? niceCeil(rawCny) : 0
  // 左轴取 4 的倍数，保证 5 条刻度线都是整数（53 次调用 → 0/14/28/42/56）
  const reqTop = Math.max(4, Math.ceil(maxReq / 4) * 4)
  const step = innerW / points.length
  const barW = Math.max(2, Math.min(26, step * 0.62))
  const yBottom = padT + innerH
  const yReq = (v: number) => yBottom - (v / reqTop) * innerH
  const yCny = (v: number) => (maxCny > 0 ? yBottom - (v / maxCny) * innerH : yBottom)
  const fmtCny = (v: number) => {
    if (v <= 0) return '0'
    if (v >= 100) return v.toFixed(0)
    if (v >= 10) return v.toFixed(1)
    if (v >= 1) return v.toFixed(2)
    return String(Number(v.toPrecision(2)))
  }
  const ticks = [0, 0.25, 0.5, 0.75, 1]
  const labelEvery = Math.max(1, Math.ceil(points.length / 8))
  const linePoints = points
    .map((p, i) => `${(padL + step * i + step / 2).toFixed(1)},${yCny(p.cny).toFixed(1)}`)
    .join(' ')

  return (
    <div className="usage-chart-wrap">
      <div className="usage-legend">
        <span className="usage-legend-item">
          <i className="usage-legend-dot usage-legend-dot--ok" aria-hidden="true" />成功
        </span>
        <span className="usage-legend-item">
          <i className="usage-legend-dot usage-legend-dot--bad" aria-hidden="true" />失败
        </span>
        {hasCny ? (
          <span className="usage-legend-item">
            <i className="usage-legend-line" aria-hidden="true" />花费（右轴，¥）
          </span>
        ) : (
          <span className="usage-legend-item usage-legend-item--muted">本期没有付费花费</span>
        )}
      </div>
      <svg
        className="usage-chart-svg"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`按${grain === 'day' ? '天' : '小时'}的调用量（成功/失败堆叠）与折算花费折线`}
      >
        <title>{`调用与花费：${points[0].date} 起共 ${points.length} 个${grain === 'day' ? '天' : '小时'}`}</title>
        {ticks.map((t) => (
          <g key={`grid-${t}`}>
            <line
              className="usage-chart-grid"
              x1={padL}
              x2={padL + innerW}
              y1={yReq(reqTop * t)}
              y2={yReq(reqTop * t)}
            />
            <text className="usage-chart-axis" x={padL - 8} y={yReq(reqTop * t) + 4} textAnchor="end">
              {shortNum(reqTop * t)}
            </text>
            {hasCny ? (
              <text className="usage-chart-axis" x={padL + innerW + 8} y={yCny(maxCny * t) + 4}>
                {`¥${fmtCny(maxCny * t)}`}
              </text>
            ) : null}
          </g>
        ))}
        {points.map((p, i) => {
          const x = padL + step * i + (step - barW) / 2
          const okH = (p.succeeded / maxReq) * innerH
          const badH = (p.failed / maxReq) * innerH
          const title = `${p.date}：调用 ${n(p.tasks)} 次（成功 ${n(p.succeeded)} / 失败 ${n(p.failed)}），花费 ${moneyText(p.cny)}，${n(p.tokens)} token`
          return (
            <g className="usage-chart-col" key={p.date}>
              <title>{title}</title>
              <rect
                className="usage-chart-bar usage-chart-bar--ok"
                x={x}
                y={yBottom - okH}
                width={barW}
                height={Math.max(okH, p.succeeded > 0 ? 1 : 0)}
                rx={2}
              />
              <rect
                className="usage-chart-bar usage-chart-bar--bad"
                x={x}
                y={yBottom - okH - badH}
                width={barW}
                height={Math.max(badH, p.failed > 0 ? 1 : 0)}
                rx={2}
              />
              {i % labelEvery === 0 ? (
                <text
                  className="usage-chart-axis"
                  x={padL + step * i + step / 2}
                  y={yBottom + 18}
                  textAnchor="middle"
                >
                  {grain === 'hour' ? p.date.slice(11, 16) : p.date.slice(5)}
                </text>
              ) : null}
            </g>
          )
        })}
        {hasCny ? <polyline className="usage-chart-spend" points={linePoints} fill="none" /> : null}
        {(hasCny ? points : []).map((p, i) => (
          <circle
            className="usage-chart-spend-dot"
            key={`dot-${p.date}`}
            cx={padL + step * i + step / 2}
            cy={yCny(p.cny)}
            r={p.cny > 0 ? 2.5 : 1.5}
          />
        ))}
      </svg>
    </div>
  )
}

export default function Usage() {
  const [params, setParams] = useSearchParams()
  // 时间窗以地址栏为唯一事实源：读 ?window= / ?from= / ?to=，
  // 只有地址栏没带窗口时才回落到上次记住的窗口（localStorage）。
  const storedRef = useRef<UsageWindow | null>(null)
  if (storedRef.current === null) storedRef.current = readStoredWindow()
  const urlWindow = params.get('window')
  const win: UsageWindow = isWindow(urlWindow) ? urlWindow : storedRef.current ?? '7d'
  const customFrom = params.get('from') ?? ''
  const customTo = params.get('to') ?? ''
  // 窗口写进 URL：可分享、可用浏览器前进后退，顺便记住到 localStorage。
  const writeWindow = useCallback(
    (next: UsageWindow, from?: string, to?: string) => {
      setParams(
        (prev) => {
          const nextParams = new URLSearchParams(prev)
          nextParams.set('window', next)
          if (next === 'custom') {
            if (from) nextParams.set('from', from)
            else nextParams.delete('from')
            if (to) nextParams.set('to', to)
            else nextParams.delete('to')
          } else {
            nextParams.delete('from')
            nextParams.delete('to')
          }
          return nextParams
        },
        { replace: true }
      )
    },
    [setParams]
  )
  const [sortBy, setSortBy] = useState<SortBy>('credits')
  const [view, setView] = useState<ViewMode>('table')

  const [data, setData] = useState<UsageData | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [budgetOverride, setBudgetOverride] = useState<UsageBudget | null>(null)
  const [dismissedFallback, setDismissedFallback] = useState(false)
  const [budgetOpen, setBudgetOpen] = useState(false)
  const [budgetInput, setBudgetInput] = useState<number | null>(null)
  const [savingBudget, setSavingBudget] = useState(false)

  const dataRef = useRef<UsageData | null>(null)
  const reqId = useRef(0)

  // 首次进来（或分享链接没带窗口）时把窗口补进地址栏，并记住这次的选择
  const bootstrapped = useRef(false)
  useEffect(() => {
    if (bootstrapped.current) return
    bootstrapped.current = true
    if (!isWindow(params.get('window'))) writeWindow(win)
    try {
      localStorage.setItem(STORAGE_KEY, win)
    } catch {
      /* 隐私模式下 localStorage 会抛，窗口记忆不是关键路径 */
    }
    // 只在挂载时对齐一次地址栏
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const load = useCallback(async () => {
    if (win === 'custom' && (!customFrom || !customTo)) return
    const id = ++reqId.current
    const hasData = dataRef.current !== null
    if (hasData) setRefreshing(true)
    else setLoading(true)
    setRefreshError(null)
    try {
      const next = await getUsage(
        win === 'custom'
          ? { window: 'custom', date_from: customFrom, date_to: customTo }
          : { window: win }
      )
      if (id !== reqId.current) return
      dataRef.current = next
      setData(next)
      setBudgetOverride(null)
      setError(null)
    } catch (e) {
      if (id !== reqId.current) return
      const text = e instanceof Error ? e.message : '统计服务不可用'
      if (dataRef.current) setRefreshError(text)
      else setError(text)
    } finally {
      if (id === reqId.current) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [win, customFrom, customTo])

  useEffect(() => {
    void load()
  }, [load])

  // 换了时间窗就重新尊重后端的回落结果
  useEffect(() => {
    setDismissedFallback(false)
  }, [win, customFrom, customTo])

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, win)
    } catch {
      /* 同上，窗口记忆失败不影响页面 */
    }
  }, [win])

  const budget = budgetOverride ?? data?.budget ?? null
  const totals = data?.totals ?? null
  const series = data?.series ?? []
  const meta = data?.meta ?? null
  const prev = totals?.prev ?? null
  const axis = useMemo(
    () => padSeries(series, meta?.grain ?? 'day', meta?.date_from, meta?.date_to),
    [series, meta]
  )
  const hasData = Boolean(data && totals?.has_data && series.length > 0)

  const sortedModels = useMemo(() => {
    const list = [...(data?.by_model ?? [])]
    const key: 'credits' | 'tokens' | 'tasks' = sortBy === 'credits' ? 'credits' : sortBy === 'tokens' ? 'tokens' : 'tasks'
    list.sort((a, b) => b[key] - a[key] || b.tasks - a.tasks)
    return list
  }, [data, sortBy])

  const providerColumns: ColumnsType<UsageByProvider> = [
    {
      title: '供应商',
      dataIndex: 'provider',
      render: (v: string, r) => (
        <span className="usage-name" title={providerLabel(v)}>
          {providerLabel(v)}
          <span className="cp-sub"> · {r.models} 个模型</span>
        </span>
      )
    },
    {
      title: '调用',
      dataIndex: 'tasks',
      align: 'right',
      width: 100,
      render: (v: number, r) => (
        <span className="cp-num">
          {n(v)}
          {r.failed > 0 ? <span className="usage-fail"> · 失败 {n(r.failed)}</span> : null}
        </span>
      )
    },
    {
      title: '花费占比',
      dataIndex: 'share_pct',
      width: 150,
      render: (v: number, r) => <ShareBar pct={v} label={providerLabel(r.provider)} />
    },
    {
      title: '失败率',
      dataIndex: 'fail_rate',
      align: 'right',
      width: 85,
      render: (v: number | null) => <span className="cp-num">{rateText(v)}</span>
    },
    {
      title: 'P95 耗时',
      dataIndex: 'p95_ms',
      align: 'right',
      width: 90,
      render: (v: number) => <span className="cp-num">{shortMs(v)}</span>
    },
    {
      title: '花费',
      dataIndex: 'cny',
      align: 'right',
      width: 140,
      render: (v: number, r) => (
        <span className="cp-num">
          {moneyText(v)}
          <span className="usage-sub-inline"> · {n(r.credits)} 积分</span>
        </span>
      )
    },
    {
      title: 'Token',
      dataIndex: 'tokens',
      align: 'right',
      width: 100,
      render: (v: number) => <span className="cp-num">{n(v)}</span>
    }
  ]

  const modelColumns: ColumnsType<UsageByModel> = [
    {
      title: '模型 × 供应商',
      dataIndex: 'display_name',
      width: 195,
      render: (v: string, r) => (
        <span className="usage-name" title={`${r.model} · ${providerLabel(r.provider)}`}>
          {v || r.model}
          <span className="cp-sub">
            {' '}
            · {kindLabel(r.kind)} · {providerLabel(r.provider)}
          </span>
        </span>
      )
    },
    {
      title: '调用',
      dataIndex: 'tasks',
      align: 'right',
      width: 120,
      render: (v: number, r) => (
        <span className="cp-num">
          {n(v)}
          {r.failed > 0 ? <span className="usage-fail"> · 失败 {n(r.failed)}</span> : null}
        </span>
      )
    },
    {
      title: '花费占比',
      dataIndex: 'share_pct',
      width: 145,
      render: (v: number, r) => <ShareBar pct={v} label={r.display_name || r.model} />
    },
    {
      title: '失败率',
      dataIndex: 'fail_rate',
      align: 'right',
      width: 85,
      render: (v: number | null) => <span className="cp-num">{rateText(v)}</span>
    },
    {
      title: 'P95 耗时',
      dataIndex: 'p95_ms',
      align: 'right',
      width: 95,
      render: (v: number) => <span className="cp-num">{shortMs(v)}</span>
    },
    {
      title: '花费',
      dataIndex: 'cny',
      align: 'right',
      width: 140,
      render: (v: number, r) => (
        <span className="cp-num">
          {moneyText(v)}
          <span className="usage-sub-inline"> · {n(r.credits)} 积分</span>
        </span>
      )
    },
  ]

  const openBudget = () => {
    setBudgetInput(budget?.monthly_cny ?? null)
    setBudgetOpen(true)
  }

  const saveBudget = async (value: number | null) => {
    setSavingBudget(true)
    try {
      const next = await setUsageBudget(value)
      setBudgetOverride(next)
      setBudgetOpen(false)
      message.success(value == null ? '已清除月度预算' : `月度预算已设为 ${moneyText(value)}`)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '保存月度预算失败')
    } finally {
      setSavingBudget(false)
    }
  }

  const updatedAt = data?.meta.updated_at ?? ''
  const dayCount = Math.max(1, meta?.range_days ?? 1)

  const rateDelta =
    totals?.success_rate != null && prev?.success_rate != null
      ? { base: true, value: (totals.success_rate - prev.success_rate) * 100 }
      : { base: false, value: 0 }

  return (
    <div className="console-page usage-page">
      <PageHeader
        title="用量统计"
        hint="按天看调用量与花费走势，再按供应商、模型、用户和错误码拆开。金额只折算付费任务的记账积分，不含免费额度，也不等于供应商账单。"
        extra={
          <div className="usage-header-extra">
            {updatedAt ? (
              <span className="cp-sub" title={`服务端统计时间（${meta?.timezone ?? 'Asia/Shanghai'}）：${updatedAt}`}>
                数据更新于 {updatedAt.slice(11, 19)}
              </span>
            ) : null}
            <Button size="small" loading={refreshing} onClick={() => void load()}>
              刷新
            </Button>
          </div>
        }
      />

      <div className="usage-toolbar" role="group" aria-label="时间范围">
        <Segmented
          options={WINDOW_OPTIONS}
          value={win}
          onChange={(v) => writeWindow(v as UsageWindow)}
        />
        {win === 'custom' ? (
          <div className="usage-range">
            <DatePicker
              value={customFrom ? dayjs(customFrom) : null}
              onChange={(d) => writeWindow('custom', d ? d.format('YYYY-MM-DD') : '', customTo)}
              placeholder="开始日期"
              allowClear={false}
            />
            <span className="cp-sub">至</span>
            <DatePicker
              value={customTo ? dayjs(customTo) : null}
              onChange={(d) => writeWindow('custom', customFrom, d ? d.format('YYYY-MM-DD') : '')}
              placeholder="结束日期"
              allowClear={false}
            />
            {!customFrom || !customTo ? <span className="cp-sub">选好起止日期后自动读取</span> : null}
          </div>
        ) : null}
        {hasData ? (
          <div className="usage-toolbar-right" role="group" aria-label="视图切换">
            <Segmented options={VIEW_OPTIONS} value={view} onChange={(v) => setView(v as ViewMode)} />
          </div>
        ) : null}
      </div>

      {meta?.fallback_from ? (
        <div className="usage-fallback" role="status">
          <span>
            {windowText(meta.fallback_from)}没有调用，已显示{windowText(meta.actual_window)}
            {meta.latest_task_date ? `（数据最新到 ${meta.latest_task_date}）` : ''}
          </span>
          {dismissedFallback ? (
            <Button size="small" type="link" onClick={() => setDismissedFallback(false)}>
              仍显示{windowText(meta.actual_window)}
            </Button>
          ) : (
            <Button size="small" type="link" onClick={() => setDismissedFallback(true)}>
              回到{windowText(meta.fallback_from)}
            </Button>
          )}
        </div>
      ) : null}

      {refreshError ? (
        <div className="cp-stale" role="status">
          {refreshing ? '正在读取新范围…' : '刷新新范围失败，数字仍是旧的。'}
        </div>
      ) : null}

      {loading && !data ? (
        <div className="usage-skeleton" role="status" aria-live="polite">
          <span className="cp-sub">正在读取用量…</span>
          <div className="usage-skeleton-kpis">
            {[0, 1, 2, 3].map((i) => (
              <div className="cp-stat usage-skeleton-block" key={i} />
            ))}
          </div>
          <div className="usage-skeleton-block usage-skeleton-chart" />
        </div>
      ) : null}

      {error ? <ErrorState error={error} onRetry={() => void load()} /> : null}

      {data && (!hasData || dismissedFallback) && !loading ? (
        <div className="usage-empty-page" role="status">
          <div className="usage-empty-title">{emptyTitle(win, customFrom, customTo)}</div>
          <div className="cp-sub">
            {meta?.latest_task_date ? `数据最新到 ${meta.latest_task_date}` : '库里还没有任何调用记录'}
          </div>
          <div className="usage-empty-actions">
            {win !== '30d' ? <Button onClick={() => writeWindow('30d')}>查看近 30 天</Button> : null}
            {win !== '90d' ? <Button onClick={() => writeWindow('90d')}>查看近 90 天</Button> : null}
          </div>
        </div>
      ) : null}

      {data && hasData && !dismissedFallback && totals && prev ? (
        <>
          <div className="cp-stat-grid usage-kpis">
            <UsageKpi
              label="调用次数"
              value={n(totals.tasks)}
              unit="次"
              delta={deltaOf(totals.tasks, prev.tasks)}
              spark={axis.map((p) => p.tasks)}
              sparkLabel="每天的调用次数"
              sub={
                <>
                  成功 {n(totals.tasks - totals.failed)} · 失败 {n(totals.failed)}
                  {totals.free_tasks > 0 ? ` · 免费任务 ${n(totals.free_tasks)}` : ''}
                </>
              }
            />
            <UsageKpi
              label="Token（输入 + 输出）"
              value={shortNum(totals.tokens)}
              delta={deltaOf(totals.tokens, prev.tokens)}
              spark={axis.map((p) => p.tokens)}
              sparkLabel="每天的 token 用量"
              sub={
                <>
                  输入 {n(totals.prompt_tokens)} · 输出 {n(totals.completion_tokens)}
                </>
              }
            />
            <UsageKpi
              label="花费"
              value={moneyText(totals.cny)}
              delta={totals.credits > 0 ? deltaOf(totals.cny, prev.cny) : null}
              emptyDelta={totals.credits > 0 ? undefined : '本期无付费花费'}
              spark={axis.map((p) => p.cny)}
              sparkLabel="每天折算花费"
              sub={
                <>
                  记账积分 {n(totals.credits)}
                  {totals.free_credits > 0 ? ` · 免费额度 ${n(totals.free_credits)}` : ''}
                  <Tooltip title={data.cny_label}>
                    <span className="usage-help"> 口径</span>
                  </Tooltip>
                </>
              }
            />
            <UsageKpi
              label="成功率"
              value={totals.success_rate == null ? '—' : rateText(totals.success_rate, 1)}
              delta={rateDelta}
              deltaUnit="pt"
              spark={series.map((p) => (p.tasks > 0 ? (p.succeeded / p.tasks) * 100 : 0))}
              sparkLabel="每天的成功率"
              sub={
                totals.fail_rate == null
                  ? '这段时间没有调用，无法计算成功率'
                  : `失败 ${n(totals.failed)} 次${failedCompare(totals.failed, prev)}`
              }
            />
          </div>

          <div className="usage-grid">
            <div className="usage-main">
              <section className="usage-panel" aria-label="调用与花费走势">
                <div className="usage-panel-head">
                  <h3>调用量（成功 / 失败）与花费</h3>
                  <span className="cp-sub">
                    上海时区自然{meta?.grain === 'hour' ? '小时' : '日'} · 近 {dayCount} 天
                  </span>
                </div>
                <UsageChart points={axis} grain={meta?.grain ?? 'day'} />
              </section>

              <section className="usage-panel" aria-label="按供应商">
                <div className="usage-panel-head">
                  <h3>按供应商</h3>
                  <span className="cp-sub">
                    {data.share_basis === 'credits' ? '占比按花费' : '占比按调用次数（本期没有付费花费）'}
                  </span>
                </div>
                <Table
                  className="cp-table usage-table usage-table--fixed"
                  columns={providerColumns}
                  dataSource={data.by_provider}
                  rowKey="provider"
                  pagination={false}
                  size="small"
                  locale={{ emptyText: <div className="usage-empty-inline">这段时间没有调用</div> }}
                />
              </section>

              <section className="usage-panel" aria-label="按模型与供应商">
                <div className="usage-panel-head">
                  <h3>按「模型 × 供应商」</h3>
                  <div className="usage-panel-tools">
                    <span className="cp-sub">只列花费最高的 {data.by_model.length} 行</span>
                    <Segmented
                      options={SORT_OPTIONS}
                      value={sortBy}
                      size="small"
                      onChange={(v) => setSortBy(v as SortBy)}
                    />
                  </div>
                </div>
                {view === 'cards' ? (
                  <UsageCards items={sortedModels} />
                ) : (
                  <Table
                    className="cp-table usage-table usage-table--fixed"
                    columns={modelColumns}
                    dataSource={sortedModels}
                    rowKey={(r) => `${r.provider}/${r.model}/${r.model_uid ?? ''}`}
                    pagination={false}
                    size="small"
                    locale={{ emptyText: <div className="usage-empty-inline">这段时间没有调用</div> }}
                  />
                )}
              </section>
            </div>

            <aside className="usage-rail" aria-label="用量侧栏">
              <section className="usage-panel usage-budget">
                <div className="usage-panel-head">
                  <h3>月度预算</h3>
                  <span className="cp-sub">{budget?.month ?? '本月'}</span>
                </div>
                {budget && budget.monthly_cny != null ? (
                  <>
                    <div className="usage-budget-line">
                      <span className="usage-budget-used cp-num">{moneyText(budget.used_cny)}</span>
                      <span className="cp-sub"> / {moneyText(budget.monthly_cny)}</span>
                    </div>
                    <div
                      className="usage-budget-track"
                      role="img"
                      aria-label={`本月已用 ${pctText(budget.pct)}`}
                    >
                      <span
                        className="usage-budget-fill"
                        data-over={(budget.pct ?? 0) >= 100 ? 'true' : undefined}
                        style={{ width: `${Math.min(100, Math.max(0, budget.pct ?? 0))}%` }}
                      />
                    </div>
                    <div className="usage-budget-meta">
                      <span>已用 {pctText(budget.pct)}</span>
                      <span>月底预计 {moneyText(budget.projected_cny)}</span>
                    </div>
                    <Button size="small" onClick={openBudget}>
                      调整预算
                    </Button>
                  </>
                ) : (
                  <div className="usage-budget-empty">
                    <div className="cp-sub">还没有设置月度预算。设置后这里会显示本月已用额度和按日均外推的月底预计。</div>
                    <Button size="small" onClick={openBudget}>
                      设置月度预算
                    </Button>
                  </div>
                )}
              </section>

              <section className="usage-panel" aria-label="花费最高的用户">
                <div className="usage-panel-head">
                  <h3>Top 用户</h3>
                  <span className="cp-sub">{data.share_basis === 'credits' ? '按花费' : '按调用次数'}</span>
                </div>
                {data.top_users.length === 0 ? (
                  <div className="usage-empty-inline">这段时间没有用户产生花费</div>
                ) : (
                  <ul className="usage-rail-list">
                    {data.top_users.map((u) => (
                      <li className="usage-rail-row" key={u.user_id}>
                        <div className="usage-rail-row-head">
                          <span className="usage-name" title={u.account}>
                            {u.account || '—'}
                          </span>
                          <span className="cp-num">{moneyText(u.cny)}</span>
                        </div>
                        <ShareBar pct={u.share_pct} label={u.account} />
                        <div className="cp-sub">
                          {n(u.requests)} 次调用 · {n(u.credits)} 积分
                          {u.failed > 0 ? ` · 失败 ${n(u.failed)}` : ''}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="usage-panel" aria-label="错误码分布">
                <div className="usage-panel-head">
                  <h3>错误码 Top 10</h3>
                  <span className="cp-sub">占失败总数</span>
                </div>
                {data.errors.length === 0 ? (
                  <div className="usage-empty-inline">这段时间没有失败调用</div>
                ) : (
                  <ul className="usage-rail-list">
                    {data.errors.map((e) => (
                      <li className="usage-rail-row" key={e.error_code}>
                        <div className="usage-rail-row-head">
                          <span className="usage-name usage-code" title={e.error_code}>
                            {e.error_code || '—'}
                          </span>
                          <span className="cp-num">{n(e.count)}</span>
                        </div>
                        <ShareBar pct={e.share_pct} label={e.error_code} />
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <div className="cp-note usage-notes">{data.credits_label}</div>
            </aside>
          </div>
        </>
      ) : null}

      <Modal
        open={budgetOpen}
        title="月度预算"
        okText="保存"
        cancelText="取消"
        confirmLoading={savingBudget}
        onCancel={() => setBudgetOpen(false)}
        onOk={() => void saveBudget(budgetInput)}
        destroyOnHidden
      >
        <div className="cp-sub" style={{ marginBottom: 10 }}>
          按人民币设置本月花费上限。只用于展示额度消耗与月底外推，不会阻断调用。
        </div>
        <InputNumber
          min={0}
          step={100}
          value={budgetInput}
          onChange={(v) => setBudgetInput(typeof v === 'number' ? v : null)}
          prefix="¥"
          placeholder="例如 500"
          style={{ width: '100%' }}
          aria-label="月度预算金额"
        />
        {budget?.monthly_cny != null ? (
          <Button type="link" danger size="small" onClick={() => void saveBudget(null)} style={{ paddingLeft: 0 }}>
            清除预算
          </Button>
        ) : null}
      </Modal>
    </div>
  )
}
