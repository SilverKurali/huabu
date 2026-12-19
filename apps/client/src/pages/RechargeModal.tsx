import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import {
  getBillingInfo,
  getMyRecharges,
  submitRecharge,
  uploadReceipt,
  type BillingInfo,
  type PaymentMethod,
  type RechargePlan,
  type RechargeRecord,
} from '@/api/client'
import { freeGrantTime } from '@/canvas/balances'
import { useDialogFocus } from '@/components/useDialogFocus'
import { useCanvasStore } from '@/store/canvas'

import './RechargeModal.css'

/**
 * 充值弹窗的四步（§5.3 第 4 条）：选金额 → 生成订单 → 扫码/转账 → 到账确认。
 *
 * **这里不接任何真实支付**：订单号在前端生成，只用于让用户核对转账备注；
 * 真正的「到账」仍然走既有的运营确认流程（submitRecharge → 后台审核 → 余额回调），
 * 前端只负责把「加了多少、余额会变成多少」说清楚。
 */
const STEPS = [
  { id: 1, label: '选金额', hint: '挑一个充值套餐' },
  { id: 2, label: '生成订单', hint: '核对订单号与收款方' },
  { id: 3, label: '扫码/转账', hint: '转账后上传截图' },
  { id: 4, label: '到账确认', hint: '运营确认后入账' },
] as const

const STATUS_TEXT: Record<string, string> = {
  pending: '待确认',
  approved: '已到账',
  rejected: '已驳回',
}

const STATUS_CLASS: Record<string, string> = {
  pending: 'rc-status--pending',
  approved: 'rc-status--approved',
  rejected: 'rc-status--rejected',
}

type Step = 1 | 2 | 3 | 4

type Order = {
  /** 前端生成的对账号：只用于备注核对，不是任何支付网关的流水号 */
  no: string
  cny: number
  /** 到账后入账的付费积分（含赠送） */
  credits: number
  bonus: number
  label: string
  method: PaymentMethod | null
}

type Done = {
  order: Order
  status: string
  paidBefore: number
  paidAfter: number
}

