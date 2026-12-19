import { Button, DatePicker, Space, Table, Tag, Tooltip, Typography, message } from 'antd'
import dayjs from 'dayjs'
import { useCallback, useEffect, useState } from 'react'

import {
  adminLedgerHealth,
  adminLedgerHealthDetail,
  type ConsoleLedgerRow,
  type LedgerHealthDetail,
  type LedgerHealthRuleResult,
  type LedgerHealthReport,
  type LedgerHealthSeverity,
  type LedgerWindowKey,
  type WindowEchoQuery,
} from '../api'
import { FilterSelect } from '../components/FilterSelect'
import { CodeText, EmptyState, ErrorState, PageHeader } from '../components/ui'
import { fmtTime, signedAmount, walletClass } from '../format'

import './console-pages.css'

const KIND_LABEL: Record<string, string> = {
  consume: '消费',
  refund: '退款',
  recharge: '充值',
  adjust: '积分调整',
  free_grant: '免费发放',
  free_consume: '免费消耗',
  free_refund: '免费退回',
  free_income: '免费入账',
  free_adjust: '免费调整',
}

const WINDOW_OPTIONS: { label: string; value: LedgerWindowKey }[] = [
  { label: '今天', value: 'today' },
  { label: '近 7 天（默认）', value: '7d' },
  { label: '近 30 天', value: '30d' },
  { label: '自定义', value: 'custom' },
  { label: '全部时间', value: 'all' },
]

const SEVERITY_META: Record<LedgerHealthSeverity, { label: string; color: string }> = {
  high: { label: '高', color: 'var(--danger)' },
  medium: { label: '中', color: 'var(--warning)' },
  low: { label: '低', color: 'var(--text-tertiary)' },
}

const DETAIL_PAGE_SIZE = 50

/** 时间窗选择（一个对象，理由同 Ledger.tsx） */
type WindowState = { key: LedgerWindowKey; from: string; to: string }

const EMPTY_WINDOW: WindowState = { key: '7d', from: '', to: '' }

/** state → 请求参数；自定义窗口用日期，预设窗口只传关键字 */
export function windowQuery(state: WindowState): WindowEchoQuery {
  if (state.key !== 'custom') return { window: state.key }
  const params: WindowEchoQuery = {}
  if (state.from) params.date_from = state.from
  if (state.to) params.date_to = state.to
  return params
}

/** 命中数渲染：上限估算时显示 ≥N（与账本列表同一口径） */
function CountText({ count, capped }: { count: number; capped: boolean }) {
  return <>{capped ? `≥${count.toLocaleString()}` : count.toLocaleString()}</>
}

/**
 * 账本体检：把「账本和余额对不上」这种只能靠人肉翻流水发现的问题，做成 8 条可点开的规则。
 *
 * 页面只做两件事：先给一张"哪条规则命中多少条"的体检单，点某一格再进该规则的明细。
 * 每条规则的口径写在卡片副标题里（鼠标悬停也能看），不做"看起来在检查但查不出东西"的占位。
 */
