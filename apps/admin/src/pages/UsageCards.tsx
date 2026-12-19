import type { ReactNode } from 'react'

import type { UsageByModel } from '../api'

/**
 * 用量页的展示原子 + 卡片视图。
 *
 * 这些格式化函数和图表原子放在这里，是为了让 Usage.tsx（页面编排）保持短：
 * 用量页只允许改 Usage.tsx / UsageCards.tsx / api.ts / console-pages.css 四处，
 * 所以共享工具函数只能落在两者之一，这里当"展示层"用。
 */

export const KIND_LABEL: Record<string, string> = {
  text: '文本',
  image: '图片',
  edit: '编辑',
  video: '视频',
  audio: '音频',
  transcribe: '识别'
}

/** 整数千分位；null/undefined 显示 — */
export const n = (v: number | null | undefined) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.round(v).toLocaleString('zh-CN') : '—'

/** 大数字缩写：1.2K / 3.4M，用于 KPI 与坐标轴 */
export const shortNum = (v: number | null | undefined) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—'
  if (Math.abs(v) >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1)}M`
  if (Math.abs(v) >= 1_000) return `${(v / 1_000).toFixed(v >= 10_000 ? 0 : 1)}K`
  return String(Math.round(v))
}

/** 耗时：>=1000ms 折成秒；0 视为没有样本 */
export const shortMs = (v: number | null | undefined) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return '—'
  if (v >= 1000) return `${(v / 1000).toFixed(v >= 10_000 ? 0 : 1)}s`
  return `${Math.round(v)}ms`
}

/** 0~1 的比例 → 百分数文本；null（0 次调用）显示 — 而不是 100% */
export const rateText = (v: number | null | undefined, digits = 1) =>
  typeof v === 'number' && Number.isFinite(v) ? `${(v * 100).toFixed(digits)}%` : '—'

/** 模型类型；上游登记成 unknown 的显示「未分类」，别把英文原样丢给运营看 */
export const kindLabel = (v: string | null | undefined) => {
  const key = (v ?? '').trim()
  return KIND_LABEL[key] ?? (key && key !== 'unknown' ? key : '未分类')
}

/** 供应商可能为空（早期任务没记 provider），显示占位而不是一个孤零零的破折号 */
export const providerLabel = (v: string | null | undefined) => {
  const text = (v ?? '').trim()
  return text && text !== '—' ? text : '未标注供应商'
}

export const moneyText = (v: number | null | undefined) =>
  typeof v === 'number' && Number.isFinite(v) ? `¥${v.toFixed(2)}` : '—'

export const pctText = (v: number | null | undefined) =>
  typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(v >= 10 ? 1 : 2)}%` : '—'

/** 去掉 UUID 里干扰阅读的连字符，仅用于 React key */
const keyOf = (uid: string | null | undefined, fallback: string) =>
  `${fallback}::${(uid ?? '').replace(/-/g, '')}`

/**
 * 环比增量。
 *
 * - 上期为 0（没有基期）→ base=false，页面显示「—」，不编造 +100%。
 * - 调用/token/花费用相对变化（%）。
 * - 成功率用百分点（pt）：比例做相对变化会得出"成功率涨了 40%"这种误导数字。
 */
export function deltaOf(current: number | null | undefined, prev: number | null | undefined) {
  if (typeof prev !== 'number' || !Number.isFinite(prev) || prev === 0) return { base: false, value: 0 }
  if (typeof current !== 'number' || !Number.isFinite(current)) return { base: false, value: 0 }
  return { base: true, value: ((current - prev) / Math.abs(prev)) * 100 }
}

/** 占比条：pct 是 0~100 的百分数，颜色走中性令牌（品牌青留给主图与预算条） */
export function ShareBar({ pct, label }: { pct: number | null | undefined; label?: string }) {
  const value = typeof pct === 'number' && Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0
  return (
    <div
      className="usage-share"
      role="img"
      aria-label={label ? `${label} 占比 ${value.toFixed(1)}%` : `占比 ${value.toFixed(1)}%`}
      title={label ? `${label} 占比 ${value.toFixed(1)}%` : `占比 ${value.toFixed(1)}%`}
    >
      <span className="usage-share-track">
        <span
          className="usage-share-fill"
          style={{ width: `${value}%`, minWidth: value > 0 ? 6 : 0 }}
        />
      </span>
      <span className="usage-share-text cp-num">{pctText(pct)}</span>
    </div>
  )
}