function newOrderNo(): string {
  const stamp = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const day = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}`
  const rand = Math.floor(Math.random() * 1e6)
    .toString()
    .padStart(6, '0')
  return `HB${day}${rand}`
}

export function RechargeModal({
  onClose,
  onDone,
  balances,
}: {
  onClose: () => void
  onDone: () => void
  /** 个人中心直接传 /api/me 的数字；从顶栏胶囊打开时回落到画布 store（同一个来源） */
  balances?: { paid: number; free: number }
}) {
  const storePaid = useCanvasStore((s) => s.credits)
  const storeFree = useCanvasStore((s) => s.freeCredits)
  const storeWallet = useCanvasStore((s) => s.freeWallet)

  const paid = balances?.paid ?? storePaid
  const free = balances?.free ?? storeFree

  const [info, setInfo] = useState<BillingInfo | null>(null)
  const [plan, setPlan] = useState<RechargePlan | null>(null)
  const [order, setOrder] = useState<Order | null>(null)
  const [step, setStep] = useState<Step>(1)
  const [receipt, setReceipt] = useState<{ key: string; name: string } | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [done, setDone] = useState<Done | null>(null)
  const [records, setRecords] = useState<RechargeRecord[]>([])
  const [copied, setCopied] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const recordsRef = useRef<HTMLDivElement>(null)
  const copyTimer = useRef<number | null>(null)
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose, windowEscape: true })

  useEffect(() => {
    getBillingInfo()
      .then((d) => {
        setInfo(d)
        setPlan(d.plans[1] ?? d.plans[0] ?? null)
      })
      .catch((e) => setMsg(e instanceof Error ? e.message : '加载失败'))
    getMyRecharges().then(setRecords).catch(() => {})
  }, [])

  // 换步时把面板滚回顶部，否则生成订单后标题与双钱包会被滚出可视区
  useEffect(() => {
    panelRef.current?.scrollTo?.({ top: 0 })
  }, [step])

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    },
    [],
  )

  const copy = useCallback(async (key: string, text: string) => {
    let ok = false
    try {
      await navigator.clipboard.writeText(text)
      ok = true
    } catch {
      // 老 Electron / 无剪贴板权限：退回隐藏 textarea + execCommand
      try {
        const area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        ok = document.execCommand('copy')
        document.body.removeChild(area)
      } catch {
        ok = false
      }
    }
    if (!ok) {
      setMsg('复制失败，请手动选中复制')
      return
    }
    setMsg('')
    setCopied(key)
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopied(null), 2000)
  }, [])

  async function pickFile(file: File) {
    if (file.size > 5 * 1024 * 1024) {
      setMsg('图片不能超过 5MB')
      return
    }
    setBusy(true)
    setMsg('')
    try {
      const { screenshot_key } = await uploadReceipt(file)
      setReceipt({ key: screenshot_key, name: file.name })
    } catch (e) {
      setMsg(e instanceof Error ? e.message : '上传失败')
    } finally {
      setBusy(false)
    }
  }

  function createOrder() {
    if (!plan) return
    setOrder({
      no: newOrderNo(),
      cny: plan.cny,
      credits: plan.credits + plan.bonus,
      bonus: plan.bonus,
      label: plan.label,
      method: info?.payment.methods[0] ?? null,
    })
    setMsg('')
    setStep(2)
  }

  function resetOrder() {
    setOrder(null)
    setReceipt(null)
    setNote('')
    setMsg('')
    setStep(1)
  }

  async function submit() {
    if (!order) return
    if (!receipt) {
      setMsg('请先上传转账截图')
      return
    }
    setBusy(true)
    setMsg('')
    const paidBefore = paid
    try {
      const res = await submitRecharge({
        amount_cny: order.cny,
        credits: order.credits,
        screenshot_key: receipt.key,
        note: note.trim() || undefined,
      })
      setDone({
        order,
        status: res?.status ?? 'pending',
        paidBefore,
        paidAfter: paidBefore + order.credits,
      })
      setStep(4)
      setReceipt(null)
      setNote('')
      getMyRecharges().then(setRecords).catch(() => {})
      onDone()
    } catch (e) {
      setMsg(e instanceof Error ? e.message : '提交失败')
    } finally {
      setBusy(false)
    }
  }

  function scrollToRecords() {
    getMyRecharges().then(setRecords).catch(() => {})
    const target = recordsRef.current
    if (!target) return
    target.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
    target.focus?.()
  }

  function cta() {
    if (step === 1) {
      return (
        <button
          type="button"
          className="rc-btn rc-btn--cta"
          onClick={createOrder}
          disabled={!plan}
          data-testid="recharge-create-order"
        >
          {plan ? `生成订单 ¥${plan.cny}` : '选择金额'}
        </button>
      )
    }
    if (step === 2) {
      return (
        <button
          type="button"
          className="rc-btn rc-btn--cta"
          onClick={() => setStep(3)}
          data-testid="recharge-transfer-done"
        >
          我已完成转账
        </button>
      )
    }
    return (
      <button
        type="button"
        className="rc-btn rc-btn--cta"
        onClick={() => void submit()}
        disabled={busy || !receipt}
        data-testid="recharge-submit"
      >
        {busy ? '处理中…' : `提交到账确认 ¥${order?.cny ?? 0}`}
      </button>
    )
  }

  const method = order?.method ?? info?.payment.methods[0] ?? null
  const copyRows: { key: string; label: string; value: string }[] = order
    ? [
        { key: 'no', label: '订单号', value: order.no },
        { key: 'cny', label: '转账金额', value: `¥${order.cny}` },
        ...(method ? [{ key: 'payee', label: '收款方', value: method.account }] : []),
      ]
    : []

  return createPortal(
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0, 0, 0, 0.6)',
        display: 'grid',
        placeItems: 'center',
        zIndex: 'var(--z-modal, 80)',
      }}
    >
      <div
        {...dialogFocus}
        role="dialog"
        ref={(el) => {
          dialogFocus.ref.current = el
          panelRef.current = el
        }}
        aria-modal="true"
        aria-labelledby="recharge-title"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 560,
          maxHeight: '86vh',
          overflow: 'auto',
          background: 'var(--float-bg, #191e22)',
          border: '1px solid var(--border-l2, #ffffff1c)',
          borderRadius: 'var(--radius-lg, 14px)',
          padding: 'var(--space-6, 24px)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', marginBottom: 'var(--space-4, 16px)' }}>
          <h3 id="recharge-title" className="rc-title">充值付费积分</h3>
          <button type="button" aria-label="关闭充值" className="rc-close" onClick={onClose}>
            ×
          </button>
        </div>

        {/* 顶部双钱包：付费积分与免费积分分开显示，避免被当成一个「总余额」 */}
        <div className="rc-wallets">
          <div className="rc-wallet">
            <span className="rc-wallet-label">付费积分</span>
            <span className="rc-wallet-value" data-testid="recharge-paid">
              {/* 到账后顶部数字直接显示新余额，和下面的「51110 → 56410」对上 */}
              {done ? done.paidAfter : paid}
            </span>
          </div>
          <div className="rc-wallet">
            <span className="rc-wallet-label">免费积分</span>
            <span className="rc-wallet-value" data-testid="recharge-free">
              {free}
            </span>
            <span className="rc-wallet-hint">
              {storeWallet && !storeWallet.window_open
                ? `${freeGrantTime(storeWallet)} 重新发放`
                : `每天 ${freeGrantTime(storeWallet ?? null)} 发放`}
            </span>
          </div>
        </div>

        {/* 四步流程可视化：当前步高亮，已完成步打勾 */}
        <ol className="rc-steps" aria-label="充值流程">
          {STEPS.map((s) => {
            const state = step === s.id ? 'current' : step > s.id ? 'done' : 'todo'
            return (
              <li
                key={s.id}
                className={`rc-step rc-step--${state}`}
                aria-current={state === 'current' ? 'step' : undefined}
                data-testid={`recharge-step-${s.id}`}
              >
                <span className="rc-step-no" aria-hidden="true">{state === 'done' ? '✓' : s.id}</span>
                <span className="rc-step-text">
                  <span className="rc-step-label">{s.label}</span>
                  <span className="rc-step-hint">{s.hint}</span>
                </span>
              </li>
            )
          })}
        </ol>

        {step < 4 && (
          <>
            {/* 步骤 1：金额 */}
            <div className="rc-block">
              <div className="rc-block-title">选择充值金额</div>
              <div className="rc-plans">
                {info?.plans.map((p) => {
                  const active = order
                    ? order.cny === p.cny && order.credits === p.credits + p.bonus
                    : plan?.credits === p.credits && plan?.cny === p.cny
                  return (
                    <button
                      key={`${p.credits}-${p.cny}`}
                      type="button"
                      className={active ? 'rc-plan is-active' : 'rc-plan'}
                      onClick={() => setPlan(p)}
                      disabled={Boolean(order)}
                      aria-pressed={active}
                    >
                      <span className="rc-plan-label">{p.label}</span>
                      <span className="rc-plan-price">
                        ¥{p.cny}
                        <span className="rc-plan-credits">
                          {p.credits} 付费积分
                          {p.bonus > 0 && <span className="rc-plan-bonus"> +{p.bonus} 赠送</span>}
                        </span>
                      </span>
                    </button>
                  )
                })}
              </div>
              {order && (
                <button type="button" className="rc-link" onClick={resetOrder}>
                  改选金额
                </button>
              )}
            </div>

            {/* 步骤 2：订单与可复制的转账信息 */}
            {order && (
              <div className="rc-block" data-testid="recharge-order">
                <div className="rc-block-title">订单信息（复制后填进转账备注）</div>
                <div className="rc-copy-list">
                  {copyRows.map((row) => (
                    <div key={row.key} className="rc-copy-row">
                      <span className="rc-copy-label">{row.label}</span>
                      <span className="rc-copy-value">{row.value}</span>
                      <button
                        type="button"
                        className="rc-copy-btn"
                        onClick={() => void copy(row.key, row.value)}
                        aria-label={`复制${row.label}`}
                      >
                        {copied === row.key ? '已复制' : '复制'}
                      </button>
                    </div>
                  ))}
                </div>
                <div className="rc-copy-feedback" role="status" aria-live="polite">
                  {copied ? '已复制到剪贴板' : ''}
                </div>
              </div>
            )}

            {/* 收款方式：始终可见，方便用户在任何一步核对收款方 */}
            <div className="rc-pay" style={{ background: 'var(--dialog-bg, #191e22)' }}>
              <div className="rc-block-title">转账方式</div>
              {info?.payment.methods.map((m) => (
                <div key={m.type} className="rc-pay-row">
                  <span className="rc-pay-label">{m.label}：</span>
                  <span className="rc-pay-account">{m.account}</span>
                </div>
              ))}
              <div className="rc-pay-note">{info?.payment.note}</div>
            </div>

            {/* 步骤 3：截图 + 备注 */}
            <div className="rc-block">
              <div className="rc-block-title">转账截图</div>
              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  if (f) void pickFile(f)
                  e.target.value = ''
                }}
              />
              <button
                type="button"
                className={receipt ? 'rc-upload is-done' : 'rc-upload'}
                onClick={() => fileRef.current?.click()}
                disabled={busy}
              >
                {receipt ? `已上传：${receipt.name}` : '点击选择图片（PNG / JPEG / WebP，≤5MB）'}
              </button>
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="备注（选填）：转账时间、尾号等，方便运营核对"
                maxLength={200}
                className="rc-note"
                style={{ background: 'var(--field-bg, #0d1114)' }}
              />
            </div>

            {msg && (
              <div className={msg.includes('失败') || msg.includes('不能') || msg.includes('请先') ? 'rc-msg rc-msg--err' : 'rc-msg'} role="status">
                {msg}
              </div>
            )}

            {cta()}
          </>
        )}

        {/* 步骤 4：成功态——明确说清加了多少、余额变成多少 */}
        {step === 4 && done && (
          <div className="rc-done" data-testid="recharge-done">
            <div className="rc-done-head">
              <span className="rc-done-mark" aria-hidden="true">✓</span>
              <div>
                <div className="rc-done-title">
                  {done.status === 'approved' ? '已到账' : '已提交到账确认'}
                </div>
                <div className="rc-done-sub">
                  {done.status === 'approved'
                    ? `¥${done.order.cny} 已入账，本次增加 ${done.order.credits} 付费积分`
                    : `¥${done.order.cny} 转账已提交，运营确认后到账；本次将增加 ${done.order.credits} 付费积分`}
                </div>
              </div>
            </div>
            <div className="rc-done-balance">
              <div className="rc-done-balance-row">
                <span>付费积分</span>
                <span className="rc-done-balance-nums">
                  {done.paidBefore}
                  <span aria-hidden="true"> → </span>
                  <strong data-testid="recharge-paid-after">{done.paidAfter}</strong>
                </span>
              </div>
              <div className="rc-done-balance-row">
                <span>订单号</span>
                <span className="rc-done-balance-nums">{done.order.no}</span>
              </div>
            </div>
            <div className="rc-done-actions">
              <button
                type="button"
                className="rc-btn rc-btn--cta"
                onClick={() => {
                  onClose()
                }}
              >
                完成
              </button>
              <button
                type="button"
                className="rc-btn"
                onClick={scrollToRecords}
              >
                查看充值记录
              </button>
            </div>
            <div className="rc-pay-note">
              付费积分不会过期；免费积分每天 {freeGrantTime(storeWallet ?? null)} 单独发放。
            </div>
          </div>
        )}

        {/* 历史记录 */}
        {(records.length > 0 || step === 4) && (
          <div
            className="rc-records"
            ref={recordsRef}
            tabIndex={-1}
            data-testid="recharge-records"
          >
            <div className="rc-block-title">我的充值记录</div>
            {records.length === 0 ? (
              <div className="rc-records-empty">暂无充值记录，刚提交的订单确认后会显示在这里</div>
            ) : (
              records.slice(0, 5).map((r) => (
                <div key={r.id} className="rc-record">
                  <span className="rc-record-amount">¥{r.amount_cny}</span>
                  <span className="rc-record-credits">+{r.credits} 付费积分</span>
                  <span className={`rc-record-status ${STATUS_CLASS[r.status] ?? ''}`}>
                    {STATUS_TEXT[r.status] ?? r.status}
                  </span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
