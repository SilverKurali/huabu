import { Alert, Button, Input, InputNumber, Modal, Switch, Table, Tag, message } from 'antd'
import { useCallback, useEffect, useState } from 'react'

import {
  adjustFreeQuota,
  getFreeQuotaPolicy,
  getFreeQuotaUser,
  grantFreeQuota,
  listFreeQuotaAudits,
  previewFreeQuotaGrant,
  saveFreeQuotaPolicy,
  type FreeGrantPolicy,
  type FreeGrantPreview,
  type FreeGrantResult,
  type FreeQuotaAuditRow,
  type FreeQuotaUser,
} from '../api'
import { ErrorState, PageHeader } from '../components/ui'
import { fmtTime } from '../format'

import './config-pages.css'

/** 审计动作 → 中文（未知值原样兜底，跟后台其它页一致） */
const ACTION_LABEL: Record<string, string> = {
  'free_quota.policy_update': '改策略',
  'free_quota.grant': '人工发放',
  'free_quota.adjust': '人工调整',
}

interface Draft {
  enabled: boolean
  daily_grant: number
  grant_hour: number
}

const EMPTY_DRAFT: Draft = { enabled: true, daily_grant: 0, grant_hour: 7 }

const hh = (hour: number) => `${String(hour).padStart(2, '0')}:00`

/**
 * 免费额度。
 *
 * 这个页面存在的理由是**"免费额度必须能在后台被人工干预"**：改参数、整站补发、
 * 单人加减做压测，每一步都要留审计。三条边界写在页面上，让运营按之前就知道：
 *
 * 1. 免费额度是**按日期桶**记账的（次日 00:00 清零），不是余额，改了策略也只影响之后发的；
 * 2. 这里**只动免费钱包**，付费积分的发放仍然只能去「用户 / 钱包」页；
 * 3. 发放是**幂等**的（同一人当天只发一次，重复点会显示"跳过"），
 *    人工调整不是幂等的——点两次就是两笔，所以每次必须填备注。
 *
 * 版式跟「通道 / 密钥」「模型 / 定价」同源：`.config-page` 根类 + `PageHeader` +
 * `config-pages.css` 的 `cfg-*` 类，本页不写内联字号、不钉死最大宽度。
 */
