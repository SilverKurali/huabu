import {
  Button,
  Input,
  message,
  Modal,
  Pagination,
  Popconfirm,
  Segmented,
  Space,
  Table,
  Tag,
} from 'antd'
import { useCallback, useEffect, useRef, useState } from 'react'

import { approveRecharge, getReceiptBlob, getRecharges, rejectRecharge, type RechargeRow } from '../api'
import { ErrorState, PageHeader } from '../components/ui'
import { fmtTime } from '../format'

import './operations-pages.css'

const STATUS_LABEL: Record<string, string> = {
  pending: '待处理',
  approved: '已通过',
  rejected: '已驳回',
}

const PAGE_SIZE = 20
/** 后端按 status 最多返回 200 条，前端再分页：这里只说明本页，不当全站统计 */
const MAX_ROWS = 200

function releaseUrl(url: string | null) {
  if (!url) return
  if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
}

export default function Recharges() {
  const [status, setStatus] = useState('pending')
  const [rows, setRows] = useState<RechargeRow[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [page, setPage] = useState(1)

  const [rejecting, setRejecting] = useState<RechargeRow | null>(null)
  const [reason, setReason] = useState('')

  const [receipt, setReceipt] = useState<{ key: string; url: string } | null>(null)
  const [receiptPhase, setReceiptPhase] = useState<'idle' | 'loading' | 'error'>('idle')
  const [receiptError, setReceiptError] = useState('')
  const [receiptKey, setReceiptKey] = useState('')

  /** 当前状态：动作/刷新后的重载必须对准它，不能用旧闭包覆盖新标签 */
  const statusRef = useRef(status)
  /** 列表读取序号：旧 status 的返回不许挂到新标签下 */
  const loadSeq = useRef(0)
  /** 每工单一把同步锁：approve / reject 共用同一个 id 锁；不同工单互不影响 */
  const rowLocks = useRef<Set<string>>(new Set())
  const [busyIds, setBusyIds] = useState<string[]>([])
  /** 驳回弹窗会话代号：关闭/换目标后旧完成不许动新弹窗 */
  const rejectGen = useRef(0)
  /** 凭证请求序号 + 当前 blob URL：晚到与替换都要释放 */
  const receiptSeq = useRef(0)
  const receiptUrl = useRef<string | null>(null)

  const load = useCallback(async (s: string) => {
    const seq = ++loadSeq.current
    setLoading(true)
    try {
      const list = await getRecharges(s)
      if (seq !== loadSeq.current) return
      setRows(list)
      setError('')
    } catch (e) {
      if (seq !== loadSeq.current) return
      setError((e as Error).message)
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(status)
  }, [status, load])

  // 卸载：作废在飞请求并释放当前凭证 URL
  useEffect(() => {
    return () => {
      loadSeq.current++
      receiptSeq.current++
      releaseUrl(receiptUrl.current)
      receiptUrl.current = null
    }
  }, [])

  function changeStatus(next: string) {
    statusRef.current = next
    // 立刻作废上一标签的在飞结果；真正的请求交给 [status] 的 effect，只发一次
    loadSeq.current += 1
    setLoading(true)
    setStatus(next)
    setPage(1)
    setRows([])
    setError('')
  }

  async function withRowLock(row: RechargeRow, fn: () => Promise<void>) {
    if (rowLocks.current.has(row.id)) return
    rowLocks.current.add(row.id)
    setBusyIds((prev) => [...prev, row.id])
    try {
      await fn()
    } finally {
      rowLocks.current.delete(row.id)
      setBusyIds((prev) => prev.filter((id) => id !== row.id))
    }
  }

  async function approve(row: RechargeRow) {
    await withRowLock(row, async () => {
      try {
        const res = await approveRecharge(row.id)
        message.success(`已为 ${row.account} 发放 ${res.credits_added} 积分`)
        await load(statusRef.current)
      } catch (e) {
        message.error((e as Error).message)
      }
    })
  }

  function openReject(row: RechargeRow) {
    rejectGen.current += 1
    setRejecting(row)
    // 每次打开都初始化原因，避免上一张工单的残留
    setReason('')
  }

  function closeReject() {
    rejectGen.current += 1
    setRejecting(null)
    setReason('')
  }

  async function doReject() {
    const row = rejecting
    if (!row) return
    const gen = rejectGen.current
    await withRowLock(row, async () => {
      try {
        await rejectRecharge(row.id, reason)
        if (gen === rejectGen.current) {
          setRejecting(null)
          setReason('')
        }
        message.success('已驳回')
        await load(statusRef.current)
      } catch (e) {
        if (gen === rejectGen.current) message.error((e as Error).message)
      }
    })
  }

  async function openReceipt(key: string) {
    const seq = ++receiptSeq.current
    // 替换时立刻释放上一张
    releaseUrl(receiptUrl.current)
    receiptUrl.current = null
    setReceipt(null)
    setReceiptKey(key)
    setReceiptPhase('loading')
    setReceiptError('')
    try {
      const url = await getReceiptBlob(key)
      if (seq !== receiptSeq.current) {
        // 晚到的凭证：丢弃并释放，不能挂到当前预览上
        releaseUrl(url)
        return
      }
      receiptUrl.current = url
      setReceipt({ key, url })
      setReceiptPhase('idle')
    } catch (e) {
      if (seq !== receiptSeq.current) return
      setReceiptPhase('error')
      setReceiptError((e as Error).message)
    }
  }

  function closeReceipt() {
    receiptSeq.current += 1
    releaseUrl(receiptUrl.current)
    receiptUrl.current = null
    setReceipt(null)
    setReceiptPhase('idle')
    setReceiptError('')
    setReceiptKey('')
  }

  /** 表格显示的是当前页切片：不能把整批 rows 都铺出来 */
  const pageRows = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
  const pendingOnPage = pageRows.filter((r) => r.status === 'pending').length

  return (
    <div className="ops-page cp-recharges">
      <PageHeader
        title="充值工单"
        hint="用户线下转账后提交工单，核对到账后点「确认到账」自动发放积分；同一工单只能处理一次。"
      />

      <p className="ops-note">
        按状态最多读取最近 {MAX_ROWS} 条，列表每页 {PAGE_SIZE} 条
        {rows.length > 0 ? `；当前已加载 ${rows.length} 条，本页 ${pageRows.length} 条` : ''}
        {pendingOnPage > 0 ? `，本页待处理 ${pendingOnPage} 条` : ''}。
      </p>

      <div className="ops-toolbar">
        <div role="group" aria-label="工单状态">
          <Segmented
            value={status}
            onChange={(v) => changeStatus(String(v))}
            options={[
              { label: '待处理', value: 'pending' },
              { label: '已通过', value: 'approved' },
              { label: '已驳回', value: 'rejected' },
            ]}
          />
        </div>
        <Button
          size="small"
          onClick={() => void load(statusRef.current)}
          disabled={loading}
          style={{ marginLeft: 'auto' }}
        >
          刷新
        </Button>
      </div>

      {error && (
        <div style={{ marginBottom: 12 }}>
          <ErrorState error={error} onRetry={() => void load(statusRef.current)} />
        </div>
      )}

      {!error && loading && rows.length === 0 && (
        <div className="ops-state" role="status">正在读取工单…</div>
      )}

      {!error && !(loading && rows.length === 0) && (
        <div className="ops-table">
          <Table<RechargeRow>
            rowKey="id"
            size="small"
            loading={loading}
            dataSource={pageRows}
            pagination={false}
            scroll={{ x: 1460 }}
            locale={{ emptyText: `暂无${STATUS_LABEL[status] ?? '对应状态的'}工单` }}
            columns={[
              {
                title: '用户',
                dataIndex: 'account',
                width: 160,
                /* 与用户页同理：操作在右端时，身份列留在左侧可见 */
                fixed: 'left',
                ellipsis: { showTitle: false },
                render: (v: string) => (
                  <span className="ops-account" title={v}>{v}</span>
                ),
              },
              {
                title: '金额（元）',
                dataIndex: 'amount_cny',
                width: 110,
                render: (v: number) => <span className="ops-num">¥{v}</span>,
              },
              {
                title: '应发积分',
                dataIndex: 'credits',
                width: 110,
                render: (v: number) => <span className="ops-num">{v}</span>,
              },
              {
                title: '备注',
                dataIndex: 'note',
                width: 200,
                ellipsis: { showTitle: false },
                render: (v: string | null) => (
                  <span title={v ?? undefined}>{v || '—'}</span>
                ),
              },
              {
                title: '转账凭证',
                dataIndex: 'screenshot_key',
                width: 130,
                render: (k: string | null) =>
                  k ? (
                    <Button size="small" type="link" onClick={() => void openReceipt(k)}>
                      查看凭证
                    </Button>
                  ) : (
                    <span className="ops-sub">未上传</span>
                  ),
              },
              {
                title: '提交时间',
                dataIndex: 'created_at',
                width: 170,
                render: (v: string) => <span className="ops-num" style={{ fontSize: 13 }}>{fmtTime(v)}</span>,
              },
              {
                title: '处理时间',
                dataIndex: 'handled_at',
                width: 170,
                render: (v: string | null) => <span className="ops-num" style={{ fontSize: 13 }}>{fmtTime(v)}</span>,
              },
              {
                title: '状态',
                dataIndex: 'status',
                width: 110,
                render: (s: string) => (
                  <Tag color={s === 'pending' ? 'gold' : s === 'approved' ? 'green' : s === 'rejected' ? 'red' : 'default'}>
                    {STATUS_LABEL[s] ?? s}
                  </Tag>
                ),
              },
              {
                title: '操作',
                width: 220,
                fixed: 'right',
                render: (_, row) =>
                  row.status === 'pending' ? (
                    <Space size={4}>
                      <Popconfirm
                        title={`确认收到 ¥${row.amount_cny}？`}
                        description={`将为 ${row.account} 发放 ${row.credits} 积分`}
                        onConfirm={() => void approve(row)}
                      >
                        <Button size="small" disabled={busyIds.includes(row.id)}>
                          确认到账
                        </Button>
                      </Popconfirm>
                      <Button
                        size="small"
                        danger
                        disabled={busyIds.includes(row.id)}
                        onClick={() => openReject(row)}
                      >
                        驳回
                      </Button>
                      {busyIds.includes(row.id) && <span className="ops-sub">处理中</span>}
                    </Space>
                  ) : (
                    <span className="ops-sub" title={row.reject_reason ?? undefined}>
                      {row.reject_reason || '已处理'}
                    </span>
                  ),
              },
            ]}
          />

          {rows.length > PAGE_SIZE && (
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
              <Pagination
                size="small"
                current={page}
                total={rows.length}
                pageSize={PAGE_SIZE}
                showSizeChanger={false}
                onChange={(p) => setPage(p)}
              />
            </div>
          )}
        </div>
      )}

      <Modal
        open={Boolean(rejecting)}
        destroyOnClose
        rootClassName="ops-portal"
        title={`驳回工单 · ${rejecting?.account ?? ''}`}
        onCancel={closeReject}
        onOk={() => void doReject()}
        okText="确认驳回"
        okButtonProps={{ danger: true, loading: rejecting ? busyIds.includes(rejecting.id) : false }}
        cancelText="取消"
        width="min(520px, 94vw)"
      >
        {rejecting && (
          <div className="ops-page">
            <div className="ops-section">
              <h4 className="ops-section-title">这张工单</h4>
              <div className="ops-field-row">
                <span className="ops-field-label">用户</span>
                <span className="ops-field-value">{rejecting.account}</span>
              </div>
              <div className="ops-field-row">
                <span className="ops-field-label">金额</span>
                <span className="ops-field-value ops-num">¥{rejecting.amount_cny} / {rejecting.credits} 积分</span>
              </div>
              <div className="ops-field-row">
                <span className="ops-field-label">提交</span>
                <span className="ops-field-value ops-num">{fmtTime(rejecting.created_at)}</span>
              </div>
            </div>
            <p className="ops-note">驳回不会发放积分。原因会记录在工单上，方便之后查账。</p>
            <label className="ops-field" style={{ width: '100%' }}>
              <span className="ops-label">驳回原因</span>
              <Input.TextArea
                aria-label="驳回原因"
                rows={3}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={200}
                showCount
                placeholder="例如：未收到转账 / 金额不符"
              />
            </label>
          </div>
        )}
      </Modal>

      <Modal
        open={Boolean(receipt) || receiptPhase === 'loading' || receiptPhase === 'error'}
        destroyOnClose
        rootClassName="ops-portal"
        title="转账凭证"
        onCancel={closeReceipt}
        footer={<Button onClick={closeReceipt}>关闭</Button>}
        width="min(640px, 94vw)"
      >
        <div className="ops-page">
          {receiptPhase === 'loading' && <div className="ops-state" role="status">正在读取凭证…</div>}
          {receiptPhase === 'error' && (
            <div className="ops-state ops-state--error" role="alert">
              <div>{receiptError}</div>
              <Button size="small" onClick={() => void openReceipt(receiptKey)}>
                重试
              </Button>
            </div>
          )}
          {receipt && (
            <div className="ops-receipt">
              <img src={receipt.url} alt="转账凭证" />
            </div>
          )}
        </div>
      </Modal>
    </div>
  )
}