/** 迷你趋势线：viewBox 固定、宽度 100%，不引图表库 */
export function Sparkline({ values, label }: { values: number[]; label: string }) {
  const nums = values.filter((v) => Number.isFinite(v))
  if (nums.length < 2) return <span className="usage-spark usage-spark--empty" aria-hidden="true" />
  const max = Math.max(...nums)
  const min = Math.min(...nums)
  const span = max - min || 1
  const w = 120
  const h = 28
  const step = w / (nums.length - 1)
  const points = nums
    .map((v, i) => `${(i * step).toFixed(1)},${(h - ((v - min) / span) * (h - 4) - 2).toFixed(1)}`)
    .join(' ')
  const lastX = w
  const lastY = h - ((nums[nums.length - 1] - min) / span) * (h - 4) - 2
  return (
    <svg
      className="usage-spark"
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
    >
      <title>{label}</title>
      <polyline className="usage-spark-line" points={points} fill="none" />
      <circle className="usage-spark-dot" cx={lastX} cy={lastY} r="2" />
    </svg>
  )
}

/** KPI 卡片：数值 + 环比 + 迷你趋势 */
export function UsageKpi({
  label,
  value,
  unit,
  sub,
  delta,
  deltaUnit = '%',
  emptyDelta,
  spark,
  sparkLabel
}: {
  label: string
  value: string
  unit?: string
  sub: ReactNode
  delta?: { base: boolean; value: number } | null
  deltaUnit?: string
  /** 没有对比意义时的替代文案（如「本期无付费花费」），比硬算一个 -100% 诚实 */
  emptyDelta?: string
  spark?: number[]
  sparkLabel?: string
}) {
  const dir = delta && delta.base ? (delta.value > 0 ? 'up' : delta.value < 0 ? 'down' : 'flat') : 'none'
  return (
    <div className="cp-stat usage-kpi">
      <div className="cp-stat-label">{label}</div>
      <div className="cp-stat-value usage-kpi-value">
        {value}
        {unit ? <span className="usage-kpi-unit">{unit}</span> : null}
      </div>
      <div className="usage-kpi-foot">
        <span className={`usage-delta usage-delta--${dir}`} title="与上一个等长周期对比（上期为 0 时不给百分比）">
          {dir === 'none'
            ? emptyDelta ?? (delta ? '较上期 —' : '—')
            : `较上期 ${delta!.value > 0 ? '+' : ''}${delta!.value.toFixed(deltaUnit === 'pt' ? 1 : 0)}${deltaUnit}`}
        </span>
        {spark && spark.length > 1 ? <Sparkline values={spark} label={sparkLabel ?? `${label} 趋势`} /> : null}
      </div>
      <div className="cp-stat-sub">{sub}</div>
    </div>
  )
}

/**
 * 「按模型 × 供应商」卡片视图。排序沿用父组件传来的顺序（花费 / token / 请求）。
 */
export function UsageCards({ items }: { items: UsageByModel[] }) {
  if (items.length === 0) {
    return <div className="usage-empty-inline">这段时间没有调用</div>
  }
  return (
    <div className="cp-cards usage-cards">
      {items.map((m) => (
        <article className="cp-card usage-card" key={keyOf(m.model_uid, `${m.provider}/${m.model}`)}>
          <div className="cp-card-head">
            <span className="cp-card-name" title={m.model}>
              {m.display_name || m.model}
            </span>
            <span className="usage-kind">{kindLabel(m.kind)}</span>
          </div>
          <div className="cp-card-meta">{providerLabel(m.provider)}</div>
          <ShareBar pct={m.share_pct} label={m.display_name || m.model} />
          <div className="usage-card-metrics">
            <div className="cp-metric-row">
              <span className="cp-metric-label">调用</span>
              <span className="cp-metric-value cp-num">
                {n(m.tasks)}
                {m.failed > 0 ? <span className="usage-fail"> · 失败 {n(m.failed)}</span> : null}
              </span>
            </div>
            <div className="cp-metric-row">
              <span className="cp-metric-label">失败率</span>
              <span className="cp-metric-value cp-num">{rateText(m.fail_rate)}</span>
            </div>
            <div className="cp-metric-row">
              <span className="cp-metric-label">P95 耗时</span>
              <span className="cp-metric-value cp-num">{shortMs(m.p95_ms)}</span>
            </div>
            <div className="cp-metric-row">
              <span className="cp-metric-label">花费</span>
              <span className="cp-metric-value cp-num">
                {moneyText(m.cny)}
                <span className="usage-sub-inline"> · {n(m.credits)} 积分</span>
              </span>
            </div>
            <div className="cp-metric-row">
              <span className="cp-metric-label">Token</span>
              <span className="cp-metric-value cp-num">{n(m.tokens)}</span>
            </div>
          </div>
        </article>
      ))}
    </div>
  )
}