export default function FreeQuota() {
  const [policy, setPolicy] = useState<FreeGrantPolicy | null>(null)
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const [preview, setPreview] = useState<FreeGrantPreview | null>(null)
  const [grantOpen, setGrantOpen] = useState(false)
  const [grantingAll, setGrantingAll] = useState(false)
  const [grantResult, setGrantResult] = useState<FreeGrantResult | null>(null)

  const [account, setAccount] = useState('')
  const [user, setUser] = useState<FreeQuotaUser | null>(null)
  const [querying, setQuerying] = useState(false)
  const [userError, setUserError] = useState('')
  const [grantingUser, setGrantingUser] = useState(false)

  const [amount, setAmount] = useState(0)
  const [note, setNote] = useState('')
  const [adjustConfirmOpen, setAdjustConfirmOpen] = useState(false)
  const [adjusting, setAdjusting] = useState(false)
  const [adjustError, setAdjustError] = useState('')
  const [adjustOk, setAdjustOk] = useState('')

  const [audits, setAudits] = useState<FreeQuotaAuditRow[]>([])
  const [auditError, setAuditError] = useState('')

  const loadPolicy = useCallback(async () => {
    setLoading(true)
    try {
      const p = await getFreeQuotaPolicy()
      setPolicy(p)
      setDraft({ enabled: p.enabled, daily_grant: p.daily_grant, grant_hour: p.grant_hour })
      setError('')
      return p
    } catch (e) {
      setError((e as Error).message)
      return null
    } finally {
      setLoading(false)
    }
  }, [])

  const loadPreview = useCallback(async () => {
    try {
      setPreview(await previewFreeQuotaGrant())
    } catch {
      // 预览失败不阻塞页面：整站点发放按钮会自己再报错
      setPreview(null)
    }
  }, [])

  const loadAudits = useCallback(async () => {
    try {
      const res = await listFreeQuotaAudits(20)
      setAudits(res.items)
      setAuditError('')
    } catch (e) {
      setAuditError((e as Error).message)
    }
  }, [])

  const reload = useCallback(async () => {
    await loadPolicy()
    await loadPreview()
    await loadAudits()
  }, [loadPolicy, loadPreview, loadAudits])

  useEffect(() => {
    void reload()
  }, [reload])

  async function save() {
    setSaving(true)
    try {
      // 只提交与服务器现值不同的字段：少一次无意义写入，审计里也只记真改动
      const patch: Partial<Draft> = {}
      if (!policy || draft.enabled !== policy.enabled) patch.enabled = draft.enabled
      if (!policy || draft.daily_grant !== policy.daily_grant) patch.daily_grant = draft.daily_grant
      if (!policy || draft.grant_hour !== policy.grant_hour) patch.grant_hour = draft.grant_hour
      if (Object.keys(patch).length === 0) {
        message.info('没有改动')
        return
      }
      await saveFreeQuotaPolicy(patch)
      // PUT 的返回不算证据：重新 GET 一次，贴的是服务器真实值
      await reload()
      message.success('策略已保存，服务器已重新读取')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  async function doGrantAll() {
    setGrantingAll(true)
    try {
      const res = await grantFreeQuota({ scope: 'all' })
      setGrantResult(res)
      setGrantOpen(false)
      message.success(
        `已发放 ${res.granted} 人，共 ${res.amount_total} 分（跳过 ${res.skipped} 人）`,
      )
      await loadPreview()
      await loadAudits()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setGrantingAll(false)
    }
  }

  async function queryUser() {
    const target = account.trim()
    if (!target) {
      setUserError('请先输入账号')
      return
    }
    setQuerying(true)
    setUserError('')
    setAdjustError('')
    setAdjustOk('')
    try {
      setUser(await getFreeQuotaUser(target))
    } catch (e) {
      setUser(null)
      setUserError((e as Error).message)
    } finally {
      setQuerying(false)
    }
  }

  async function grantToday() {
    if (!user) return
    setGrantingUser(true)
    try {
      const res = await grantFreeQuota({ scope: 'user', user_id: user.user_id })
      message.success(
        res.granted ? `已发放 ${res.amount_total} 分` : '今天已经发过，本次跳过（发放是幂等的）',
      )
      setUser(await getFreeQuotaUser(user.account))
      await loadAudits()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setGrantingUser(false)
    }
  }

  function requestAdjust() {
    if (!user) return
    setAdjustError('')
    setAdjustOk('')
    if (amount === 0) {
      setAdjustError('调整量不能为 0')
      return
    }
    if (!note.trim()) {
      setAdjustError('必须填写备注（会写进流水与审计）')
      return
    }
    // 前端先拦一次：免费积分不能为负，别等服务端 400 才发现
    if (amount < 0 && user.balance + amount < 0) {
      setAdjustError(`调整后余额为 ${user.balance + amount}，免费积分不能为负`)
      return
    }
    setAdjustConfirmOpen(true)
  }

  async function doAdjust() {
    if (!user) return
    setAdjusting(true)
    try {
      const res = await adjustFreeQuota({ user_id: user.user_id, amount, note: note.trim() })
      setAdjustConfirmOpen(false)
      setAdjustOk(`已调整 ${res.amount > 0 ? '+' : ''}${res.amount}，当前 ${res.balance_after} 分`)
      setAmount(0)
      setNote('')
      setUser(await getFreeQuotaUser(user.account))
      await loadAudits()
    } catch (e) {
      setAdjustConfirmOpen(false)
      setAdjustError((e as Error).message)
    } finally {
      setAdjusting(false)
    }
  }

  const policyDirty = Boolean(
    policy &&
      (draft.enabled !== policy.enabled ||
        draft.daily_grant !== policy.daily_grant ||
        draft.grant_hour !== policy.grant_hour),
  )

  const policyText = policy
    ? policy.source === 'app_settings'
      ? `后台值 · 部署默认 ${policy.defaults.daily_grant} 分 / ${hh(policy.defaults.grant_hour)}`
      : `部署默认值 ${policy.defaults.daily_grant} 分 / ${hh(policy.defaults.grant_hour)} · 保存后改为后台值`
    : '还没有读到策略'

  const previewText = preview
    ? `${preview.users} 位活跃用户 × ${preview.daily_grant} 分 = 合计 ${preview.amount_total} 分`
    : '正在读取影响面…'

  return (
    <div className="config-page cp-free-quota">
      <PageHeader
        title="免费额度"
        hint="每日免费积分的参数、人工发放与人工加减。免费额度按日期桶记账（当天发放、次日 00:00 清零），只走免费通道，不能抵付费欠款。"
        extra={
          <Button size="small" onClick={() => void reload()} loading={loading}>
            重新读取
          </Button>
        }
      />

      {error && <ErrorState error={error} onRetry={() => void reload()} />}

      {/* ---------- 发放策略 ---------- */}
      <section className="cfg-panel">
        <div className="cfg-panel-head">
          <h4 className="cfg-panel-title">发放策略</h4>
          <span className="cfg-sub">{policyText}</span>
        </div>
        <p className="cfg-hint">
          关闭后全站没有免费额度：客户端免费通道拦闸，人工发放也会被拒绝。
        </p>
        <div className="cfg-fields">
          <div className="cfg-field cfg-field--220">
            <span className="cfg-label">免费通道</span>
            <Switch
              aria-label="免费通道开关"
              checked={draft.enabled}
              onChange={(v) => setDraft({ ...draft, enabled: v })}
            />
            <span className="cfg-field-hint">
              {draft.enabled ? '开：按下面的额度与小时发放' : '关：全站拦截，含人工发放'}
            </span>
          </div>
          <div className="cfg-field cfg-field--220">
            <span className="cfg-label">每日额度</span>
            <InputNumber
              aria-label="每日额度"
              min={0}
              max={100000}
              value={draft.daily_grant}
              onChange={(v) => setDraft({ ...draft, daily_grant: Number(v ?? 0) })}
            />
            <span className="cfg-field-hint">每人每天发放的免费积分，0 = 不发</span>
          </div>
          <div className="cfg-field cfg-field--220">
            <span className="cfg-label">发放小时</span>
            <InputNumber
              aria-label="发放小时"
              min={0}
              max={23}
              value={draft.grant_hour}
              onChange={(v) => setDraft({ ...draft, grant_hour: Number(v ?? 0) })}
            />
            <span className="cfg-field-hint">
              本地时间（Asia/Shanghai）几点开闸，次日 00:00 失效
            </span>
          </div>
        </div>
        {policyDirty && (
          <div className="cfg-dirty-bar" role="status">
            <span>有未保存修改：点击「保存策略」后对后续发放生效。</span>
            <Button
              size="small"
              onClick={() =>
                policy &&
                setDraft({
                  enabled: policy.enabled,
                  daily_grant: policy.daily_grant,
                  grant_hour: policy.grant_hour,
                })
              }
            >
              撤销修改
            </Button>
          </div>
        )}
        <div className="cfg-actions">
          <Button type="primary" onClick={() => void save()} loading={saving}>
            保存策略
          </Button>
          <span className="cfg-sub">保存后客户端下一次请求就读到新值；已发的当天额度不会回溯。</span>
        </div>
      </section>

      {/* ---------- 全体发放一轮 ---------- */}
      <section className="cfg-panel">
        <div className="cfg-panel-head">
          <h4 className="cfg-panel-title">全体发放一轮</h4>
          <span className="cfg-sub">{preview ? `日期桶 ${preview.day}` : '影响面读取中'}</span>
        </div>
        <p className="cfg-value cfg-num">{previewText}</p>
        <p className="cfg-hint">
          只发给状态为「正常」的账号，按 ≤500 人一批提交；当天已经发过的人会被跳过，不会重复发放。
          付费余额一分不动。
        </p>
        <div className="cfg-actions">
          <Button disabled={!preview} onClick={() => setGrantOpen(true)}>
            立即给全体发放一轮
          </Button>
          <Button onClick={() => void loadPreview()}>刷新影响面</Button>
          <span className="cfg-sub">点下去会先弹确认框，把影响面再写一遍。</span>
        </div>
        {grantResult && (
          <Alert
            style={{ marginTop: 12 }}
            type="success"
            showIcon
            message={`上一轮：${grantResult.day} 实发 ${grantResult.granted} 人 / 共 ${grantResult.amount_total} 分，跳过 ${grantResult.skipped} 人`}
          />
        )}
      </section>

      {/* ---------- 单用户 ---------- */}
      <section className="cfg-panel">
        <div className="cfg-panel-head">
          <h4 className="cfg-panel-title">单用户</h4>
          <span className="cfg-sub">查余额 → 补发今日额度 / 加减做测试</span>
        </div>
        <div className="cfg-fields cfg-fields--end">
          <div className="cfg-field cfg-field--220">
            <span className="cfg-label">用户账号</span>
            <Input
              aria-label="用户账号"
              placeholder="输入账号，例如 alice"
              value={account}
              onChange={(e) => setAccount(e.target.value)}
              onPressEnter={() => void queryUser()}
            />
          </div>
          <div className="cfg-actions">
            <Button onClick={() => void queryUser()} loading={querying}>
              查询余额
            </Button>
            <Button onClick={() => void grantToday()} loading={grantingUser} disabled={!user}>
              发放今日额度
            </Button>
          </div>
        </div>

        {userError && (
          <Alert style={{ marginTop: 12 }} type="error" showIcon message={userError} />
        )}

        {user && (
          <>
            <div className="cfg-facts">
              <div className="cfg-fact">
                <span className="cfg-fact-label">账号</span>
                <span className="cfg-fact-value">
                  {user.account}
                  {user.status !== 'active' && <Tag style={{ marginInlineEnd: 0 }}>已停用</Tag>}
                </span>
              </div>
              <div className="cfg-fact">
                <span className="cfg-fact-label">今日免费</span>
                <span className="cfg-fact-value">
                  <span className="cfg-num">{user.balance}</span>
                  <span className="cfg-unit">分</span>
                </span>
              </div>
              <div className="cfg-fact">
                <span className="cfg-fact-label">付费余额</span>
                <span className="cfg-fact-value">
                  <span className="cfg-num">{user.paid_credits}</span>
                  <span className="cfg-unit">分</span>
                </span>
              </div>
              <div className="cfg-fact">
                <span className="cfg-fact-label">今日状态</span>
                <span className="cfg-fact-value">
                  {user.window_open ? (
                    user.granted_today ? (
                      <Tag color="green" style={{ marginInlineEnd: 0 }}>
                        已发放
                      </Tag>
                    ) : (
                      <Tag style={{ marginInlineEnd: 0 }}>窗口已开、未发放</Tag>
                    )
                  ) : (
                    <Tag style={{ marginInlineEnd: 0 }}>
                      窗口未开（{hh(user.grant_hour)} 开闸）
                    </Tag>
                  )}
                </span>
              </div>
              <div className="cfg-fact">
                <span className="cfg-fact-label">失效时间</span>
                <span className="cfg-fact-value cfg-num">{fmtTime(user.expires_at)}</span>
              </div>
            </div>

            <div className="cfg-fields">
              <div className="cfg-field cfg-field--168">
                <span className="cfg-label">调整量（正数加 / 负数减）</span>
                <InputNumber
                  aria-label="调整量"
                  value={amount}
                  onChange={(v) => setAmount(Number(v ?? 0))}
                />
              </div>
              <div className="cfg-field cfg-field--220">
                <span className="cfg-label">备注（必填，写进流水与审计）</span>
                <Input
                  aria-label="调整备注"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="例如：压测加额度 / 补偿"
                />
              </div>
            </div>
            <div
              className={`cfg-adjust-preview${amount !== 0 && user.balance + amount < 0 ? ' cfg-adjust-preview--warn' : ''}`}
            >
              {amount !== 0 ? (
                <>
                  预计变化：当前 <strong>{user.balance} 分</strong> → 调整后{' '}
                  <strong>{user.balance + amount} 分</strong>
                  {user.balance + amount < 0 ? '（超出当前余额，无法提交）' : ''}
                </>
              ) : (
                <>当前余额 {user.balance} 分；输入非零调整量后可预览调整结果。</>
              )}
            </div>
            <div className="cfg-actions">
              <Button onClick={requestAdjust} loading={adjusting}>
                提交调整
              </Button>
              <span className="cfg-sub">
                人工调整不是幂等的：点两次就是两笔，校验通过后会先弹确认框。
              </span>
            </div>
            {adjustError && (
              <Alert style={{ marginTop: 12 }} type="error" showIcon message={adjustError} />
            )}
            {adjustOk && (
              <Alert style={{ marginTop: 12 }} type="success" showIcon message={adjustOk} />
            )}
          </>
        )}
      </section>

      {/* ---------- 最近操作 ---------- */}
      <section className="cfg-panel">
        <div className="cfg-panel-head">
          <h4 className="cfg-panel-title">最近操作</h4>
          <span className="cfg-sub">每一次保存、发放、调整都会记进审计</span>
        </div>
        {auditError && (
          <Alert
            style={{ marginBottom: 12 }}
            type="error"
            showIcon
            message={auditError}
            action={
              <Button size="small" onClick={() => void loadAudits()}>
                重试
              </Button>
            }
          />
        )}
        <div className="cfg-table cfg-audit-table">
          <Table<FreeQuotaAuditRow>
            rowKey="id"
            size="small"
            dataSource={audits}
            pagination={false}
            tableLayout="fixed"
            locale={{ emptyText: '还没有操作记录。上面的每一次保存、发放、调整都会记在这里。' }}
            columns={[
              {
                title: '时间',
                dataIndex: 'created_at',
                width: 152,
                align: 'right',
                render: (v: string) => <span className="cfg-num">{fmtTime(v)}</span>,
              },
              {
                title: '动作',
                dataIndex: 'action',
                width: 92,
                render: (a: string) => (
                  <Tag style={{ marginInlineEnd: 0 }}>{ACTION_LABEL[a] ?? a}</Tag>
                ),
              },
              { title: '摘要', dataIndex: 'summary', ellipsis: { showTitle: true } },
              {
                title: '操作人',
                dataIndex: 'actor_account',
                width: 110,
                align: 'right',
                ellipsis: { showTitle: true },
              },
            ]}
          />
        </div>
      </section>

      <Modal
        open={grantOpen}
        title="给全体活跃用户发放今日免费额度"
        onCancel={() => setGrantOpen(false)}
        onOk={() => void doGrantAll()}
        okText="确认发放"
        cancelText="取消"
        okButtonProps={{ loading: grantingAll }}
        width="min(520px, 94vw)"
      >
        <p className="cfg-value cfg-num" style={{ marginTop: 0 }}>
          {previewText}
        </p>
        <p className="cfg-hint">
          当天已经发过的人会被跳过（幂等）；发送后不可撤回，只能靠次日 00:00 自动清零。
        </p>
      </Modal>

      <Modal
        open={adjustConfirmOpen && Boolean(user)}
        title="确认调整单用户免费额度"
        rootClassName="config-portal"
        onCancel={() => setAdjustConfirmOpen(false)}
        onOk={() => void doAdjust()}
        okText="确认提交"
        cancelText="取消"
        okButtonProps={{ loading: adjusting, danger: amount < 0 }}
        width="min(520px, 94vw)"
      >
        {user && (
          <div className="config-page">
            <div className="cfg-facts" style={{ marginTop: 0, paddingTop: 0, borderTop: 'none' }}>
              <div className="cfg-fact">
                <span className="cfg-fact-label">用户账号</span>
                <span className="cfg-fact-value">{user.account}</span>
              </div>
              <div className="cfg-fact">
                <span className="cfg-fact-label">调整量</span>
                <span className="cfg-fact-value cfg-num">
                  {amount > 0 ? `+${amount}` : amount} 分
                </span>
              </div>
              <div className="cfg-fact">
                <span className="cfg-fact-label">余额变化</span>
                <span className="cfg-fact-value cfg-num">
                  当前 {user.balance} 分 → 调整后 {user.balance + amount} 分
                </span>
              </div>
              <div className="cfg-fact">
                <span className="cfg-fact-label">备注</span>
                <span className="cfg-fact-value">{note.trim()}</span>
              </div>
            </div>
            <p className="cfg-hint" style={{ marginTop: 12 }}>
              人工调整不是幂等的：确认后会立即写入一笔免费额度流水与审计记录，请核对无误后再提交。
            </p>
          </div>
        )}
      </Modal>
    </div>
  )
}