export default function LedgerHealth() {
  // 时间窗放一个对象里：下拉 onChange 是"先 set 再扫"，拆成两个 state 时
  // scan() 会读到上一帧的值（选 30 天却按 7 天扫），这是真踩过的坑。
  const [win, setWin] = useState<WindowState>(EMPTY_WINDOW)
  const [report, setReport] = useState<LedgerHealthReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<LedgerHealthRuleResult | null>(null)
  /** 上一次扫描完成的时间与耗时：后端不返回扫描时间，这里记的是本页真实收到响应的时刻 */
  const [lastScan, setLastScan] = useState<{ at: Date; ms: number } | null>(null)

  const scan = useCallback(async (state: WindowState) => {
    if (state.key === 'custom' && !state.from && !state.to) {
      message.warning('自定义时间窗至少要选一个日期（开始或结束）')
      return
    }
    setLoading(true)
    const startedAt = Date.now()
    try {
      const res = await adminLedgerHealth(windowQuery(state))
      setReport(res)
      setError('')
      setLastScan({ at: new Date(), ms: Date.now() - startedAt })
    } catch (e) {
      setError((e as Error).message)
      setReport(null)
    } finally {
      setLoading(false)
    }
  }, [])

  /** 改时间窗就"立刻按最新值扫"，并同步回 state */
  const changeWin = useCallback(
    (patch: Partial<WindowState>) => {
      setWin((prev) => {
        const next = { ...prev, ...patch }
        void scan(next)
        return next
      })
    },
    [scan],
  )

  useEffect(() => {
    void scan(EMPTY_WINDOW)
    // 首屏只扫一次：默认近 7 天
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const windowLabel = report
    ? report.window === 'all'
      ? '全部时间'
      : `${report.date_from ?? '…'} ~ ${report.date_to ?? '…'}`
    : '—'

  return (
    <div className="console-page cp-ledger-health">
      <PageHeader
        title="账本体检"
        hint="扫一遍当前时间窗内的账本流水，用 8 条规则找出「余额链断裂 / 用户积分与最后一行对不上 / 免费额度跨日桶错位 / 异常金额 / 人工调整缺操作人 / 预扣没有收口 / 同一天重复发放」这类只能靠人肉翻流水才能发现的问题。点任意一格看命中明细。"
        extra={
          <Space>
            <Button size="small" onClick={() => void scan(win)} loading={loading}>
              重新扫描
            </Button>
          </Space>
        }
      />

      <div className="cp-filters" role="group" aria-label="体检时间窗">
        <div className="cp-field">
          <label className="cp-label" htmlFor="health-window">时间范围</label>
          <FilterSelect<LedgerWindowKey>
            id="health-window"
            aria-label="时间范围"
            value={win.key}
            onChange={(v) => {
              const key = v ?? '7d'
              setSelected(null)
              // 预设窗口是即选即扫；离开自定义时清掉残留日期
              changeWin(key === 'custom' ? { key } : { key, from: '', to: '' })
            }}
            options={WINDOW_OPTIONS}
            placeholder="近 7 天（默认）"
            allowClear={false}
            searchable={false}
            width={168}
          />
        </div>

        {win.key === 'custom' && (
          <>
            <div className="cp-field">
              <label className="cp-label" htmlFor="health-from">开始日期</label>
              <DatePicker
                id="health-from"
                aria-label="开始日期"
                value={win.from ? dayjs(win.from) : null}
                format="YYYY-MM-DD"
                placeholder="不限"
                onChange={(value) => changeWin({ from: value ? value.format('YYYY-MM-DD') : '' })}
                style={{ width: 150 }}
              />
            </div>
            <div className="cp-field">
              <label className="cp-label" htmlFor="health-to">结束日期</label>
              <DatePicker
                id="health-to"
                aria-label="结束日期"
                value={win.to ? dayjs(win.to) : null}
                format="YYYY-MM-DD"
                placeholder="不限"
                onChange={(value) => changeWin({ to: value ? value.format('YYYY-MM-DD') : '' })}
                style={{ width: 150 }}
              />
            </div>
            <div className="cp-actions">
              <Button size="small" type="primary" onClick={() => void scan(win)}>
                扫描
              </Button>
            </div>
          </>
        )}

        <div style={{ fontSize: 12, color: 'var(--text-secondary)', alignSelf: 'center' }}>
          扫描窗口：<strong>{windowLabel}</strong>
          {report ? `（${report.timezone ?? 'Asia/Shanghai'}）` : ''}
        </div>
      </div>

      {error ? (
        <ErrorState error={error} onRetry={() => void scan(win)} />
      ) : selected ? (
        <RuleDetail
          rule={selected}
          windowParams={windowQuery(win)}
          onBack={() => {
            setSelected(null)
            void scan(win)
          }}
        />
      ) : (
        <RuleGrid report={report} loading={loading} lastScan={lastScan} onPick={setSelected} />
      )}
    </div>
  )
}

/** 命中数徽标：全 0 时给"正常"，命中时给"命中 N 条" */
function StatusTag({ count, capped }: { count: number; capped: boolean }) {
  if (count === 0) {
    return (
      <Tag bordered={false} style={{ marginInlineEnd: 0, color: 'var(--text-secondary)' }}>
        正常
      </Tag>
    )
  }
  return (
    <Tag
      bordered={false}
      color={count > 0 ? 'red' : undefined}
      style={{ marginInlineEnd: 0 }}
    >
      命中 <CountText count={count} capped={capped} /> 条
    </Tag>
  )
}

function RuleGrid({
  report,
  loading,
  lastScan,
  onPick,
}: {
  report: LedgerHealthReport | null
  loading: boolean
  /** 上一次扫描的完成时刻与耗时：后端不返回扫描时间，用本页收到响应的时刻 */
  lastScan: { at: Date; ms: number } | null
  onPick: (rule: LedgerHealthRuleResult) => void
}) {
  if (!report) {
    return <EmptyState text={loading ? '正在扫描当前时间窗…' : '还没有扫描结果'} />
  }
  const clean = report.rules.every((rule) => rule.count === 0)
  const windowText =
    report.window === 'all'
      ? '全部时间'
      : `${report.date_from ?? '…'} ~ ${report.date_to ?? '…'}`

  return (
    <>
      {/*
        汇总行：一次扫描的范围与结论放一行里说完（窗口 / 扫了多少行 / 几条规则 / 几处异常），
        免得用户看着 8 个"0 条"还要自己算"到底扫了什么"。
      */}
      <div
        aria-live="polite"
        className="cp-scan-summary"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 6,
          fontSize: 12,
          color: 'var(--text-secondary)',
          margin: '4px 0 12px',
        }}
      >
        <span>本次扫描：</span>
        <span>
          窗口 <strong style={{ color: 'var(--text-primary)' }}>{windowText}</strong>
        </span>
        <span>·</span>
        <span>
          流水{' '}
          <strong style={{ color: 'var(--text-primary)' }}>
            {report.window_total == null ? '—' : (
              <CountText count={report.window_total} capped={Boolean(report.window_total_capped)} />
            )}
          </strong>{' '}
          条
        </span>
        <span>·</span>
        <span>{report.rules.length} 条规则</span>
        <span>·</span>
        {clean ? (
          <span>0 异常（本次扫描窗口内无异常）</span>
        ) : (
          <span>
            <strong style={{ color: 'var(--danger)' }}>{report.total_hits}</strong> 条异常
          </span>
        )}
        {lastScan ? (
          <>
            <span>·</span>
            <span title="后端不返回扫描时间，这是本页真实收到响应的时刻">
              完成于 {lastScan.at.toLocaleTimeString('zh-CN', { hour12: false })}（耗时{' '}
              {lastScan.ms < 1000 ? `${lastScan.ms}ms` : `${(lastScan.ms / 1000).toFixed(1)}s`}）
            </span>
          </>
        ) : null}
      </div>

      {clean ? (
        /* 全 0 时不再渲染 8 张"0 条"大卡片：改成每行一条规则，一屏看完 */
        <div className="lh-list">
          {report.rules.map((rule) => {
            const meta = SEVERITY_META[rule.severity] ?? SEVERITY_META.low
            return (
              <button
                key={rule.rule}
                type="button"
                className="lh-row"
                onClick={() => onPick(rule)}
                aria-label={`${rule.title}（无命中）`}
                title={rule.hint}
              >
                <span className="lh-dot" />
                <span className="lh-row-title">{rule.title}</span>
                <span className="lh-severity" style={{ color: meta.color }}>
                  {meta.label}
                </span>
                <span className="lh-row-hint">{rule.hint}</span>
                <StatusTag count={rule.count} capped={rule.count_capped} />
                <span className="lh-affordance" aria-hidden="true">
                  查看明细 ›
                </span>
              </button>
            )
          })}
        </div>
      ) : (
        <div className="lh-grid">
          {report.rules.map((rule) => {
            const meta = SEVERITY_META[rule.severity] ?? SEVERITY_META.low
            const empty = rule.count === 0
            return (
              <button
                key={rule.rule}
                type="button"
                className={`lh-card${empty ? ' lh-card--empty' : ''}`}
                onClick={() => onPick(rule)}
                aria-label={`${rule.title}（${empty ? '无命中' : `命中 ${rule.count} 条`}）`}
                title={rule.hint}
              >
                <div className="lh-card-head">
                  <span
                    className="lh-dot"
                    style={{ background: empty ? undefined : meta.color }}
                  />
                  <span className="lh-card-title">{rule.title}</span>
                  <span className="lh-severity" style={{ color: meta.color }}>
                    {meta.label}
                  </span>
                </div>
                <div className="lh-card-count">
                  <CountText count={rule.count} capped={rule.count_capped} />
                  <span className="lh-card-unit"> 条</span>
                </div>
                {/*
                  判据全文都在，不做 line-clamp：卡片按最长的那条描述自适应高度，
                  同一行由 grid 的 stretch 对齐（切字的版本会把"算错或写错"截掉）。
                */}
                <div className="lh-card-hint">{rule.hint}</div>
                <div className="lh-card-foot">
                  <span className="lh-affordance" aria-hidden="true">
                    查看明细 ›
                  </span>
                </div>
              </button>
            )
          })}
        </div>
      )}

      {/* 口径脚注：阈值是拍的（10000 积分 / 15 分钟 / 10 万行），写出来才对得起"体检"这个词 */}
      <div
        style={{
          marginTop: 12,
          fontSize: 12,
          lineHeight: 1.7,
          color: 'var(--text-tertiary)',
          maxWidth: 900,
        }}
      >
        口径：单笔 <code>abs(amount) &gt; 10000</code> 记「异常金额」；任务{' '}
        <code>consume</code> 超过 15 分钟仍无结算/退款/补扣记「预扣没有收口」（宽限期内不算）；
        命中数是上限估算，超过 10 万行显示 <code>≥100000</code>。体检只读账本表，
        任务状态仅用于「预扣没有收口」这一条的判定。
      </div>

      {/* 页面下方留白用一个"什么时候扫过、能不能自动扫"的小卡收住：
          没有接入定时巡检就直说未接入，不做"看起来在自动巡检"的假开关。 */}
      <div className="cp-card" style={{ marginTop: 12, maxWidth: 900 }}>
        <div className="cp-card-head">
          <span className="cp-card-name">扫描记录</span>
          <span className="cp-card-meta">这一页的数据是从哪来的</span>
        </div>
        <div className="cp-field-row">
          <span className="cp-field-label">本次扫描</span>
          <span className="cp-field-value">
            {lastScan
              ? `${lastScan.at.toLocaleString('zh-CN', { hour12: false })} · 耗时 ${
                  lastScan.ms < 1000 ? `${lastScan.ms}ms` : `${(lastScan.ms / 1000).toFixed(1)}s`
                } · 窗口 ${windowText}`
              : '还没有扫描过'}
          </span>
        </div>
        <div className="cp-field-row">
          <span className="cp-field-label">覆盖范围</span>
          <span className="cp-field-value">
            {report
              ? `${report.rules.length} 条规则 · 流水 ${
                  report.window_total == null ? '—' : report.window_total.toLocaleString()
                } 条${report.window_total_capped ? '（已达上限，实际更多）' : ''}`
              : '—'}
          </span>
        </div>
        <div className="cp-field-row">
          <span className="cp-field-label">自动巡检</span>
          <span className="cp-field-value">
            未接入（现在只有打开本页或点「重新扫描」时按选中窗口扫一次；要做定时巡检得先加调度任务）
          </span>
        </div>
      </div>
    </>
  )
}

