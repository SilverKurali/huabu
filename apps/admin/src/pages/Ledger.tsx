import { Button, DatePicker, Input, message, Space, Table, Tag, Tooltip, Typography } from 'antd'
import dayjs from 'dayjs'
import { useCallback, useEffect, useRef, useState } from 'react'

import {
  consoleLedger,
  downloadServerCsv,
  type ConsoleLedgerQuery,
  type ConsoleLedgerRow,
  type LedgerWindowKey,
  type WindowEcho,
} from '../api'
import { FilterSelect } from '../components/FilterSelect'
import { CodeText, EmptyState, ErrorState, PageHeader } from '../components/ui'
import { downloadCsv, fmtTime, isUuid, signedAmount, walletClass } from '../format'

import './console-pages.css'

const PAGE_SIZE = 50

/** 一屏上的全部筛选项（一个对象，见下面 update() 的注释） */
type LedgerQueryState = {
  windowKey: LedgerWindowKey
  from: string
  to: string
  wallet: string
  kind: string
  userId: string
  q: string
}

const EMPTY_QUERY: LedgerQueryState = {
  windowKey: '7d',
  from: '',
  to: '',
  wallet: '',
  kind: '',
  userId: '',
  q: '',
}

/** state → 请求参数；自定义窗口用日期，预设窗口只传关键字，其余为空就不传 */
export function buildQuery(state: LedgerQueryState, size = PAGE_SIZE): ConsoleLedgerQuery {
  const params: ConsoleLedgerQuery = { size }
  if (state.windowKey !== 'custom') params.window = state.windowKey
  if (state.windowKey === 'custom' || state.from) {
    if (state.from) params.date_from = state.from
    if (state.to) params.date_to = state.to
  }
  if (state.wallet) params.wallet = state.wallet
  if (state.kind) params.kind = state.kind
  if (state.userId.trim()) params.user_id = state.userId.trim()
  if (state.q.trim()) params.q = state.q.trim()
  return params
}

/**
 * 账本类型与服务端真实 kind 对齐（wallet.py:32–34 的 free_grant / free_consume /
 * free_refund，ledger.py 的 consume / refund / adjust，admin.py 的 recharge）。
 * 筛选是按 kind 精确匹配（admin_console.list_ledger: Ledger.kind == kind），
 * 所以选项值必须与写入值一致，`grant` 这种旧值查不到任何免费发放。
 *
 * adjust 既用于自动结算也用于人工调整，标签保持中性「积分调整」。
 */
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

const WALLET_ALL = 'all'
const WALLET_OPTIONS = [
  { label: '全部钱包', value: WALLET_ALL },
  { label: '付费钱包', value: 'paid' },
  { label: '免费额度', value: 'free' },
]
const KIND_OPTIONS = [
  { label: '全部类型', value: WALLET_ALL },
  ...Object.entries(KIND_LABEL).map(([value, label]) => ({
    label,
    value,
  })),
]
const WINDOW_OPTIONS: { label: string; value: LedgerWindowKey }[] = [
  { label: '今天', value: 'today' },
  { label: '近 7 天（默认）', value: '7d' },
  { label: '近 30 天', value: '30d' },
  { label: '自定义', value: 'custom' },
  { label: '全部时间', value: 'all' },
]

/**
 * 积分账本：对账用。
 *
 * 两条"规模"约定（因为账本每天涨 1 万行以上）：
 * 1. **默认只看近 7 天**（服务端同款默认），"全部时间"必须显式选——否则一进页面就是全表扫描；
 * 2. **翻页走游标**（`(created_at, id)` 复合比较），不再用 `OFFSET`：OFFSET 在 10 万行以后
 *    每翻一页都要重走前面的行，游标则稳定走索引。
 *
 * 总数是**有上限的估算**（服务端 `count(*) FROM (... LIMIT 100001)`），超过 10 万就显示
 * `≥100000` 并在下面挂一条脚注说明为什么不是精确值。
 *
 * 免费额度按日期桶记账，所以钱包列必须把 bucket 一起显示，
 * 否则"同一个人今天为什么还有 38 分"无法解释（跨日不累积）。
 */
