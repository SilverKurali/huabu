import { Alert, Button, Popconfirm, Skeleton, Tag, message } from 'antd'
import { useCallback, useEffect, useState } from 'react'

import {
  dismissDashboardTodo,
  fetchDismissedTodos,
  getDashboardSummary,
  getOverviewData,
  getTrends,
  restoreDashboardTodo,
  setModelEnabled,
  type DismissedTodo,
  type DashboardFunnelStage,
  type DashboardRankModel,
  type DashboardRankProvider,
  type DashboardSeriesPoint,
  type DashboardSummary,
  type DashboardTodo,
  type DashboardWindow,
  type OverviewData,
  type TrendsData,
} from '../api'
import { ErrorState, PageHeader } from '../components/ui'
import './console-pages.css'

/**
 * 工作台首页：从「一堆绝对值」改成「能不能立刻做决策」。
 *
 * L1 决策条 —— 四个可点卡片（任务 / 成功率 / 消耗 / 充值），每张带对比与迷你走势；
 * L2 待办队列 —— 按 severity 排序，能跳转也能忽略；
 * L3 图表区 —— 任务趋势（含昨日同期虚线）、消耗与充值双序列、模型/供应商排行；
 * L4 漏斗 —— 提交 → 排队 → 成功 → 付费 与每段流失。
 *
 * 数据主源是 `GET /api/admin/dashboard/summary?window=…`。后端没上线时这条路由是 404，
 * 此时退回旧的 `/api/admin/overview` + `/api/admin/trends`，并在页面上明说
 * 「汇总接口暂不可用，显示基础数据」——拿不到的数一律显示「—」，绝不编造。
 *
 * 图表全部是手写内联 SVG（仓库没有图表库，也不为图表加依赖）：viewBox + 100% 宽度自适应，
 * 每张图都有 <title>/aria-label；色彩只取令牌，品牌青全屏只有两处强调。
 */

const WINDOWS = [
  { key: '1d', label: '近 1 天', hours: 24, short: '近 24 小时', kpiPrefix: '今日', deltaPrefix: '对比昨日' },
  { key: '7d', label: '近 7 天', hours: 168, short: '近 7 天', kpiPrefix: '近 7 天', deltaPrefix: '对比上周' },
  { key: '30d', label: '近 30 天', hours: 720, short: '近 30 天', kpiPrefix: '近 30 天', deltaPrefix: '对比上期' },
] as const

type WindowMeta = (typeof WINDOWS)[number]

const STORAGE_KEY = 'huabu_admin_dashboard_window'
const POLL_MS = 30000

function isWindowKey(v: unknown): v is DashboardWindow {
  return v === '1d' || v === '7d' || v === '30d'
}

function windowMeta(key: string | null | undefined): WindowMeta {
  return WINDOWS.find((w) => w.key === key) ?? WINDOWS[0]
}

/**
 * 生效窗口。
 *
 * 后端契约里 `window.kind` 是**请求**的那一档，窗口内 0 任务自动回落时它不变，
 * 只有 `granularity` / `buckets` / `date_from…date_to` 是真实生效的。所以标题、卡片
 * 前缀、横轴口径一律按「生效」推，否则会出现「近 24 小时无数据，已显示近 24 小时」
 * 这种自相矛盾的提示，以及 30 天数据配「今日任务数」的标题。
 */
interface EffectiveWindow {
  key: DashboardWindow
  /** 近 24 小时 / 近 7 天 / 近 30 天 */
  short: string
  /** 今日 / 近 7 天 / 近 30 天 */
  kpiPrefix: string
  deltaPrefix: string
  granularity: 'hour' | 'day'
  buckets: number
  /** 后端自动回落过（window.fallback_from 非空） */
  fellBack: boolean
}

function effectiveWindowOf(s: DashboardSummary | null, requested: WindowMeta): EffectiveWindow {
  const w = s?.window
  const series = s?.series
  const granularity: 'hour' | 'day' =
    w?.granularity === 'day' || series?.granularity === 'day' ? 'day' : 'hour'
  const pointCount = Array.isArray(series?.points) ? (series?.points?.length ?? 0) : 0
  const buckets = num(w?.buckets) ?? pointCount ?? 0

  let key: DashboardWindow
  if (granularity === 'hour') {
    key = '1d'
  } else if (buckets >= 28) {
    key = '30d'
  } else if (buckets >= 6) {
    key = '7d'
  } else {
    // 桶数异常（比如只有 2 天）：退回请求值，别把标签编成别的档
    key = requested.key
  }
  // 后端 window.kind 是生效窗口的权威值（回落时会跟请求值不同）；只要它和
  // granularity 自洽就采信它，否则保留上面的桶数推断，不至于把 30 天写成今日
  const kind = w?.kind
  if (kind === '1d' || kind === '7d' || kind === '30d') {
    const expectedGranularity = kind === '1d' ? 'hour' : 'day'
    if (expectedGranularity === granularity) key = kind
  }
  const meta = windowMeta(key)
  return {
    key,
    short: meta.short,
    kpiPrefix: meta.kpiPrefix,
    deltaPrefix: meta.deltaPrefix,
    granularity,
    buckets: buckets || (granularity === 'hour' ? 24 : meta.hours / 24),
    fellBack: Boolean(w?.fallback_from),
  }
}