function RuleDetail({
  rule,
  windowParams,
  onBack,
}: {
  rule: LedgerHealthRuleResult
  windowParams: WindowEchoQuery
  onBack: () => void
}) {
  const [items, setItems] = useState<ConsoleLedgerRow[]>([])
  const [detail, setDetail] = useState<LedgerHealthDetail | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const fetchPage = useCallback(
    async (cursor: string | undefined, append: boolean) => {
      setLoading(true)
      try {
        const res = await adminLedgerHealthDetail(rule.rule, {
          ...windowParams,
          size: DETAIL_PAGE_SIZE,
          ...(cursor ? { cursor } : {}),
        })
        setDetail(res)
        setItems((prev) => (append ? [...prev, ...res.items] : res.items))
        setNextCursor(res.next_cursor ?? null)
        setError('')
      } catch (e) {
        setError((e as Error).message)
        if (!append) setItems([])
      } finally {
        setLoading(false)
      }
    },
    // windowParams 是每次渲染新建的对象，按它的序列化值当依赖，避免无谓重取
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rule.rule, JSON.stringify(windowParams)],
  )

  useEffect(() => {
    void fetchPage(undefined, false)
  }, [fetchPage])

  const meta = SEVERITY_META[rule.severity] ?? SEVERITY_META.low

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 8 }}>
        <Button size="small" onClick={onBack}>
          返回体检单
        </Button>
        <span style={{ fontSize: 'var(--fs-subtitle, 16px)', fontWeight: 600 }}>{rule.title}</span>
        <Tag color={rule.severity === 'high' ? 'red' : rule.severity === 'medium' ? 'orange' : 'default'}>
          {meta.label}
        </Tag>
        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
          命中 <CountText count={detail?.total ?? rule.count} capped={detail?.total_capped ?? rule.count_capped} /> 条
        </span>
      </div>
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '0 0 12px', maxWidth: 860 }}>
        {rule.hint}
      </Typography.Paragraph>

      {error ? (
        <ErrorState error={error} onRetry={() => void fetchPage(undefined, false)} />
      ) : (
        <>
          <div className="cp-table">
            <Table<ConsoleLedgerRow>
              rowKey="id"
              size="small"
              loading={loading && items.length === 0}
              dataSource={items}
              pagination={false}
              scroll={{ x: 1180 }}
              locale={{
                emptyText: (
                  <EmptyState text={`本次扫描窗口内无异常：${rule.title} 没有命中任何流水`} />
                ),
              }}
              columns={[
                {
                  title: '时间',
                  dataIndex: 'created_at',
                  width: 170,
                  render: (v: string) => (
                    <span className="cp-num" style={{ fontSize: 13 }}>{fmtTime(v)}</span>
                  ),
                },
                { title: '用户', dataIndex: 'account', width: 130, ellipsis: true },
                {
                  title: '钱包',
                  dataIndex: 'wallet',
                  width: 180,
                  render: (v: string, row) =>
                    v === 'free' ? `免费额度 · ${row.bucket ?? '未标注'}` : '付费钱包',
                },
                {
                  title: '类型',
                  dataIndex: 'kind',
                  width: 110,
                  render: (v: string) => KIND_LABEL[v] ?? v,
                },
                {
                  title: '金额',
                  dataIndex: 'amount',
                  width: 96,
                  render: (v: number) => (
                    <span className={`${walletClass(v)} cp-num`}>{signedAmount(v)}</span>
                  ),
                },
                {
                  title: '余额后',
                  dataIndex: 'balance_after',
                  width: 100,
                  render: (v: number) => (
                    <span
                      className="cp-num"
                      style={{ color: v < 0 ? 'var(--danger)' : undefined }}
                    >
                      {v}
                    </span>
                  ),
                },
                {
                  title: '引用',
                  width: 250,
                  ellipsis: { showTitle: false },
                  render: (_, row) => (
                    <Tooltip title={`${row.ref_type}/${row.ref_id}`} placement="topLeft">
                      <span>
                        <CodeText>{`${row.ref_type}/${row.ref_id}`}</CodeText>
                      </span>
                    </Tooltip>
                  ),
                },
                {
                  title: '操作人',
                  dataIndex: 'operator_id',
                  width: 120,
                  render: (v: string | null) => (v ? <CodeText>{v.slice(0, 8)}</CodeText> : '—'),
                },
              ]}
            />
          </div>

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'flex-start',
              gap: 8,
              marginTop: 12,
            }}
          >
            {nextCursor ? (
              <Button onClick={() => void fetchPage(nextCursor, true)} loading={loading}>
                加载更多
              </Button>
            ) : (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {items.length === 0 ? '没有更多了' : `已加载全部 ${items.length} 条`}
              </Typography.Text>
            )}
            <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{rule.hint}</span>
          </div>
        </>
      )}
    </>
  )
}