export default function Ledger() {
  const [rows, setRows] = useState<ConsoleLedgerRow[]>([])
  const [total, setTotal] = useState(0)
  const [totalCapped, setTotalCapped] = useState(false)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  // 所有筛选放一个对象里：下拉的 onChange 是"先 set 再查"，分成多个 state 时
  // apply() 会读到上一帧的值（窗口选 30 天却按 7 天查），这是真踩过的坑。
  const [filters, setFilters] = useState<LedgerQueryState>(EMPTY_QUERY)
  const [echo, setEcho] = useState<WindowEcho | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  // 服务端会把 size 夹到 200 上限，按响应回填，不按我们请求的值猜
  const [pageSize, setPageSize] = useState(PAGE_SIZE)
  // 「加载更多」要带着"上一次真正发出去的参数"再翻一页，不能重新拼（否则窗口/筛选可能漂移）
  const lastParams = useRef<ConsoleLedgerQuery>({})


  const fetchPage = useCallback(async (params: ConsoleLedgerQuery, append: boolean) => {
    if (append) setLoadingMore(true)
    else setLoading(true)
    try {
      const res = await consoleLedger(params)
      const items = res.items ?? []
      setRows((prev) => (append ? [...prev, ...items] : items))
      setTotal(res.total ?? 0)
      setTotalCapped(Boolean(res.total_capped))
      setNextCursor(res.next_cursor ?? null)
      setPageSize(res.size ?? PAGE_SIZE)
      setEcho({
        window: res.window,
        date_from: res.date_from,
        date_to: res.date_to,
        date_from_utc: res.date_from_utc,
        date_to_utc: res.date_to_utc,
        timezone: res.timezone,
      })
      setError('')
    } catch (e) {
      setError((e as Error).message)
      if (!append) {
        setRows([])
        setTotal(0)
        setTotalCapped(false)
        setNextCursor(null)
      }
    } finally {
      setLoading(false)
      setLoadingMore(false)
    }
  }, [])

  /** 当前 state → 请求参数（纯函数，便于测试与"立即查最新选择"） */
  const run = useCallback(
    (state: LedgerQueryState) => {
      if (state.userId.trim() && !isUuid(state.userId)) {
        message.warning('用户 ID 需要是完整 UUID（8-4-4-4-12），否则后端会拒绝这个筛选')
        return
      }
      if (state.windowKey === 'custom' && !state.from && !state.to) {
        message.warning('自定义时间窗至少要选一个日期（开始或结束）')
        return
      }
      if (state.windowKey === 'all' && state.q.trim()) {
        message.warning('「全部时间」下不能用关键词检索：请先选一个时间范围')
        return
      }
      const params = buildQuery(state)
      lastParams.current = params
      void fetchPage(params, false)
    },
    [fetchPage],
  )

  /** 改一项筛选就"立刻按最新值查"，并同步回 state */
  const update = useCallback(
    (patch: Partial<LedgerQueryState>) => {
      setFilters((prev) => {
        const next = { ...prev, ...patch }
        run(next)
        return next
      })
    },
    [run],
  )

  const apply = useCallback(() => run(filters), [filters, run])

  function loadMore() {
    if (!nextCursor) return
    void fetchPage({ ...lastParams.current, cursor: nextCursor }, true)
  }

  useEffect(() => {
    apply()
    // 首屏只跑一次：窗口默认 7 天，筛选默认空
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function exportPage() {
    if (rows.length === 0) {
      message.info('当前没有已加载的数据可导出')
      return
    }
    downloadCsv(`ledger-loaded-${Date.now()}.csv`, [
      ['时间', '用户', '钱包', '日期桶', '类型', '金额', '余额后', '引用', '操作人', '备注'],
      ...rows.map((r) => [
        fmtTime(r.created_at),
        r.account,
        r.wallet === 'free' ? '免费' : '付费',
        r.bucket ?? '',
        KIND_LABEL[r.kind] ?? r.kind,
        r.amount,
        r.balance_after,
        `${r.ref_type}/${r.ref_id}`,
        r.operator_id ?? '',
        r.note ?? '',
      ]),
    ])
    message.success(`已导出已加载的 ${rows.length} 条`)
  }

  async function exportAll() {
    // 导出沿用当前窗口：不传窗口 = 全量（服务端仍按 EXPORT_MAX_ROWS=10000 截断）
    const params = new URLSearchParams()
    const query = buildQuery(filters)
    for (const [key, value] of Object.entries(query)) {
      if (key !== 'size' && value !== undefined && value !== '') params.set(key, String(value))
    }
    try {
      await downloadServerCsv(`/api/admin/console/ledger/export?${params.toString()}`, 'ledger.csv')
      message.success('已导出匹配流水（最多 1 万行）')
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  const hasFilters =
    filters.windowKey !== EMPTY_QUERY.windowKey ||
    Boolean(
      filters.from ||
        filters.to ||
        filters.wallet ||
        filters.kind ||
        filters.userId.trim() ||
        filters.q.trim(),
    )

  const resetFilters = useCallback(() => {
    setFilters(EMPTY_QUERY)
    run(EMPTY_QUERY)
  }, [run])

  const windowLabel = echo
    ? echo.window === 'all'
      ? '全部时间'
      : `${echo.date_from ?? '…'} ~ ${echo.date_to ?? '…'}`
    : '—'

  return (
    <div className="console-page cp-ledger">
      <PageHeader
        title="积分账本"
        hint="每一笔消费/退款/充值/发放的流水。默认只看近 7 天（上海时区）——账本每天涨上万行，全表翻页会很慢；要看更早的流水请显式改时间范围或选「全部时间」。免费额度带日期桶，跨日不累积；欠款会体现为负数余额。"
        extra={
          <Space>
            <Button size="small" onClick={() => void exportAll()}>
              导出全部 CSV
            </Button>
            <Button size="small" onClick={exportPage}>
              导出已加载 CSV
            </Button>
            <Button size="small" onClick={apply}>
              刷新
            </Button>
          </Space>
        }
      />

      <div className="cp-filters" role="group" aria-label="账本筛选">
        <div className="cp-field">
          <label className="cp-label" htmlFor="ledger-window">时间范围</label>
          <FilterSelect<LedgerWindowKey>
            id="ledger-window"
            aria-label="时间范围"
            value={filters.windowKey}
            onChange={(v) => {
              const key = v ?? '7d'
              // 离开自定义窗口时清掉残留日期，避免下次进自定义带着上回的区间
              update(key === 'custom' ? { windowKey: key } : { windowKey: key, from: '', to: '' })
            }}
            options={WINDOW_OPTIONS}
            placeholder="近 7 天（默认）"
            allowClear={false}
            searchable={false}
            width={168}
          />
        </div>

        {filters.windowKey === 'custom' && (
          <>
            <div className="cp-field">
              <label className="cp-label" htmlFor="ledger-from">开始日期</label>
              <DatePicker
                id="ledger-from"
                aria-label="开始日期"
                value={filters.from ? dayjs(filters.from) : null}
                format="YYYY-MM-DD"
                placeholder="不限"
                onChange={(value) =>
                  update({ from: value ? value.format('YYYY-MM-DD') : '' })
                }
                style={{ width: 150 }}
              />
            </div>
            <div className="cp-field">
              <label className="cp-label" htmlFor="ledger-to">结束日期</label>
              <DatePicker
                id="ledger-to"
                aria-label="结束日期"
                value={filters.to ? dayjs(filters.to) : null}
                format="YYYY-MM-DD"
                placeholder="不限"
                onChange={(value) => update({ to: value ? value.format('YYYY-MM-DD') : '' })}
                style={{ width: 150 }}
              />
            </div>
          </>
        )}

        <div className="cp-field">
          <label className="cp-label" htmlFor="ledger-wallet">钱包</label>
          <FilterSelect
            id="ledger-wallet"
            aria-label="钱包"
            value={filters.wallet || WALLET_ALL}
            onChange={(v) => update({ wallet: v === WALLET_ALL || v === undefined ? '' : v })}
            options={WALLET_OPTIONS}
            placeholder="全部钱包"
            allowClear={false}
            searchable={false}
            width={150}
          />
        </div>

        <div className="cp-field">
          <label className="cp-label" htmlFor="ledger-kind">类型</label>
          <FilterSelect
            id="ledger-kind"
            aria-label="类型"
            value={filters.kind || WALLET_ALL}
            onChange={(v) => update({ kind: v === WALLET_ALL || v === undefined ? '' : v })}
            options={KIND_OPTIONS}
            placeholder="全部类型"
            allowClear={false}
            width={180}
          />
        </div>

        <div className="cp-field">
          <label className="cp-label" htmlFor="ledger-user">用户 ID</label>
          <Input
            id="ledger-user"
            aria-label="用户 ID"
            value={filters.userId}
            onChange={(e) => setFilters((prev) => ({ ...prev, userId: e.target.value }))}
            onPressEnter={() => apply()}
            placeholder="完整 UUID"
            style={{ width: 260 }}
          />
        </div>

        <div className="cp-field">
          <label className="cp-label" htmlFor="ledger-q">关键词</label>
          <Input
            id="ledger-q"
            aria-label="搜索账本"
            allowClear
            value={filters.q}
            onChange={(e) => setFilters((prev) => ({ ...prev, q: e.target.value }))}
            onPressEnter={() => apply()}
            placeholder="账号 / 备注 / 引用号"
            style={{ width: 220 }}
          />
        </div>

        {/* 两个文本输入都不是即输即查：按钮与 Enter 都走同一个 apply（含 UUID 校验） */}
        <div className="cp-actions">
          {hasFilters && (
            <Button size="small" onClick={resetFilters}>
              重置筛选
            </Button>
          )}
          <Button size="small" type="primary" onClick={apply}>
            查询
          </Button>
        </div>
      </div>

      <div
        aria-live="polite"
        style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '4px 0 10px' }}
      >
        实际生效窗口：<strong>{windowLabel}</strong>
        {echo?.timezone ? `（${echo.timezone}）` : ''}
        <span style={{ marginLeft: 12, opacity: 0.75 }}>
          共{' '}
          {totalCapped ? (
            <Tooltip title="超过 10 万行时不再做精确计数（那本身就要扫全表），这里只给出下界">
              <strong>≥{total.toLocaleString()}</strong>
            </Tooltip>
          ) : (
            <strong>{total.toLocaleString()}</strong>
          )}{' '}
          条{rows.length !== total && !totalCapped ? `，已加载 ${rows.length}` : ''}
        </span>
      </div>

      {error ? (
        <ErrorState error={error} onRetry={apply} />
      ) : (
        <>
          <div className="cp-table">
            <Table<ConsoleLedgerRow>
              rowKey="id"
              size="small"
              loading={loading}
              dataSource={rows}
              pagination={false}
              scroll={{ x: 1240 }}
              locale={{ emptyText: <EmptyState text="这个时间范围内没有符合条件的流水" /> }}
              columns={[
                {
                  title: '时间',
                  dataIndex: 'created_at',
                  width: 170,
                  render: (v: string) => <span className="cp-num" style={{ fontSize: 13 }}>{fmtTime(v)}</span>,
                },
                { title: '用户', dataIndex: 'account', width: 120, ellipsis: true },
                {
                  title: '钱包',
                  dataIndex: 'wallet',
                  width: 200,
                  render: (v: string, row) =>
                    v === 'free' ? (
                      <span style={{ fontSize: 13 }} title={`免费额度按日期桶记账：${row.bucket ?? '未标注'}`}>
                        免费额度 · {row.bucket ?? '—'}
                      </span>
                    ) : (
                      <Tag>付费钱包</Tag>
                    ),
                },
                {
                  title: '类型',
                  dataIndex: 'kind',
                  width: 110,
                  render: (v: string) => <span style={{ fontSize: 13 }}>{KIND_LABEL[v] ?? v}</span>,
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
                      title={v < 0 ? '负数余额表示欠款，充值后恢复' : undefined}
                    >
                      {v}
                    </span>
                  ),
                },
                {
                  title: '引用',
                  width: 230,
                  ellipsis: { showTitle: false },
                  render: (_, row) => {
                    const text = `${row.ref_type}/${row.ref_id}`
                    return (
                      <Tooltip title={text} placement="topLeft">
                        <span>
                          <CodeText>{text}</CodeText>
                        </span>
                      </Tooltip>
                    )
                  },
                },
                {
                  title: '操作人',
                  dataIndex: 'operator_id',
                  width: 110,
                  render: (v: string | null) => (v ? <CodeText>{v.slice(0, 8)}</CodeText> : '—'),
                },
                {
                  title: '备注',
                  dataIndex: 'note',
                  width: 220,
                  ellipsis: { showTitle: false },
                  render: (v: string | null) =>
                    v ? (
                      <Tooltip title={v} placement="topLeft">
                        <span style={{ fontSize: 13 }}>{v}</span>
                      </Tooltip>
                    ) : (
                      '—'
                    ),
                },
              ]}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 8, marginTop: 12 }}>
            {nextCursor ? (
              <Button onClick={loadMore} loading={loadingMore}>
                加载更多
              </Button>
            ) : (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {rows.length === 0 ? '没有更多了' : `已加载全部 ${rows.length} 条`}
              </Typography.Text>
            )}
            {totalCapped && (
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '8px 0 0' }}>
                总数显示为「≥{total.toLocaleString()}」：账本行数超过 10 万时，精确计数本身就要扫全表，
                所以服务端只统计到 10 万行为止（多捞一行判断是否超限），要做精确对账请按时间范围分批看或走导出。
              </Typography.Paragraph>
            )}
          </div>
        </>
      )}
    </div>
  )
}