/** 时间窗写在 hash query 里（?window=7d），分享链接能复现同一个视图 */
function readWindowFromHash(): DashboardWindow | null {
  if (typeof window === 'undefined') return null
  const hash = window.location.hash.replace(/^#/, '')
  const query = hash.split('?')[1]
  if (!query) return null
  const raw = new URLSearchParams(query).get('window')
  return isWindowKey(raw) ? raw : null
}

function writeWindowToHash(key: DashboardWindow) {
  if (typeof window === 'undefined') return
  const hash = window.location.hash.replace(/^#/, '') || '/'
  const [path, query] = hash.split('?')
  const params = new URLSearchParams(query ?? '')
  params.set('window', key)
  const next = `#${path || '/'}?${params.toString()}`
  if (window.location.hash !== next) window.history.replaceState(null, '', next)
}

// ---------- 数字/时间格式化 ----------

const NAIVE_DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?$/

/** SQLite 读回来的 naive datetime 当 UTC 解释，否则东八区整体早 8 小时（同 format.ts） */
function toDate(iso: string | null | undefined): Date | null {
  if (!iso) return null
  const s = iso.trim()
  const d = NAIVE_DATETIME.test(s) ? new Date(`${s.replace(' ', 'T')}Z`) : new Date(s)
  return Number.isNaN(d.getTime()) ? null : d
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function numSeries(v: unknown): (number | null)[] {
  if (!Array.isArray(v)) return []
  return v.map((x) => num(x))
}

/** delta_pct 是百分比数值；null 表示上一期无基数 —— 显示「—」，不编 0% 也不编 100% */
function formatDelta(deltaPct: number | null): string {
  if (deltaPct === null) return '—'
  const sign = deltaPct > 0 ? '+' : deltaPct < 0 ? '-' : ''
  return `${sign}${Math.abs(deltaPct).toFixed(1)}%`
}

/** 带符号地格式化一个非负数值：+2 次 / -105 积分 / 0 */
/** 主数值用：负数才带符号（正的消耗写「48,210 积分」，不是「+48,210」） */
function amount(n: number): string {
  return n < 0 ? `-${fmtInt(Math.abs(n))}` : fmtInt(n)
}

function signed(n: number, format: (nonNegative: number) => string): string {
  if (n > 0) return `+${format(n)}`
  if (n < 0) return `-${format(Math.abs(n))}`
  return format(0)
}

/**
 * 环比一行拆成「前缀 + 数值」两段，样式层才能在窄卡片里先压缩前缀、
 * 永远不截断百分比（「对比昨日」→「昨」，`-12.3%` 完整）。
 *
 * 百分比在小基数上会失控（上一期 1 次、这期 3 次 = +200%），所以：
 * - `prev` 为 null / 0 → 「—」（没有基数就不编百分比）
 * - |prev| < 5 → 只说绝对值变化：「比昨日 +2 次」
 * - 其余才给百分比
 */
/** 比率型指标（0–1）不看百分比变化：直接用百分点差；prev 为 0/null 就写「—」 */
function rateLineOf(
  prev: number | null,
  cur: number | null,
  prefix: string,
): { prefix: string; value: string } {
  if (prev === null || prev === 0 || cur === null) return { prefix, value: '—' }
  const diff = (cur - prev) * 100
  const sign = diff > 0 ? '+' : diff < 0 ? '-' : ''
  return { prefix, value: `${sign}${Math.abs(diff).toFixed(1)} pp` }
}

function deltaLine(opts: {
  deltaPct: number | null
  prev: number | null
  cur: number | null
  prefix: string
  /** 绝对值变化怎么显示（只负责非负部分，符号由 signed 加） */
  abs: (nonNegative: number) => string
}): { prefix: string; value: string } {
  const { deltaPct, prev, cur, prefix, abs } = opts
  if (prev === null || prev === 0) return { prefix, value: '—' }
  // 基数太小或比例失控（-328.3%、+502.0%）时百分比没有决策价值：直接给绝对差
  const bigJump = deltaPct !== null && Math.abs(deltaPct) > 200
  if ((Math.abs(prev) < 5 || bigJump) && cur !== null) {
    return { prefix: prefix.replace('对比', '比'), value: signed(cur - prev, abs) }
  }
  return { prefix, value: formatDelta(deltaPct) }
}

/** 刻度步长取 1/2/5×10^n：0 起步、等距整数，别出现 5/3/0 这种不均匀刻度 */
function niceScale(rawMax: number, tickCount = 3): { max: number; ticks: number[] } {
  const max = rawMax > 0 && Number.isFinite(rawMax) ? rawMax : 1
  const rough = max / Math.max(1, tickCount)
  const exp = Math.floor(Math.log10(rough))
  const base = Math.pow(10, exp)
  const norm = rough / base
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * base
  const top = Math.ceil(max / step) * step
  const ticks: number[] = []
  for (let v = 0; v <= top + step / 2; v += step) {
    ticks.push(Math.round(v * 1000) / 1000)
  }
  return { max: top, ticks }
}

/** 主数值与单位分开：'97.3' + '%'，避免 28px 里塞一串字符把卡片撑开 */
function pctParts(ratio: number | null): { text: string; unit: string | null } {
  if (ratio === null) return { text: '—', unit: null }
  const pct = ratio > 1.0001 ? ratio : ratio * 100
  return { text: pct.toFixed(1), unit: '%' }
}

function fmtMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  const seconds = ms / 1000
  // 一律用秒：表格里的「1.6 分」会被读成"1.6 分钟/1.6 分"，不如 96.5 s 直观
  return seconds >= 100 ? `${Math.round(seconds)} s` : `${seconds.toFixed(1)} s`
}

function fmtInt(n: number | null): string {
  return n === null ? '—' : Math.round(n).toLocaleString('zh-CN')
}

function fmtCny(n: number | null, digits = 2): string {
  if (n === null) return '—'
  return `¥${n.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`
}

function fmtPct(ratio: number | null): string {
  if (ratio === null) return '—'
  // 契约是 0–1；万一上游给了 0–100 也不会显示成 9700%
  const pct = ratio > 1.0001 ? ratio : ratio * 100
  return `${pct.toFixed(1)}%`
}

/** 「已持续 3 小时」：只给相对时长，不替运营解释为什么发生 */
/** 待办类别 key → 人看得懂的名字。
 *
 * 后端按**类别**忽略（见 admin_dashboard.py 里 `"key": ...` 那几处），
 * 而被忽略的条目在下一次 /summary 里就不再返回，所以拿不到它的 title。
 * 这里按类别兜底，避免面板里出现 `low_balance` 这种原始 key。
 */
const TODO_KIND_LABELS: Record<string, string> = {
  low_balance: '用户付费余额不足',
  disabled_provider: '供应商被停用',
  disabled_model: '模型被停用',
  pending_recharge: '充值工单待核对',
  provider_errors: '供应商报错增多',
  stuck_tasks: '任务卡在运行态',
}

/** 距离"重新提醒"还有几天；until 为空（脏数据）返回 null 表示不显示天数 */
function daysLeft(until: string | null): number | null {
  if (!until) return null
  const ts = Date.parse(until)
  if (Number.isNaN(ts)) return null
  return Math.ceil((ts - Date.now()) / 86_400_000)
}

function formatSince(iso: string | null): string | null {
  const d = toDate(iso)
  if (!d) return null
  const minutes = Math.floor((Date.now() - d.getTime()) / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时`
  return `${Math.floor(hours / 24)} 天`
}

function bucketLabel(ts: string, granularity: 'hour' | 'day'): string {
  const d = toDate(ts)
  if (!d) return ''
  if (granularity === 'hour') return `${String(d.getHours()).padStart(2, '0')}:00`
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// ---------- 视图模型 ----------

interface Decision {
  key: string
  label: string
  /** 主数值（28px）。含单位会让数值变形，所以单位单独放 unit */
  value: string
  /** 单位（16px 跟在数值后面）：次 / % / 积分；没有就 null */
  unit: string | null
  /** 环比前缀：「对比昨日」「比昨日」 */
  deltaPrefix: string
  /** 环比数值：「-12.3%」「+2 次」「—」 */
  deltaValue: string
  deltaTone: 'up' | 'down' | 'flat'
  meta: string
  /** meta 被省略号截断时用 title 给出完整解释 */
  metaTitle: string
  spark: (number | null)[]
  target: string
  accent: boolean
  aria: string
}

interface TodoRow {
  key: string
  severity: 'high' | 'medium' | 'low'
  title: string
  impact: string | null
  since: string | null
  href: string
  actionLabel: string
  /** 旧接口造出来的待办没有稳定 key，不能忽略（忽略是类别级、7 天生效） */
  dismissible: boolean
}

const SEVERITY_RANK: Record<TodoRow['severity'], number> = { high: 0, medium: 1, low: 2 }

function toneOf(deltaPct: number | null, judge: boolean): 'up' | 'down' | 'flat' {
  if (deltaPct === null || deltaPct === 0 || !judge) return 'flat'
  return deltaPct > 0 ? 'up' : 'down'
}

function decisionsFromSummary(s: DashboardSummary, eff: EffectiveWindow): Decision[] {
  const tasks = s.kpis?.tasks
  const rate = s.kpis?.success_rate
  const spend = s.kpis?.spend
  const recharge = s.kpis?.recharge
  const p = eff.deltaPrefix

  const tasksValue = num(tasks?.value)
  const rateValue = num(rate?.value)
  const credits = num(spend?.value_credits)
  const spendCny = num(spend?.value_cny)
  const costCny = num(spend?.cost_cny)
  const costConfigured = spend?.cost_configured === true
  const rechargeCny = num(recharge?.value_cny)
  const p50 = num(rate?.p50_ms)
  const p95 = num(rate?.p95_ms)

  // 退款大于消耗时 value_credits 是负的净额：当"消耗"展示会误导 → 标成净消耗并说清原因
  const netNegative = credits !== null && credits < 0
  const spendMeta = netNegative
    ? `净额 ≈${fmtCny(spendCny)}（退回>消耗）`
    : `${spendCny === null ? '¥—' : `≈${fmtCny(spendCny)}`} · ${
        costConfigured
          ? costCny === null
            ? '成本已配置'
            : `成本 ${fmtCny(costCny)}`
          : '毛利无法计算'
      }`
  const spendMetaTitle = netNegative
    ? `退回大于消耗，窗口内是负的净消耗（净额 ≈${fmtCny(spendCny)}）；没有每任务成本，毛利无法计算`
    : `折算 ≈${fmtCny(spendCny)}；${
        costConfigured ? '成本已配置' : '库里没有每任务成本，毛利无法计算'
      }`

  const tasksLine = deltaLine({
    deltaPct: num(tasks?.delta_pct),
    prev: num(tasks?.prev),
    cur: tasksValue,
    prefix: p,
    abs: (d) => `${fmtInt(d)} 次`,
  })
  // 成功率是比率：绝对值变化用百分点（pp），这里的百分比变化本身没有意义
  const rateLine = rateLineOf(num(rate?.prev), rateValue, p)
  const spendLine = deltaLine({
    deltaPct: num(spend?.delta_pct),
    prev: num(spend?.prev),
    cur: credits,
    prefix: p,
    abs: (d) => `${fmtInt(d)} 积分`,
  })
  const rechargeLine = deltaLine({
    deltaPct: num(recharge?.delta_pct),
    prev: num(recharge?.prev),
    cur: rechargeCny,
    prefix: p,
    abs: (d) => fmtCny(d, 2),
  })
  const rateP = pctParts(rateValue)

  return [
    {
      key: 'tasks',
      label: `${eff.kpiPrefix}任务数`,
      value: tasksValue === null ? '—' : fmtInt(tasksValue),
      unit: tasksValue === null ? null : '次',
      deltaPrefix: tasksLine.prefix,
      deltaValue: tasksLine.value,
      deltaTone: toneOf(num(tasks?.delta_pct), true),
      meta: '点击看任务明细',
      metaTitle: `窗口内新建任务 ${fmtInt(tasksValue)} 次，点击查看任务明细`,
      spark: numSeries(tasks?.series),
      target: 'tasks',
      accent: true,
      aria: `${eff.kpiPrefix}任务数 ${fmtInt(tasksValue)}，${tasksLine.prefix} ${tasksLine.value}，点击查看任务明细`,
    },
    {
      key: 'success_rate',
      label: '成功率',
      value: rateP.text,
      unit: rateP.unit,
      deltaPrefix: rateLine.prefix,
      deltaValue: rateLine.value,
      deltaTone: toneOf(num(rate?.delta_pct), true),
      meta: `P50 ${fmtMs(p50)} · P95 ${fmtMs(p95)}`,
      metaTitle: `P50 ${fmtMs(p50)}，P95 ${fmtMs(p95)}（成功任务耗时分布）`,
      spark: numSeries(rate?.series),
      target: 'tasks?only_problem=1',
      accent: false,
      aria: `成功率 ${fmtPct(rateValue)}，${rateLine.prefix} ${rateLine.value}，P50 ${fmtMs(p50)}，P95 ${fmtMs(p95)}，点击查看问题任务`,
    },
    {
      key: 'spend',
      label: netNegative ? `${eff.kpiPrefix}净消耗` : `${eff.kpiPrefix}消耗`,
      value: credits === null ? '—' : amount(credits),
      unit: credits === null ? null : '积分',
      deltaPrefix: spendLine.prefix,
      deltaValue: spendLine.value,
      deltaTone: toneOf(num(spend?.delta_pct), false),
      meta: spendMeta,
      metaTitle: spendMetaTitle,
      spark: numSeries(spend?.series),
      target: 'ledger',
      accent: false,
      aria: `${eff.kpiPrefix}${netNegative ? '净消耗（退回大于消耗）' : '消耗'} ${fmtInt(credits)} 积分，折合 ${fmtCny(spendCny)}，${
        costConfigured ? '成本已配置' : '毛利无法计算（未配置每任务成本）'
      }，点击查看账本`,
    },
    {
      key: 'recharge',
      label: `${eff.kpiPrefix}充值`,
      value: rechargeCny === null ? '—' : fmtCny(rechargeCny, 0),
      unit: null,
      deltaPrefix: rechargeLine.prefix,
      deltaValue: rechargeLine.value,
      deltaTone: toneOf(num(recharge?.delta_pct), false),
      meta: rechargeCny !== null && rechargeCny > 0 ? '已确认到账' : '本窗口没有到账充值',
      metaTitle:
        rechargeCny !== null && rechargeCny > 0
          ? '已确认到账的充值金额，未到账的工单在待办里'
          : '窗口内没有已确认到账的充值；待核对的充值工单在待办里',
      spark: numSeries(recharge?.series),
      target: 'recharges',
      accent: false,
      aria: `${eff.kpiPrefix}充值 ${fmtCny(rechargeCny, 0)}，${rechargeLine.prefix} ${rechargeLine.value}，点击查看充值工单`,
    },
  ]
}

/**
 * 降级视图：只有滚动 24 小时的 overview。成功率的 P50/P95、今日充值都没有数据源，
 * 就显示「—」并把原因写在 meta 里，不拿 7 天充值冒充今日。
 */
function decisionsFromOverview(o: OverviewData, eff: EffectiveWindow): Decision[] {
  const failRate = num(o.health?.fail_rate) ?? 0
  const successRatio = Math.max(0, Math.min(1, 1 - failRate))
  const tasksDelta = num(o.health?.tasks_delta)
  const creditsDelta = num(o.money?.credits_delta)
  const tasks = num(o.health?.today_tasks)
  const credits = num(o.money?.today_credits)
  const cny = num(o.money?.today_cny)
  // overview 只给变化率，反推出上一期基数，才能判断"小样本别给百分比"
  const prevOf = (cur: number | null, delta: number | null) =>
    cur === null || delta === null || delta <= -1 ? null : cur / (1 + delta)
  const netNegative = credits !== null && credits < 0
  const rateP = pctParts(successRatio)

  const tasksLine = deltaLine({
    deltaPct: tasksDelta === null ? null : tasksDelta * 100,
    prev: prevOf(tasks, tasksDelta),
    cur: tasks,
    prefix: '对比昨日',
    abs: (d) => `${fmtInt(d)} 次`,
  })
  const spendLine = deltaLine({
    deltaPct: creditsDelta === null ? null : creditsDelta * 100,
    prev: prevOf(credits, creditsDelta),
    cur: credits,
    prefix: '对比昨日',
    abs: (d) => `${fmtInt(d)} 积分`,
  })

  return [
    {
      key: 'tasks',
      label: `${eff.kpiPrefix}任务数`,
      value: tasks === null ? '—' : fmtInt(tasks),
      unit: tasks === null ? null : '次',
      deltaPrefix: tasksLine.prefix,
      deltaValue: tasksLine.value,
      deltaTone: toneOf(tasksDelta, true),
      meta: `失败 ${fmtInt(num(o.health?.today_failed))} 次 · 滚动 24 小时`,
      metaTitle: `失败 ${fmtInt(num(o.health?.today_failed))} 次，统计口径是滚动 24 小时（不是自然日）`,
      spark: [],
      target: 'tasks',
      accent: true,
      aria: `${eff.kpiPrefix}任务数 ${fmtInt(tasks)}（基础数据，滚动 24 小时），点击查看任务明细`,
    },
    {
      key: 'success_rate',
      label: '成功率',
      value: rateP.text,
      unit: rateP.unit,
      deltaPrefix: eff.deltaPrefix,
      deltaValue: '—',
      deltaTone: 'flat',
      meta: 'P50 — · P95 —（汇总接口未提供）',
      metaTitle: '耗时分布来自汇总接口，当前接口不可用，不编造分位值',
      spark: [],
      target: 'tasks?only_problem=1',
      accent: false,
      aria: `成功率 ${fmtPct(successRatio)}，耗时分布需汇总接口，点击查看问题任务`,
    },
    {
      key: 'spend',
      label: netNegative ? `${eff.kpiPrefix}净消耗` : `${eff.kpiPrefix}消耗`,
      value: credits === null ? '—' : amount(credits),
      unit: credits === null ? null : '积分',
      deltaPrefix: spendLine.prefix,
      deltaValue: spendLine.value,
      deltaTone: 'flat',
      meta: netNegative ? `净额 ${fmtCny(cny)}（退回>消耗）` : `${cny === null ? '¥—' : `≈${fmtCny(cny)}`} · 毛利无法计算`,
      metaTitle: netNegative
        ? '退回大于消耗，滚动 24 小时内是负的净消耗；没有每任务成本，毛利无法计算'
        : '滚动 24 小时的付费净消耗折算；库里没有每任务成本，毛利无法计算',
      spark: [],
      target: 'ledger',
      accent: false,
      aria: `${eff.kpiPrefix}${netNegative ? '净消耗（退回大于消耗）' : '消耗'} ${fmtInt(credits)} 积分，毛利无法计算，点击查看账本`,
    },
    {
      key: 'recharge',
      label: `${eff.kpiPrefix}充值`,
      value: '—',
      unit: null,
      deltaPrefix: eff.deltaPrefix,
      deltaValue: '—',
      deltaTone: 'flat',
      meta: `近 7 天 ${fmtCny(num(o.money?.week_recharged_cny), 0)}（今日需汇总接口）`,
      metaTitle: '基础接口只给近 7 天充值总额，今日值需要汇总接口，不用 7 天数据冒充今日',
      spark: [],
      target: 'recharges',
      accent: false,
      aria: `${eff.kpiPrefix}充值需汇总接口，近 7 天充值 ${fmtCny(num(o.money?.week_recharged_cny), 0)}，点击查看充值工单`,
    },
  ]
}

function toTodoRows(list: DashboardTodo[] | null | undefined): TodoRow[] {
  return (list ?? [])
    .filter((t): t is DashboardTodo => Boolean(t) && typeof t.key === 'string')
    .map((t) => ({
      key: t.key,
      severity: t.severity === 'high' || t.severity === 'low' ? t.severity : 'medium',
      title: t.title || t.key,
      impact: t.impact ?? null,
      since: t.since ?? null,
      href: t.action?.href ?? '',
      actionLabel: t.action?.label ?? '去处理',
      dismissible: true,
    }))
}

/** 旧接口的待办：没有稳定 key、没有 href/severity，按"能不能挡住生意"人工分级 */
function todosFromOverview(o: OverviewData): TodoRow[] {
  const rows: TodoRow[] = []
  const todo = o.todo ?? ({} as OverviewData['todo'])
  const issues = o.issues ?? ({} as OverviewData['issues'])

  if (todo.pending_recharges > 0) {
    rows.push({
      key: 'legacy:pending_recharge',
      severity: 'high',
      title: `${todo.pending_recharges} 笔充值工单待核对`,
      impact: `${todo.pending_recharges} 位用户等待到账`,
      since: null,
      href: '#/recharges',
      actionLabel: '去处理',
      dismissible: false,
    })
  }
  if (todo.disabled_providers > 0) {
    rows.push({
      key: 'legacy:disabled_provider',
      severity: 'high',
      title: `${todo.disabled_providers} 个供应商被停用`,
      impact: '停用中的通道不能生成，客户端会少模型',
      since: null,
      href: '#/providers',
      actionLabel: '去检查',
      dismissible: false,
    })
  }
  for (const i of issues.keys_all_cooling ?? []) {
    rows.push({
      key: `legacy:cooling:${i.provider_id}`,
      severity: 'high',
      title: `${i.provider_name} 的所有 Key 都在冷却`,
      impact: '额度可能耗尽，生成会连续失败',
      since: null,
      href: '#/providers',
      actionLabel: '去检查',
      dismissible: false,
    })
  }
  for (const i of issues.providers_without_keys ?? []) {
    rows.push({
      key: `legacy:nokey:${i.provider_id}`,
      severity: 'high',
      title: `${i.provider_name} 没有可用 Key`,
      impact: '这个通道当前完全不可用',
      since: null,
      href: '#/providers',
      actionLabel: '去配置',
      dismissible: false,
    })
  }
  for (const i of issues.stale_recharges ?? []) {
    rows.push({
      key: `legacy:stale:${i.id}`,
      severity: 'high',
      title: `有笔 ${fmtCny(num(i.amount_cny))} 充值已等待 ${i.hours_waiting} 小时`,
      impact: '用户已在等，超时容易转成投诉',
      since: i.created_at,
      href: '#/recharges',
      actionLabel: '去处理',
      dismissible: false,
    })
  }
  if (todo.disabled_models > 0) {
    rows.push({
      key: 'legacy:disabled_model',
      severity: 'medium',
      title: `${todo.disabled_models} 个模型被停用`,
      impact: '对应节点在客户端不显示',
      since: null,
      href: '#/models',
      actionLabel: '去模型页',
      dismissible: false,
    })
  }
  for (const i of issues.providers_without_models ?? []) {
    rows.push({
      key: `legacy:nomodel:${i.provider_id}`,
      severity: 'medium',
      title: `${i.provider_name} 还没上架任何模型`,
      impact: '配了通道但没模型可选',
      since: null,
      href: '#/models',
      actionLabel: '去上架',
      dismissible: false,
    })
  }
  if (todo.low_balance_users > 0) {
    rows.push({
      key: 'legacy:low_balance',
      severity: 'low',
      title: `${todo.low_balance_users} 位用户付费余额不足 50`,
      impact: '付费通道即将用完，可能转去免费额度',
      since: null,
      href: '#/users',
      actionLabel: '查看用户',
      dismissible: false,
    })
  }
  return rows
}

function sortTodos(rows: TodoRow[]): TodoRow[] {
  // Array.prototype.sort 自 ES2019 起稳定：同等级内保持后端给的顺序
  return [...rows].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
}

interface TrendView {
  points: DashboardSeriesPoint[]
  previous: DashboardSeriesPoint[]
  granularity: 'hour' | 'day'
}

function trendFromSummary(s: DashboardSummary): TrendView | null {
  const series = s.series
  if (!series) return null
  const granularity: 'hour' | 'day' = series.granularity === 'day' ? 'day' : 'hour'
  const points = Array.isArray(series.points) && series.points.length > 0
    ? series.points
    : (series.hourly ?? series.daily ?? [])
  const previous = Array.isArray(series.previous) && series.previous.length > 0
    ? series.previous
    : (series.yesterday_hourly ?? series.previous_daily ?? [])
  if (!Array.isArray(points) || points.length === 0) return null
  return { points, previous: Array.isArray(previous) ? previous : [], granularity }
}

/** 旧趋势只有总数与失败数：取消数拿不到就是 0（并注明），昨日序列没有就不画虚线 */
function trendFromLegacy(t: TrendsData | null): TrendView | null {
  if (!t || !Array.isArray(t.points) || t.points.length === 0) return null
  return {
    granularity: 'hour',
    previous: [],
    points: t.points.map((p) => ({
      ts: p.ts,
      success: Math.max(0, (num(p.tasks) ?? 0) - (num(p.failed) ?? 0)),
      failed: num(p.failed) ?? 0,
      cancelled: 0,
    })),
  }
}

export default function Workspace({ onNavigate }: { onNavigate: (page: string) => void }) {
  const [win, setWin] = useState<DashboardWindow>(() => {
    const fromUrl = readWindowFromHash()
    if (fromUrl) return fromUrl
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY)
      return isWindowKey(saved) ? saved : '1d'
    } catch {
      return '1d'
    }
  })

  const [summary, setSummary] = useState<DashboardSummary | null>(null)
  const [overview, setOverview] = useState<OverviewData | null>(null)
  const [legacyTrend, setLegacyTrend] = useState<TrendsData | null>(null)
  const [degraded, setDegraded] = useState(false)
  const [error, setError] = useState('')
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null)
  const [dismissedKeys, setDismissedKeys] = useState<string[]>([])
  // 已忽略清单：后端按类别 key 存 7 天，这里只是把"被我忽略掉的"重新摆出来，
  // 否则用户点了忽略就再也找不回来了（审计 1-1 / 1-2）。
  const [dismissed, setDismissed] = useState<DismissedTodo[]>([])
  const [showDismissed, setShowDismissed] = useState(false)

  const requested = windowMeta(win)
  // 卡片标题、图表横轴、回落提示一律按**生效**窗口写：后端回落时 window.kind 不会变
  const eff = effectiveWindowOf(summary, requested)

  const load = useCallback(async () => {
    try {
      const data = await getDashboardSummary(win)
      // 空对象/只有 window 没有 kpis 也算不可用：宁可降级也不摆一排空数字
      const usable = Boolean(data) && Boolean((data as DashboardSummary).kpis) &&
        Boolean((data as DashboardSummary).kpis?.tasks || (data as DashboardSummary).kpis?.spend)
      if (!usable) throw new Error('汇总接口返回空数据')
      setSummary(data)
      setOverview(null)
      setLegacyTrend(null)
      setDegraded(false)
      setError('')
    } catch {
      try {
        const [ov, tr] = await Promise.all([
          getOverviewData(),
          getTrends(requested.hours).catch(() => null),
        ])
        setOverview(ov)
        setLegacyTrend(tr)
        setSummary(null)
        setDegraded(true)
        setError('')
      } catch (e2) {
        setSummary(null)
        setOverview(null)
        setLegacyTrend(null)
        setDegraded(false)
        setError((e2 as Error).message)
      }
    }
    try {
      const data = await fetchDismissedTodos()
      setDismissed(data?.dismissed ?? [])
      setDismissedKeys((data?.dismissed ?? []).map((row) => row.key))
    } catch {
      /* 已忽略清单是次要信息：拿不到就不显示，绝不影响主数据 */
    }
    setUpdatedAt(new Date())
  }, [win, requested.hours])

  useEffect(() => {
    void load()
    const t = window.setInterval(() => void load(), POLL_MS)
    return () => window.clearInterval(t)
  }, [load])

  function pickWindow(next: DashboardWindow) {
    setWin(next)
    try {
      window.localStorage.setItem(STORAGE_KEY, next)
    } catch {
      /* 隐私模式/禁用存储：只在本次会话生效 */
    }
    writeWindowToHash(next)
  }

  async function dismiss(row: TodoRow) {
    try {
      const res = await dismissDashboardTodo(row.key)
      setDismissedKeys((keys) => (keys.includes(row.key) ? keys : [...keys, row.key]))
      setDismissed((rows) =>
        rows.some((item) => item.key === row.key)
          ? rows
          : [{ key: row.key, until: res?.until ?? null, by: null, expired: false }, ...rows],
      )
      message.success('已忽略，这条待办 7 天内不再提醒')
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  async function restore(row: DismissedTodo) {
    try {
      await restoreDashboardTodo(row.key)
      setDismissed((rows) => rows.filter((item) => item.key !== row.key))
      setDismissedKeys((keys) => keys.filter((key) => key !== row.key))
      message.success('已恢复，这条待办重新出现在队列里')
      await load()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  async function disableModel(uid: string, label: string) {
    try {
      await setModelEnabled(uid, false)
      message.success(`已停用 ${label}`)
      await load()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  const head = (
    <>
      <PageHeader
        title="工作台"
        hint="四张卡都能点：任务看明细、成功率看问题单、消耗看账本、充值看工单。每 30 秒自动刷新。"
      />
      <div className="dash-head">
        <div className="dash-windows" role="group" aria-label="时间窗">
          {WINDOWS.map((w) => (
            <button
              key={w.key}
              type="button"
              className="dash-window-btn"
              aria-pressed={w.key === win}
              onClick={() => pickWindow(w.key)}
            >
              {w.label}
            </button>
          ))}
        </div>
        <span className="dash-updated">
          数据更新于 {updatedAt ? updatedAt.toLocaleTimeString('zh-CN', { hour12: false }) : '—'}
        </span>
        <Button size="small" onClick={() => void load()}>
          刷新
        </Button>
      </div>
    </>
  )

  if (error && !summary && !overview) {
    return (
      <div className="dash-page">
        {head}
        <ErrorState error={error} onRetry={() => void load()} />
      </div>
    )
  }

  // 首屏还没数据：骨架屏占位，并明确说在读取，不先摆一排「—」装作一切正常
  if (!summary && !overview) {
    return (
      <div className="dash-page">
        {head}
        <div className="dash-loading" role="status">
          正在读取运营数据…
        </div>
        <div className="dash-kpis" aria-hidden="true">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="dash-card dash-card--kpi dash-card--static">
              <Skeleton active title={false} paragraph={{ rows: 2, width: ['60%', '80%'] }} />
            </div>
          ))}
        </div>
        <div className="dash-charts" aria-hidden="true">
          <div className="dash-card dash-chart dash-chart--wide">
            <Skeleton active paragraph={{ rows: 4 }} />
          </div>
          <div className="dash-card dash-chart">
            <Skeleton active paragraph={{ rows: 4 }} />
          </div>
        </div>
      </div>
    )
  }

  const decisions = summary
    ? decisionsFromSummary(summary, eff)
    : decisionsFromOverview(overview as OverviewData, eff)
  const trend = summary ? trendFromSummary(summary) : trendFromLegacy(legacyTrend)
  const rawTodos = summary ? toTodoRows(summary.todo) : todosFromOverview(overview as OverviewData)
  const todos = sortTodos(rawTodos.filter((row) => !dismissedKeys.includes(row.key)))
  const funnel = summary?.funnel ?? null
  const topModels = summary?.top_models ?? null
  const topProviders = summary?.top_providers ?? null
  const fallbackFrom = summary?.window?.fallback_from ?? null
  const failingModels = overview?.issues?.failing_models ?? []
  const trendGranularity = trend?.granularity ?? eff.granularity

  return (
    <div className="dash-page">
      {head}

      {degraded && (
        <Alert
          className="dash-alert"
          type="warning"
          showIcon
          message="汇总接口暂不可用，显示基础数据"
          description="下面只有滚动 24 小时的基础指标（来自 /api/admin/overview）。成功率耗时分位、今日充值、漏斗、排行需要汇总接口，暂显示「—」。"
        />
      )}

      {fallbackFrom && (
        <Alert
          className="dash-alert"
          type="info"
          showIcon
          message={`${windowMeta(fallbackFrom).short}无数据，已显示${eff.short}`}
          description="窗口内 0 条生成任务时自动回落到更宽的时间窗，所以图表不会是空白；下面所有数字都按已显示的窗口统计。"
        />
      )}

      {error && (
        <div className="dash-strip" role="status">
          <span className="dash-strip__label">刷新失败</span>
          <span className="dash-strip__text">{error}</span>
          <Button size="small" type="link" className="dash-strip__retry" onClick={() => void load()}>
            重试
          </Button>
        </div>
      )}

      {/* L1 决策条 */}
      <div className="dash-kpis">
        {decisions.map((d) => (
          <button
            key={d.key}
            type="button"
            className="dash-card dash-card--kpi"
            data-testid={`kpi-${d.key}`}
            data-accent={d.accent ? 'brand' : undefined}
            aria-label={d.aria}
            onClick={() => onNavigate(d.target)}
          >
            <span className="dash-card__label">{d.label}</span>
            <span className="dash-card__value" title={`${d.value}${d.unit ? ` ${d.unit}` : ''}`}>
              {d.value}
              {d.unit ? <span className="dash-card__unit">{d.unit}</span> : null}
            </span>
            <span
              className={`dash-card__delta${d.deltaTone === 'up' ? ' is-up' : d.deltaTone === 'down' ? ' is-down' : ''}`}
            >
              <span className="dash-card__delta-prefix">{d.deltaPrefix}</span>{' '}
              <span className="dash-card__delta-value">{d.deltaValue}</span>
            </span>
            <span className="dash-card__meta" title={d.metaTitle}>
              {d.meta}
            </span>
            {d.spark.length > 1 && <Sparkline values={d.spark} />}
          </button>
        ))}
      </div>

      {/* L2 待办队列 */}
      <section className="dash-card dash-todo" aria-label="待办队列">
        <div className="dash-chart-head">
          <span className="dash-chart-title">待办队列</span>
          <span className="dash-chart-unit">需要你处理</span>
          {todos.length > 0 ? (
            <Tag color={todos[0].severity === 'high' ? 'red' : todos[0].severity === 'medium' ? 'orange' : 'default'}>
              {todos.length} 条
            </Tag>
          ) : null}
          <span className="dash-chart-unit">按严重度排序：高 → 中 → 低</span>
        </div>
        {todos.length === 0 ? (
          <div>
            <div className="dash-empty">当前没有需要处理的事项</div>
            <div className="dash-notice">刚刚检查过：余额、供应商、模型、工单、任务健康</div>
          </div>
        ) : (
          <ul className="dash-todo-list">
            {todos.map((row) => {
              const since = formatSince(row.since)
              return (
                <li
                  key={row.key}
                  className="dash-todo__row"
                  data-severity={row.severity}
                  data-testid="todo-row"
                >
                  <span className="dash-todo__dot" aria-hidden="true" />
                  <div className="dash-todo__body">
                    <div className="dash-todo__title" title={row.title}>
                      {row.title}
                    </div>
                    <div className="dash-todo__meta">
                      {row.impact ? <span>{row.impact}</span> : null}
                      {row.impact && since ? ' · ' : null}
                      {since ? <span>已持续 {since}</span> : null}
                    </div>
                  </div>
                  <div className="dash-todo__actions">
                    {row.href ? (
                      <button
                        type="button"
                        className="dash-todo__action"
                        onClick={() => onNavigate(row.href.replace(/^#/, ''))}
                      >
                        {row.actionLabel}
                      </button>
                    ) : null}
                    {row.dismissible ? (
                      <button
                        type="button"
                        className="dash-todo__action"
                        data-kind="dismiss"
                        aria-label={`忽略：${row.title}`}
                        onClick={() => void dismiss(row)}
                      >
                        忽略
                      </button>
                    ) : null}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
        {dismissed.length > 0 ? (
          <>
            <button
              type="button"
              className="dash-todo__action"
              data-testid="todo-dismissed-toggle"
              aria-expanded={showDismissed}
              onClick={() => setShowDismissed((open) => !open)}
            >
              {showDismissed ? '收起已忽略' : `已忽略 ${dismissed.length} 条`}
            </button>
            {showDismissed ? (
              <ul className="dash-todo-list" data-testid="todo-dismissed-list">
                {dismissed.map((row) => {
                  const title =
                    rawTodos.find((item) => item.key === row.key)?.title ??
                    TODO_KIND_LABELS[row.key] ??
                    row.key
                  const days = daysLeft(row.until)
                  return (
                    <li key={row.key} className="dash-todo__row" data-testid="todo-dismissed-row">
                      <span className="dash-todo__dot" aria-hidden="true" />
                      <div className="dash-todo__body">
                        <div className="dash-todo__title" title={title}>
                          {title}
                        </div>
                        <div className="dash-todo__meta">
                          {days === null ? (
                            <span>已忽略</span>
                          ) : days > 0 ? (
                            <span>{days} 天后重新提醒</span>
                          ) : (
                            <span>已过期，下次刷新会重新出现</span>
                          )}
                        </div>
                      </div>
                      <div className="dash-todo__actions">
                        <button
                          type="button"
                          className="dash-todo__action"
                          data-kind="restore"
                          aria-label={`恢复：${title}`}
                          onClick={() => void restore(row)}
                        >
                          恢复
                        </button>
                      </div>
                    </li>
                  )
                })}
              </ul>
            ) : null}
          </>
        ) : null}
      </section>

      {/* L3 图表区 + L4 漏斗 */}
      <div className="dash-charts">
        <section className="dash-card dash-chart dash-chart--wide" aria-label="任务趋势">
          <div className="dash-chart-head">
            <span className="dash-chart-title">任务趋势</span>
            <span className="dash-chart-unit">
              {eff.short} · 按{trendGranularity === 'day' ? '天' : '小时'} · 单位：任务数
            </span>
          </div>
          {trend ? (
            <TrendChart
              points={trend.points}
              previous={trend.previous}
              granularity={trendGranularity}
              windowLabel={eff.short}
            />
          ) : (
            <div className="dash-empty">{eff.short}没有生成任务</div>
          )}
          {summary?.series?.truncated ? (
            <div className="dash-notice">数据量过大：趋势按前 20 万条任务聚合，绝对值可能偏小。</div>
          ) : null}
        </section>

        <section className="dash-card dash-chart dash-chart--wide" aria-label="消耗与充值">
          <div className="dash-chart-head">
            <span className="dash-chart-title">消耗与充值</span>
            <span className="dash-chart-unit">{eff.short} · 单位：人民币元（消耗按积分汇率折算）</span>
          </div>
          {summary ? (
            <MoneyChart
              spend={numSeries(summary.kpis?.spend?.series)}
              recharge={numSeries(summary.kpis?.recharge?.series)}
              cnyRate={num(summary.kpis?.spend?.cny_rate) ?? undefined}
              ts={(trend?.points ?? []).map((pt) => pt.ts)}
              granularity={trendGranularity}
              windowLabel={eff.short}
            />
          ) : (
            <div className="dash-notice">消耗与充值序列需要汇总接口，当前只显示基础数据。</div>
          )}
          {summary?.kpis?.spend?.truncated || summary?.kpis?.recharge?.truncated ? (
            <div className="dash-notice">数据量过大：金额按前 20 万条流水聚合，绝对值可能偏小。</div>
          ) : null}
        </section>

        <section className="dash-card dash-chart" aria-label="模型排行">
          <div className="dash-chart-head">
            <span className="dash-chart-title">模型 Top 10</span>
            <span className="dash-chart-unit">失败率 &gt; 10% 标红 · 消耗单位：积分</span>
          </div>
          {summary ? (
            <RankTable
              testId="rank-models"
              rows={(topModels ?? []).slice(0, 10).map((m: DashboardRankModel) => ({
                name: m.model_id,
                raw: m.model_id,
                sub: `供应商 ${rankName(m.provider_name, m.provider_id ?? m.provider)}`,
                tasks: m.tasks,
                failRate: m.fail_rate,
                p95: m.p95_ms,
                credits: m.spend_credits,
              }))}
            />
          ) : (
            <div className="dash-notice">排行需要汇总接口。</div>
          )}
        </section>

        <section className="dash-card dash-chart" aria-label="供应商排行">
          <div className="dash-chart-head">
            <span className="dash-chart-title">供应商 Top 5</span>
            <span className="dash-chart-unit">失败率 &gt; 10% 标红 · 消耗单位：积分</span>
          </div>
          {summary ? (
            <RankTable
              testId="rank-providers"
              rows={(topProviders ?? []).slice(0, 5).map((pv: DashboardRankProvider) => ({
                // provider_name 后端保证非空（含「未命名供应商(xxxxxxxx)」「未知供应商」等兜底文案），
                // 只有老后端没这个字段时才回退短 ID
                name: rankName(pv.provider_name, pv.provider),
                raw: pv.provider_id ?? pv.provider,
                adapter: pv.adapter ?? null,
                disabled: pv.enabled === false,
                sub: null,
                tasks: pv.tasks,
                failRate: pv.fail_rate,
                p95: pv.p95_ms,
                credits: pv.spend_credits,
              }))}
            />
          ) : (
            <div className="dash-notice">排行需要汇总接口。</div>
          )}
        </section>

        <section className="dash-card dash-funnel dash-chart--wide" aria-label="任务漏斗">
          <div className="dash-chart-head">
            <span className="dash-chart-title">任务漏斗</span>
            <span className="dash-chart-unit">
              提交 → 排队 → 成功 → 付费 · 流失率相对上一段（基数为 0 时显示「—」）
            </span>
          </div>
          {funnel && funnel.length > 0 ? (
            <FunnelChart stages={funnel} />
          ) : (
            <div className="dash-notice">漏斗需要汇总接口；当前只能看到基础指标。</div>
          )}
        </section>
      </div>

      {/* 降级时保留原有能力：失败集中的模型可以就地停用（按 model_uid，A19） */}
      {degraded && failingModels.length > 0 && (
        <section className="dash-card dash-chart" aria-label="失败集中的模型">
          <div className="dash-chart-head">
            <span className="dash-chart-title">失败集中的模型</span>
            <span className="dash-chart-unit">建议先停用再排查</span>
          </div>
          {failingModels.map((f) => (
            <div key={`${f.model_id}-${f.model_uid ?? ''}`} className="dash-failmodel">
              <span className="dash-failmodel__name" title={f.display_name}>
                {f.display_name}
              </span>
              <span className="dash-failmodel__id" title={f.model_id}>
                {f.model_id}
              </span>
              <span className="dash-failmodel__stat">
                {f.failed}/{f.total} 失败
              </span>
              <Popconfirm
                title={`停用「${f.display_name}」？`}
                description="停用后客户端不再显示这个模型，已生成的作品不受影响。"
                onConfirm={() => {
                  if (!f.model_uid) {
                    message.warning('这条记录没有模型 uid，无法安全停用，请去模型页处理')
                    return
                  }
                  void disableModel(f.model_uid, f.display_name)
                }}
              >
                <Button size="small" type="link" danger className="dash-failmodel__action">
                  停用
                </Button>
              </Popconfirm>
            </div>
          ))}
        </section>
      )}
    </div>
  )
}

// ---------- 图表 ----------

/** 迷你走势：只提示形状，数值已在卡片文字里，读屏跳过（aria-hidden） */
function Sparkline({ values }: { values: (number | null)[] }) {
  const W = 100
  const H = 24
  const known = values.filter((v): v is number => v !== null)
  if (known.length < 1) return null
  const max = Math.max(...known)
  const min = Math.min(...known)
  const span = max - min || 1
  const step = W / Math.max(values.length - 1, 1)
  const y = (v: number) => H - ((v - min) / span) * (H - 4) - 2

  // 空桶要断开：不能把隔了好几天的两个点连成一条假的斜线
  const runs: { i: number; v: number }[][] = []
  let run: { i: number; v: number }[] = []
  values.forEach((v, i) => {
    if (v === null) {
      if (run.length) runs.push(run)
      run = []
      return
    }
    run.push({ i, v })
  })
  if (run.length) runs.push(run)

  return (
    <svg
      className="dash-spark"
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      aria-hidden="true"
      focusable="false"
    >
      {runs.map((r) =>
        r.length >= 2 ? (
          <polyline
            key={`run-${r[0].i}`}
            points={r.map((pt) => `${(pt.i * step).toFixed(1)},${y(pt.v).toFixed(1)}`).join(' ')}
            fill="none"
            stroke="var(--text-tertiary)"
            strokeWidth={1.4}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ) : (
          <circle
            key={`dot-${r[0].i}`}
            cx={(r[0].i * step).toFixed(1)}
            cy={y(r[0].v).toFixed(1)}
            r={1.2}
            fill="var(--text-tertiary)"
          />
        ),
      )}
    </svg>
  )
}

const totalOf = (p: DashboardSeriesPoint): number =>
  (num(p?.success) ?? 0) + (num(p?.failed) ?? 0) + (num(p?.cancelled) ?? 0)

/** 24 小时堆叠柱（成功/失败/取消）+ 昨日同期虚线；按天窗口不画那条虚线 */
function TrendChart({
  points,
  previous,
  granularity,
  windowLabel,
}: {
  points: DashboardSeriesPoint[]
  previous: DashboardSeriesPoint[]
  granularity: 'hour' | 'day'
  windowLabel: string
}) {
  const W = 960
  const H = 220
  const padL = 44
  const padR = 24 // 末位刻度文字居中，右侧留够半格宽，别贴边被裁
  const padT = 12
  const padB = 26
  const n = Math.max(points.length, 1)
  const plotW = W - padL - padR
  const plotH = H - padT - padB
  const slot = plotW / n
  const barW = Math.max(2, Math.min(18, slot * 0.62))
  const totals = points.map(totalOf)
  const prevTotals = previous.map(totalOf)
  // 昨日同期只在小时口径（近 24 小时）成立；按天窗口的上一期序列跟"昨日"不是一回事，
  // 硬画出来就是一条错位的尖峰，所以直接不渲染。
  const hasPrevious =
    granularity === 'hour' && previous.length > 0 && prevTotals.some((v) => v > 0)
  const scale = niceScale(Math.max(1, ...totals, ...(hasPrevious ? prevTotals : [])))
  const maxValue = scale.max
  const zeroY = padT + plotH
  const yOf = (v: number) => zeroY - (v / maxValue) * plotH
  const success = points.reduce((a, p) => a + (num(p.success) ?? 0), 0)
  const failed = points.reduce((a, p) => a + (num(p.failed) ?? 0), 0)
  const cancelled = points.reduce((a, p) => a + (num(p.cancelled) ?? 0), 0)
  const tickEvery = Math.max(1, Math.ceil(n / 6))

  if (totals.reduce((a, b) => a + b, 0) === 0 && !hasPrevious) {
    return <div className="dash-empty">{windowLabel}没有生成任务</div>
  }

  return (
    <div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label={`${windowLabel}任务趋势：成功 ${success}、失败 ${failed}、取消 ${cancelled}${
          hasPrevious ? '，含昨日同期虚线' : ''
        }`}
      >
        <title>{`${windowLabel}任务趋势（堆叠柱：成功 ${success} / 失败 ${failed} / 取消 ${cancelled}）`}</title>
        {scale.ticks.map((value) => {
          const y = yOf(value)
          return (
            <g key={value}>
              <line
                x1={padL}
                x2={W - padR}
                y1={y}
                y2={y}
                stroke="var(--border-l1)"
                strokeWidth={1}
              />
              <text x={padL - 6} y={y + 3} textAnchor="end" fontSize={10} fill="var(--text-tertiary)">
                {value}
              </text>
            </g>
          )
        })}

        {points.map((p, i) => {
          const x = padL + i * slot + (slot - barW) / 2
          const hSuccess = ((num(p.success) ?? 0) / maxValue) * plotH
          const hFailed = ((num(p.failed) ?? 0) / maxValue) * plotH
          const hCancelled = ((num(p.cancelled) ?? 0) / maxValue) * plotH
          let cursor = zeroY
          const seg = (h: number) => {
            const y = cursor - h
            cursor = y
            return y
          }
          const ySuccess = seg(hSuccess)
          const yFailed = seg(hFailed)
          const yCancelled = seg(hCancelled)
          return (
            <g
              key={p.ts ?? i}
              data-testid="trend-bar"
              data-ts={p.ts}
              data-success={num(p.success) ?? 0}
              data-failed={num(p.failed) ?? 0}
              data-cancelled={num(p.cancelled) ?? 0}
            >
              <rect
                data-seg="success"
                x={x}
                y={ySuccess}
                width={barW}
                height={hSuccess}
                fill="var(--success)"
                opacity={0.85}
              />
              <rect
                data-seg="failed"
                x={x}
                y={yFailed}
                width={barW}
                height={hFailed}
                fill="var(--danger)"
                opacity={0.85}
              />
              <rect
                data-seg="cancelled"
                x={x}
                y={yCancelled}
                width={barW}
                height={hCancelled}
                fill="var(--text-tertiary)"
                opacity={0.55}
              />
            </g>
          )
        })}

        {hasPrevious && (
          <polyline
            data-testid="trend-previous"
            points={previous
              .map((p, i) => `${(padL + i * slot + slot / 2).toFixed(1)},${yOf(prevTotals[i]).toFixed(1)}`)
              .join(' ')}
            fill="none"
            stroke="var(--text-tertiary)"
            strokeWidth={1.5}
            strokeDasharray="4 3"
            strokeLinecap="round"
          />
        )}

        {points.map((p, i) =>
          i % tickEvery === 0 ? (
            <text
              key={`x-${p.ts ?? i}`}
              x={padL + i * slot + slot / 2}
              y={H - 8}
              textAnchor="middle"
              fontSize={10}
              fill="var(--text-tertiary)"
            >
              {bucketLabel(p.ts, granularity)}
            </text>
          ) : null,
        )}
      </svg>
      <div className="dash-legend">
        <span className="dash-legend-item">
          <span className="dash-swatch" data-tone="success" />
          成功
        </span>
        <span className="dash-legend-item">
          <span className="dash-swatch" data-tone="danger" />
          失败
        </span>
        <span className="dash-legend-item">
          <span className="dash-swatch" data-tone="muted" />
          取消
        </span>
        {hasPrevious && (
          <span className="dash-legend-item">
            <span className="dash-swatch" data-tone="dashed" />
            昨日同期（虚线）
          </span>
        )}
      </div>
    </div>
  )
}

/** 消耗（积分折 ¥）与充值（¥）双折线 */
function MoneyChart({
  spend,
  recharge,
  cnyRate,
  ts,
  granularity,
  windowLabel,
}: {
  spend: (number | null)[]
  recharge: (number | null)[]
  /** 服务端没给汇率时是 undefined：此时不许拿 0.01 冒充真实汇率画金额 */
  cnyRate?: number
  ts: (string | null)[]
  granularity: 'hour' | 'day'
  windowLabel: string
}) {
  const n = Math.max(spend.length, recharge.length)
  // 没有汇率：消耗这条线整个不画，也不编一个"看起来真实"的金额曲线
  const hasRate = typeof cnyRate === 'number' && Number.isFinite(cnyRate) && cnyRate > 0
  const spendCny = Array.from({ length: n }, (_, i) =>
    hasRate ? (num(spend[i]) ?? 0) * cnyRate : 0,
  )
  const rechargeCny = Array.from({ length: n }, (_, i) => num(recharge[i]) ?? 0)
  const scale = niceScale(Math.max(1, ...spendCny, ...rechargeCny))
  const maxValue = scale.max

  if (n === 0) return <div className="dash-empty">{windowLabel}没有消耗与充值记录</div>
  if (spendCny.every((v) => v === 0) && rechargeCny.every((v) => v === 0)) {
    return <div className="dash-empty">{windowLabel}没有消耗与充值记录</div>
  }

  const W = 960
  const H = 220
  const padL = 48
  const padR = 24 // 同趋势图：末位刻度不贴边
  const padT = 12
  const padB = 26
  const plotW = W - padL - padR
  const plotH = H - padT - padB
  const step = n > 1 ? plotW / (n - 1) : 0
  const yOf = (v: number) => padT + plotH - (v / maxValue) * plotH
  const line = (values: number[]) =>
    values.map((v, i) => `${(padL + i * step).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ')
  const spendTotal = spendCny.reduce((a, b) => a + b, 0)
  const rechargeTotal = rechargeCny.reduce((a, b) => a + b, 0)
  // 真实库往往只有几天有数据（其余是 0），图上就是"一根针 + 长空白"。
  // 不伪造平滑曲线，只在图例后面点明到底几天有数，避免把"没数据"看成"掉到 0"。
  const moneyActiveDays = spendCny.reduce(
    (acc, v, i) => (v !== 0 || (rechargeCny[i] ?? 0) !== 0 ? acc + 1 : acc),
    0,
  )
  const moneySpanNote =
    n > 0 && moneyActiveDays < n
      ? `窗口内只有 ${moneyActiveDays} ${granularity === 'hour' ? '个小时段' : '天'}有数据，其余为 0`
      : null

  return (
    <div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label={`${windowLabel}消耗与充值：消耗 ${spendTotal.toFixed(2)} 元，充值 ${rechargeTotal.toFixed(2)} 元`}
      >
        <title>{`${windowLabel}消耗与充值（单位：人民币元）`}</title>
        {scale.ticks.map((value) => {
          const y = yOf(value)
          return (
            <g key={value}>
              <line
                x1={padL}
                x2={W - padR}
                y1={y}
                y2={y}
                stroke="var(--border-l1)"
                strokeWidth={1}
              />
              <text x={padL - 6} y={y + 3} textAnchor="end" fontSize={10} fill="var(--text-tertiary)">
                {Number.isInteger(value) ? String(value) : value.toFixed(1)}
              </text>
            </g>
          )
        })}
        {/* 品牌青的第二处（也是最后一处）可见强调：消耗曲线本体 */}
        <polyline
          data-testid="money-spend"
          points={line(spendCny)}
          fill="none"
          stroke="var(--brand)"
          strokeWidth={1.8}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        <polyline
          data-testid="money-recharge"
          points={line(rechargeCny)}
          fill="none"
          stroke="var(--success)"
          strokeWidth={1.8}
          strokeDasharray="5 3"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        {spend.map((_, i) =>
          i % Math.max(1, Math.ceil(n / 6)) === 0 ? (
            <text
              key={`mx-${i}`}
              x={padL + i * step}
              y={H - 8}
              textAnchor="middle"
              fontSize={10}
              fill="var(--text-tertiary)"
            >
              {ts[i] ? bucketLabel(ts[i] as string, granularity) : ''}
            </text>
          ) : null,
        )}
      </svg>
      <div className="dash-legend">
        {hasRate ? (
          <span className="dash-legend-item">
            <span className="dash-swatch" data-tone="brand" />
            消耗 ¥{spendTotal.toFixed(2)}
          </span>
        ) : (
          <span className="dash-legend-item" data-testid="money-no-rate">
            消耗：未配置积分汇率，暂不折算成金额
          </span>
        )}
        <span className="dash-legend-item">
          <span className="dash-swatch" data-tone="success" />
          充值 ¥{rechargeTotal.toFixed(2)}
        </span>
        <span className="dash-legend-item">
          {hasRate
            ? `单位：人民币元（消耗按积分汇率 ${((cnyRate as number) * 100).toFixed(2)} 分/积分折算）`
            : '单位：人民币元（消耗待汇率配置后显示）'}
        </span>
        {moneySpanNote ? (
          <span className="dash-legend-item" data-testid="money-span-note">
            {moneySpanNote}
          </span>
        ) : null}
      </div>
    </div>
  )
}

interface RankRow {
  /** 展示名：供应商用后端给的 provider_name，模型用 model_id */
  name: string
  /** 原始标识（供应商是 UUID）：只在 title 里给出，别摊在表里 */
  raw?: string | null
  /** 适配器名：只进 title */
  adapter?: string | null
  /** 真停用（enabled === false）才加「已停用」标；enabled 为 null 表示未知，不加 */
  disabled?: boolean
  sub: string | null
  tasks: number
  failRate: number | null
  p95: number | null
  credits: number | null
}

/** 后端给了 provider_name 就用它，没有才回退 UUID（后面会在表格里截 8 位） */
function rankName(name: string | null | undefined, fallback: string): string {
  const n = typeof name === 'string' ? name.trim() : ''
  return n || fallback
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 供应商列拿到的可能是 UUID：显示前 8 位，完整值留在 title 里，别把整条 UUID 摊在表里 */
function tableName(raw: string): { text: string; full: string } {
  const full = raw && raw.trim() ? raw : '—'
  if (UUID_RE.test(full)) return { text: full.slice(0, 8), full }
  return { text: full, full }
}

/** 排行表：固定 5 列、行高 40，名称超长就省略号（title 给全名），失败率 > 10% 该列标红 */
function RankTable({ rows, testId }: { rows: RankRow[]; testId: string }) {
  if (rows.length === 0) return <div className="dash-empty">本窗口没有任务，暂无排行</div>
  return (
    <table className="dash-rank" data-testid={testId}>
      <colgroup>
        <col />
        <col style={{ width: 56 }} />
        <col style={{ width: 64 }} />
        <col style={{ width: 72 }} />
        <col style={{ width: 72 }} />
      </colgroup>
      <thead>
        <tr>
          <th>名称</th>
          <th>任务</th>
          <th>失败率</th>
          <th>P95</th>
          <th>消耗</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, idx) => {
          const risky = row.failRate !== null && row.failRate > 0.1
          const shown = tableName(row.name)
          const detail = [
            shown.full,
            row.raw && row.raw !== shown.full ? row.raw : null,
            row.adapter ?? null,
            row.disabled ? '已停用' : null,
            row.sub,
          ]
            .filter(Boolean)
            .join(' · ')
          return (
            <tr key={`${row.name}-${idx}`} data-risk={risky ? 'high' : 'ok'}>
              <td>
                <span className="dash-rank__cell" title={detail}>
                  <span className="dash-rank__name">{shown.text}</span>
                  {row.disabled ? <span className="dash-rank__tag">已停用</span> : null}
                </span>
              </td>
              <td>{fmtInt(row.tasks)}</td>
              <td
                data-testid="rank-failrate"
                title={risky ? `失败率 ${fmtPct(row.failRate)}，高于 10% 阈值` : undefined}
              >
                {fmtPct(row.failRate)}
              </td>
              <td>{fmtMs(row.p95)}</td>
              <td>{fmtInt(row.credits)}</td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

/** 漏斗：四段横条 + 每段相对上一段的流失率（基数为 0 或本段为 0 时显示「—」）
 *
 * 用 DOM 行而不是 SVG：SVG 会按卡片宽度等比铺满，宽屏下 12px 的字被放大成标题级的字，
 * 整个漏斗占掉一屏。这里字号、行高都是定尺，只有横条按比例伸缩。
 */
function FunnelChart({ stages }: { stages: DashboardFunnelStage[] }) {
  const max = Math.max(1, ...stages.map((s) => num(s.count) ?? 0))

  return (
    <ol className="dash-funnel-list">
      {stages.map((stage, i) => {
        const count = num(stage.count) ?? 0
        const prevCount = i > 0 ? num(stages[i - 1].count) : null
        // 0 条不是"流失了 100%"：分母为 0 或本段为 0 时这个比率没有决策价值
        const drop =
          prevCount !== null && prevCount > 0 && count > 0
            ? ((prevCount - count) / prevCount) * 100
            : null
        // 计数口径不同（queued 是"领取过"、succeeded 是 status），可能出现本段多于上一段：
        // 那不是"流失 -14.3%"，据实写「较上段 +14.3%」，持平就写「持平」
        const tail =
          i === 0
            ? '基线'
            : drop === null
              ? '—'
              : drop < 0
                ? `较上段 +${Math.abs(drop).toFixed(1)}%`
                : drop === 0
                  ? '持平'
                  : `流失 ${drop.toFixed(1)}%`
        const frac = i === 0 ? null : `${prevCount ?? 0}→${count}`
        const isSuccess = stage.stage === 'succeeded'
        return (
          <li
            key={`${stage.stage}-${i}`}
            className="dash-funnel-row"
            data-testid="funnel-stage"
            data-stage={stage.stage}
            data-count={count}
          >
            <span className="dash-funnel-label">{stage.label}</span>
            <span className="dash-funnel-track" aria-hidden="true">
              <span
                className={isSuccess ? 'dash-funnel-bar is-success' : 'dash-funnel-bar'}
                style={{ width: `${Math.max((count / max) * 100, 0.8)}%` }}
              />
            </span>
            <span className="dash-funnel-count">{count.toLocaleString('zh-CN')}</span>
            <span className="dash-funnel-delta">{frac ? `${tail}（${frac}）` : tail}</span>
          </li>
        )
      })}
    </ol>
  )
}
