import {
  Button,
  Drawer,
  Input,
  InputNumber,
  message,
  Modal,
  Popconfirm,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

import {
  consoleLedger,
  consoleTasks,
  createUser,
  getUsers,
  grantCredits,
  patchUser,
  type ConsoleLedgerRow,
  type ConsoleTaskRow,
  type UserRow,
} from '../api'
import { CodeText, EmptyState, ErrorState, PageHeader } from '../components/ui'
import { fmtTime, fmtWallet, signedAmount } from '../format'

import './operations-pages.css'

const CREDIT_PRESETS = [50, 100, 500, -50] as const

const ROLE_LABEL: Record<string, string> = {
  admin: '管理员',
  operator: '运营',
  user: '普通用户',
}

/** 与「任务日志」页一致的状态文案；未知值原样兜底 */
const TASK_STATUS: Record<string, string> = {
  succeeded: '成功',
  failed: '失败',
  running: '运行中',
  pending: '排队中',
}

/** 与「积分账本」页一致的 kind 文案；未知值原样兜底 */
const LEDGER_KIND: Record<string, string> = {
  consume: '消费',
  refund: '退款',
  recharge: '充值',
  adjust: '积分调整',
  free_grant: '免费发放',
  free_consume: '免费消耗',
  free_refund: '免费退回',
  supplement: '补扣',
}

/** 详情字段：标签 13、正文 14（共享 KeyValue 是 12px，本批不改公共组件） */
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="ops-field-row">
      <span className="ops-field-label">{label}</span>
      <span className="ops-field-value">{children}</span>
    </div>
  )
}

/**
 * 用户/钱包。
 *
 * 双钱包是两条独立的钱袋子：`credits` 是付费余额（可为负 = 欠款），
 * `free_credits` 是当日免费额度（不累积、不可兑钱）。
 * 混着显示会让运营把"欠款 120 但今天还能用免费通道"当成 bug，所以两列必须分开。
 */
export default function Users() {
  const [rows, setRows] = useState<UserRow[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [q, setQ] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const [detail, setDetail] = useState<UserRow | null>(null)
  const [detailTasks, setDetailTasks] = useState<ConsoleTaskRow[]>([])
  const [detailLedger, setDetailLedger] = useState<ConsoleLedgerRow[]>([])
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')

  const [createOpen, setCreateOpen] = useState(false)
  const [newAccount, setNewAccount] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [creating, setCreating] = useState(false)

  const [grantTarget, setGrantTarget] = useState<UserRow | null>(null)
  const [grantAmount, setGrantAmount] = useState(100)
  const [grantReason, setGrantReason] = useState('后台发放')
  const [granting, setGranting] = useState(false)

  /** 详情手动重试 */
  const [detailReload, setDetailReload] = useState(0)
  /** 列表请求序号：旧搜索/旧页的返回不能覆盖新结果 */
  const listSeq = useRef(0)
  /** 当前浏览上下文（页码 + 关键词）：完成后的刷新按它走，不用旧闭包 */
  const ctxRef = useRef({ page: 1, q: '' })
  /** 调整/创建的同步锁：连点只提交一次 */
  const grantLock = useRef(false)
  const createLock = useRef(false)
  /** 会话代号：关闭/换目标后，旧完成不许动新表单 */
  const grantGen = useRef(0)
  const createGen = useRef(0)

  const load = useCallback(async (p = 1, query = '') => {
    const seq = ++listSeq.current
    ctxRef.current = { page: p, q: query }
    setLoading(true)
    try {
      const res = await getUsers(query, p)
      if (seq !== listSeq.current) return
      setRows(res.items ?? [])
      setTotal(res.total ?? 0)
      setError('')
    } catch (e) {
      if (seq !== listSeq.current) return
      setError((e as Error).message)
    } finally {
      if (seq === listSeq.current) setLoading(false)
    }
  }, [])

  /** 完成动作后的刷新：按"现在正在看的页码与关键词"重取，不被旧闭包带回旧列表 */
  const refreshCurrent = useCallback(() => load(ctxRef.current.page, ctxRef.current.q), [load])

  useEffect(() => {
    void load(1, '')
  }, [load])

  useEffect(() => {
    if (!detail) return
    let cancelled = false
    setDetailLoading(true)
    setDetailError('')
    setDetailTasks([])
    setDetailLedger([])
    Promise.all([consoleTasks({ user_id: detail.id, size: 10 }), consoleLedger({ user_id: detail.id, size: 10 })])
      .then(([tasks, ledger]) => {
        if (cancelled) return
        setDetailTasks(tasks.items ?? [])
        setDetailLedger(ledger.items ?? [])
      })
      .catch((e) => {
        if (!cancelled) setDetailError((e as Error).message)
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [detail, detailReload])

  /** 统一收尾：换代号、放锁、收 pending、关弹窗。打开/关闭/成功都走它 */
  function resetGrantState() {
    grantGen.current += 1
    grantLock.current = false
    setGranting(false)
    setGrantTarget(null)
  }

  function openGrant(u: UserRow) {
    resetGrantState()
    setGrantTarget(u)
    setGrantAmount(100)
    setGrantReason('后台发放')
  }

  function closeGrant() {
    resetGrantState()
  }

  async function doGrant() {
    const target = grantTarget
    if (!target || grantLock.current) return
    // 后端对 0 抛 ValueError（ledger.py），非整数也不是合法积分：前端先挡，零请求
    if (!Number.isInteger(grantAmount) || grantAmount === 0) {
      message.error('调整数量必须是非零整数（正数发放 / 负数扣减）')
      return
    }
    const gen = grantGen.current
    grantLock.current = true
    setGranting(true)
    try {
      const res = await grantCredits(target.id, grantAmount, grantReason || '后台调整')
      if (gen === grantGen.current) {
        message.success(`已调整 ${target.account} 的付费余额，当前 ${res.credits}`)
        // 成功也走同一个收尾：锁、pending、弹窗一起复位，下一次还能再调
        resetGrantState()
      }
      await refreshCurrent()
    } catch (e) {
      if (gen === grantGen.current) message.error((e as Error).message)
    } finally {
      if (gen === grantGen.current) {
        grantLock.current = false
        setGranting(false)
      }
    }
  }

  function openCreate() {
    createGen.current += 1
    createLock.current = false
    setCreating(false)
    setCreateOpen(true)
  }

  function closeCreate() {
    // 取消要清掉未提交的密码，并作废旧的在飞完成
    createGen.current += 1
    createLock.current = false
    setCreateOpen(false)
    setCreating(false)
    setNewAccount('')
    setNewPassword('')
  }

  async function doCreate() {
    const account = newAccount.trim()
    if (!account) {
      message.error('请填写账号')
      return
    }
    if (newPassword.length < 6) {
      message.error('初始密码至少 6 位')
      return
    }
    if (createLock.current) return
    const gen = createGen.current
    createLock.current = true
    setCreating(true)
    try {
      await createUser({ account, password: newPassword })
      if (gen === createGen.current) {
        message.success(`已创建 ${account}，请把初始密码单独告知用户`)
        setCreateOpen(false)
        setNewAccount('')
        setNewPassword('')
      }
      if (gen === createGen.current) {
        // 只有"当前这次创建"成功才回第 1 页；旧会话迟到不重置用户正在看的页
        setPage(1)
        ctxRef.current = { page: 1, q: ctxRef.current.q }
      }
      await refreshCurrent()
    } catch (e) {
      if (gen === createGen.current) message.error((e as Error).message)
    } finally {
      if (gen === createGen.current) {
        createLock.current = false
        setCreating(false)
      }
    }
  }

  async function toggle(u: UserRow) {
    try {
      await patchUser(u.id, { status: u.status === 'active' ? 'disabled' : 'active' })
      message.success(u.status === 'active' ? `已禁用 ${u.account}` : `已启用 ${u.account}`)
      await refreshCurrent()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  return (
    <div className="ops-page cp-users">
      <PageHeader
        title="用户 / 钱包"
        hint="付费余额与每日免费额度分两列看：付费为负表示欠款，免费额度只当天有效，不能抵欠款。"
        extra={
          <Button size="small" onClick={openCreate}>
            创建用户
          </Button>
        }
      />

      <div className="ops-filters" role="group" aria-label="用户筛选">
        <div className="ops-field">
          <label className="ops-label" htmlFor="user-q">搜索</label>
          <Input
            id="user-q"
            placeholder="搜索账号"
            aria-label="搜索账号"
            allowClear
            value={q}
            onChange={(e) => {
              const next = e.target.value
              setQ(next)
              if (next === '' && ctxRef.current.q !== '') {
                setPage(1)
                void load(1, '')
              }
            }}
            onPressEnter={() => {
              setPage(1)
              void load(1, q)
            }}
            style={{ width: 240 }}
          />
        </div>
        <div className="ops-toolbar" style={{ marginBottom: 0 }}>
          <Button
            size="small"
            type="primary"
            onClick={() => {
              setPage(1)
              void load(1, q)
            }}
          >
            查询
          </Button>
          <Button size="small" onClick={() => void refreshCurrent()}>刷新</Button>
        </div>
      </div>

      {error ? (
        <ErrorState error={error} onRetry={() => void refreshCurrent()} />
      ) : (
        <div className="ops-table">
          <Table<UserRow>
            rowKey="id"
            size="small"
            loading={loading}
            dataSource={rows}
            scroll={{ x: 1280 }}
            locale={{ emptyText: <EmptyState text="没有匹配的用户" /> }}
            pagination={{
              current: page,
              total,
              pageSize: 20,
              size: 'small',
              showSizeChanger: false,
              showTotal: (t) => `共 ${t} 人`,
              onChange: (p) => {
                setPage(p)
                void load(p, q)
              },
            }}
            columns={[
              {
                /* 账号是余额操作的对象：给足宽度，不能被挤成 0 */
                title: '账号',
                dataIndex: 'account',
                width: 170,
                /* 横向滚到右端也要看得见"在给谁操作"：身份列固定在左侧 */
                fixed: 'left',
                ellipsis: { showTitle: false },
                render: (v: string) => (
                  <span className="ops-account" title={v}>{v}</span>
                ),
              },
              {
                title: '角色',
                dataIndex: 'role',
                width: 100,
                render: (r: string) => <Tag>{ROLE_LABEL[r] ?? r}</Tag>,
              },
              {
                title: '付费余额',
                dataIndex: 'credits',
                width: 120,
                sorter: (a, b) => a.credits - b.credits,
                render: (c: number) =>
                  c < 0 ? (
                    <span className="ops-num" style={{ color: 'var(--danger)' }}>欠款 {Math.abs(c)}</span>
                  ) : (
                    <span className={`ops-num${c < 50 ? ' amount--warn' : ''}`}>{c}</span>
                  ),
              },
              {
                title: '今日免费额度',
                dataIndex: 'free_credits',
                width: 160,
                render: (v: number | undefined, row) =>
                  typeof v === 'number' ? (
                    <span className="ops-num">
                      {v}
                      {row.free_wallet && !row.free_wallet.window_open ? (
                        <Tag style={{ marginLeft: 6 }} color="orange">07:00 开放</Tag>
                      ) : null}
                    </span>
                  ) : (
                    <span className="ops-sub">—</span>
                  ),
              },
              {
                title: '累计消耗（积分）',
                dataIndex: 'credits_spent',
                width: 140,
                render: (v: number) => <span className="ops-num">{v}</span>,
              },
              {
                title: '生成次数',
                dataIndex: 'task_count',
                width: 110,
                render: (v: number) => <span className="ops-num">{v}</span>,
              },
              {
                title: '状态',
                dataIndex: 'status',
                width: 100,
                render: (s: string) =>
                  s === 'active' ? <Tag color="green">正常</Tag> : <Tag color="red">已禁用</Tag>,
              },
              {
                title: '注册时间',
                dataIndex: 'created_at',
                width: 170,
                render: (v: string) => <span className="ops-num" style={{ fontSize: 13 }}>{fmtTime(v)}</span>,
              },
              {
                title: '操作',
                width: 230,
                fixed: 'right',
                render: (_, u) => (
                  <Space size={4}>
                    <Button size="small" type="link" onClick={() => setDetail(u)}>
                      详情
                    </Button>
                    <Button size="small" type="link" onClick={() => openGrant(u)}>
                      发积分
                    </Button>
                    <Popconfirm
                      title={u.status === 'active' ? `禁用 ${u.account}？` : `启用 ${u.account}？`}
                      description={u.status === 'active' ? '禁用后该用户无法登录。' : undefined}
                      onConfirm={() => void toggle(u)}
                    >
                      <Button size="small" type="link" danger={u.status === 'active'}>
                        {u.status === 'active' ? '禁用' : '启用'}
                      </Button>
                    </Popconfirm>
                  </Space>
                ),
              },
            ]}
          />
        </div>
      )}

      <Drawer
        open={Boolean(detail)}
        onClose={() => setDetail(null)}
        rootClassName="ops-portal"
        width="min(640px, 94vw)"
        title="用户详情"
        footer={
          <div className="ops-footer">
            <Button onClick={() => setDetail(null)}>关闭</Button>
          </div>
        }
      >
        {detail && (
          <div className="ops-page">
            <section className="ops-section">
              <h4 className="ops-section-title">身份</h4>
              <Field label="账号">{detail.account}</Field>
              <Field label="用户 ID"><CodeText>{detail.id}</CodeText></Field>
              <Field label="角色">{ROLE_LABEL[detail.role] ?? detail.role}</Field>
              <Field label="注册时间">{fmtTime(detail.created_at)}</Field>
            </section>

            <section className="ops-section">
              <h4 className="ops-section-title">双钱包</h4>
              <Field label="付费余额">
                {detail.credits < 0 ? (
                  <span style={{ color: 'var(--danger)' }}>欠款 {Math.abs(detail.credits)}</span>
                ) : (
                  <span className="ops-num">{detail.credits}</span>
                )}
              </Field>
              <Field label="今日免费额度">
                {typeof detail.free_credits === 'number' ? (
                  <span className="ops-num">
                    {detail.free_credits}
                    {detail.free_wallet && (
                      <span className="ops-sub">
                        {' '}（{detail.free_wallet.day}，每日 {detail.free_wallet.daily_grant}，到{' '}
                        {fmtTime(detail.free_wallet.expires_at)}）
                      </span>
                    )}
                  </span>
                ) : (
                  <span className="ops-sub">—</span>
                )}
              </Field>
              <p className="ops-note" style={{ margin: 0 }}>
                付费余额可为负（欠款）；免费额度每天 07:00 发放、00:00 清空，只走免费通道，不能抵欠款。
              </p>
            </section>

            <section className="ops-section">
              <h4 className="ops-section-title">最近 10 条任务</h4>
              {detailLoading && <div className="ops-state" role="status">正在读取最近任务与流水…</div>}
              {detailError && !detailLoading && (
                <div className="ops-state ops-state--error" role="alert">
                  <div>{detailError}</div>
                  <Button size="small" onClick={() => setDetailReload((n) => n + 1)}>重试</Button>
                </div>
              )}
              {!detailLoading && !detailError && (
                <Table<ConsoleTaskRow>
                  rowKey="id"
                  size="small"
                  dataSource={detailTasks}
                  pagination={false}
                  scroll={{ x: 620 }}
                  locale={{ emptyText: <EmptyState text="该用户还没有任务" /> }}
                  columns={[
                    {
                      title: '时间',
                      dataIndex: 'created_at',
                      width: 160,
                      render: (v: string) => <span className="ops-num" style={{ fontSize: 13 }}>{fmtTime(v)}</span>,
                    },
                    {
                      title: '模型',
                      dataIndex: 'model_id',
                      ellipsis: { showTitle: false },
                      render: (v: string) => <CodeText>{v}</CodeText>,
                    },
                    {
                      title: '钱包',
                      dataIndex: 'wallet',
                      width: 110,
                      render: (v: string) => (
                        <Tag color={v === 'free' ? 'green' : 'default'}>{fmtWallet(v)}</Tag>
                      ),
                    },
                    {
                      title: '状态',
                      dataIndex: 'status',
                      width: 100,
                      render: (v: string) => TASK_STATUS[v] ?? v,
                    },
                  ]}
                />
              )}
            </section>

            <section className="ops-section">
              <h4 className="ops-section-title">最近 10 条账本</h4>
              {!detailLoading && !detailError && (
                <Table<ConsoleLedgerRow>
                  rowKey="id"
                  size="small"
                  dataSource={detailLedger}
                  pagination={false}
                  scroll={{ x: 660 }}
                  locale={{ emptyText: <EmptyState text="该用户还没有流水" /> }}
                  columns={[
                    {
                      title: '时间',
                      dataIndex: 'created_at',
                      width: 160,
                      render: (v: string) => <span className="ops-num" style={{ fontSize: 13 }}>{fmtTime(v)}</span>,
                    },
                    {
                      title: '钱包',
                      width: 180,
                      render: (_, r) =>
                        r.wallet === 'free' ? `免费额度 · ${r.bucket ?? '—'}` : '付费钱包',
                    },
                    {
                      title: '类型',
                      dataIndex: 'kind',
                      width: 110,
                      render: (v: string) => LEDGER_KIND[v] ?? v,
                    },
                    {
                      title: '金额',
                      dataIndex: 'amount',
                      width: 100,
                      render: (v: number) => (
                        <span className="ops-num">{signedAmount(v)}</span>
                      ),
                    },
                    {
                      title: '余额后',
                      dataIndex: 'balance_after',
                      width: 100,
                      render: (v: number) => (
                        <span
                          className="ops-num"
                          style={{ color: v < 0 ? 'var(--danger)' : undefined }}
                          title={v < 0 ? '负数余额表示欠款' : undefined}
                        >
                          {v}
                        </span>
                      ),
                    },
                  ]}
                />
              )}
            </section>
          </div>
        )}
      </Drawer>

      <Modal
        open={createOpen}
        destroyOnClose
        rootClassName="ops-portal"
        title="创建用户"
        onCancel={closeCreate}
        onOk={() => void doCreate()}
        okText="创建"
        cancelText="取消"
        okButtonProps={{ loading: creating }}
        width="min(520px, 94vw)"
      >
        <div className="ops-page">
          <p className="ops-note">
            公开注册默认关闭，账号在这里开通。角色固定为普通用户（本页不提供改角色）；初始密码只能人工转告用户。
          </p>
          <div className="ops-form-row">
            <label className="ops-label" htmlFor="new-user-account">账号</label>
            <Input
              id="new-user-account"
              aria-label="新用户账号"
              autoComplete="off"
              value={newAccount}
              onChange={(e) => setNewAccount(e.target.value)}
              placeholder="3-64 个字符，不可与已有账号重复"
            />
          </div>
          <div className="ops-form-row">
            <label className="ops-label" htmlFor="new-user-password">初始密码</label>
            <Input.Password
              id="new-user-password"
              aria-label="新用户初始密码"
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="至少 6 位"
            />
          </div>
          <p className="ops-note" style={{ margin: 0 }}>
            新号付费余额固定为 0：需要积分请创建后用该行的「发积分」发放，那会记一笔「积分调整」流水；
            免费额度不在这里给：「免费额度」页可以人工设置策略、整站发放或单人加减。
          </p>
        </div>
      </Modal>

      <Modal
        open={Boolean(grantTarget)}
        destroyOnClose
        rootClassName="ops-portal"
        title={`调整积分 · ${grantTarget?.account ?? ''}`}
        onCancel={closeGrant}
        onOk={() => void doGrant()}
        okText="确认调整"
        cancelText="取消"
        okButtonProps={{ danger: grantAmount < 0, loading: granting }}
        width="min(520px, 94vw)"
      >
        {grantTarget && (
          <div className="ops-page">
            <section className="ops-section">
              <h4 className="ops-section-title">对象与影响</h4>
              <Field label="账号">{grantTarget.account}</Field>
              <Field label="当前付费余额">
                <span className="ops-num">
                  {grantTarget.credits < 0 ? `欠款 ${Math.abs(grantTarget.credits)}` : grantTarget.credits}
                </span>
              </Field>
            </section>
            <p className="ops-note">
              这里只影响付费钱包（正数发放、负数扣减），会记一笔「积分调整」流水；
              每日免费额度是另一套钱包（按日期桶、次日清零），不在这里调整；
              要动免费额度请去「免费额度」页，本次调整不会抵扣它。
            </p>
            <div className="ops-form-row">
              <label className="ops-label" htmlFor="grant-amount">调整数量（正数增加 / 负数扣减）</label>
              <InputNumber
                id="grant-amount"
                aria-label="调整数量"
                style={{ width: '100%' }}
                value={grantAmount}
                onChange={(v) => setGrantAmount(Number(v ?? 0))}
              />
              <div className="ops-quick-chips" role="group" aria-label="快捷调整档位">
                {CREDIT_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className="ops-quick-chip"
                    aria-pressed={grantAmount === preset}
                    onClick={() => setGrantAmount(preset)}
                  >
                    {preset > 0 ? `+${preset}` : `${preset}`}
                  </button>
                ))}
              </div>
            </div>
            <div className="ops-preview-box">
              变动参考：当前{' '}
              <strong>
                {grantTarget.credits < 0 ? `欠款 ${Math.abs(grantTarget.credits)}` : grantTarget.credits}
              </strong>{' '}
              → 预计{' '}
              <strong>
                {Number.isInteger(grantAmount)
                  ? grantTarget.credits + grantAmount < 0
                    ? `欠款 ${Math.abs(grantTarget.credits + grantAmount)}`
                    : grantTarget.credits + grantAmount
                  : '—'}
              </strong>
              （以服务端最终结果为准）
            </div>
            {grantAmount < 0 && (
              <div className="ops-notice" role="status">
                这次是扣减 {Math.abs(grantAmount)} 积分；余额不足会被服务端拒绝（手工调整不能扣成欠款），以服务器结果为准。
              </div>
            )}
            <div className="ops-form-row">
              <label className="ops-label" htmlFor="grant-reason">原因（写入流水备注）</label>
              <Input
                id="grant-reason"
                aria-label="调整原因"
                value={grantReason}
                onChange={(e) => setGrantReason(e.target.value)}
                placeholder="例如：首充赠送 / 补偿"
              />
            </div>
            <p className="ops-note" style={{ margin: 0 }}>
              提交后请回列表按服务器返回值核对最终余额。
            </p>
          </div>
        )}
      </Modal>
    </div>
  )
}
