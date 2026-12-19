import { useCallback, useEffect, useRef, useState } from 'react'

import { shareCharacter } from '@/api/client'
import { Select } from '@/components/Select'
import { isDialogFocusAlive, isDialogFocusCurrent, useDialogFocus } from '@/components/useDialogFocus'
import { useCanvasStore } from '@/store/canvas'

import './CharacterShareDialog.css'

export interface CharacterShareSource {
  name: string
  setting: string
  refAssetIds: string[]
  voice: string
}

type PriceType = 'free' | 'paid' | 'free_credits'

const DONATION_OPTIONS = [0, 10, 20, 30, 50, 100]

function donationLabel(percent: number): string {
  return percent === 0 ? '全额归我' : percent === 100 ? '全额捐给服务器' : `我 ${100 - percent}% / 服务器 ${percent}%`
}

/**
 * 分享对话框：把画布角色卡发布到社区角色市场（选卡片 → 答一句 → 结果预览）。
 *
 * 定价三种：免费共享 / 付费积分 / 免费积分（免费积分价上限 = 每日免费额度，来自钱包）。
 * 分享后角色卡四字段快照存进社区资产，源节点后续改动不影响已发布资产。
 */
export default function CharacterShareDialog({
  source,
  onClose,
}: {
  source: CharacterShareSource
  onClose: () => void
}) {
  const freeWallet = useCanvasStore((s) => s.freeWallet)
  const dailyGrant = freeWallet?.daily_grant ?? 40

  const [name, setName] = useState(source.name)
  const [description, setDescription] = useState('')
  const [priceType, setPriceType] = useState<PriceType>('free')
  const [price, setPrice] = useState('')
  const [expiresAt, setExpiresAt] = useState('')
  const [totalQuantity, setTotalQuantity] = useState('')
  const [donation, setDonation] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  /** 分享成功是**非阻塞**反馈：弹窗内亮一行状态，随后自动关闭，不用再点确认 */
  const [shared, setShared] = useState('')
  const busyRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const nameRef = useRef<HTMLInputElement>(null)
  const requestClose = useCallback(() => {
    if (!busyRef.current) onClose()
  }, [onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: requestClose, initialFocusRef: nameRef })

  useEffect(() => {
    if (!shared) return
    const timer = window.setTimeout(() => {
      // 结果已经落地（shared 会禁掉分享键，不会重复发布）；
      // 只有它仍是栈顶时才自动关，别抢走用户后来打开的弹窗焦点
      if (isDialogFocusCurrent(dialogFocus.ref)) onCloseRef.current()
    }, 1600)
    return () => window.clearTimeout(timer)
  }, [shared])

  const priceNum = Number(price)
  const priceInvalid = priceType !== 'free' && (!Number.isInteger(priceNum) || priceNum < 1)
  const freePriceInvalid = priceType === 'free_credits' && !priceInvalid && priceNum > dailyGrant

  const pricingCards: Array<{ key: PriceType; title: string; desc: string }> = [
    { key: 'free', title: '免费共享', desc: '所有人可直接免费领取使用' },
    { key: 'paid', title: '付费积分', desc: '按付费积分售卖，长期有效' },
    { key: 'free_credits', title: '免费积分', desc: `最高 ${dailyGrant} 分，收入当天有效` },
  ]

  const priceSummary =
    priceType === 'free'
      ? '免费共享'
      : priceType === 'paid'
        ? price ? `${price} 付费积分` : '付费积分（待填价格）'
        : price ? `${price} 免费积分` : `免费积分（1–${dailyGrant}）`

  const submit = async () => {
    const trimmed = name.trim()
    if (!trimmed) {
      setError('角色名不能为空')
      return
    }
    if (priceInvalid || freePriceInvalid) {
      setError(
        priceType === 'free_credits'
          ? `免费积分价不能超过每日额度 ${dailyGrant}`
          : '请输入大于 0 的整数价格',
      )
      return
    }
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      const asset = await shareCharacter({
        name: trimmed,
        description: description.trim(),
        setting: source.setting,
        ref_asset_ids: source.refAssetIds,
        voice: source.voice,
        price: priceType === 'free' ? 0 : priceNum,
        currency: priceType === 'free_credits' ? 'free' : 'paid',
        expires_at: expiresAt ? new Date(expiresAt).toISOString() : null,
        total_quantity: totalQuantity ? Number(totalQuantity) : null,
        donation_percent: donation,
      })
      busyRef.current = false
      setBusy(false)
      // 成功结果必须落地：Alive 决定组件是否还挂着；Current 只影响自动关闭（见上）
      if (!isDialogFocusAlive(dialogFocus.ref)) return
      setShared(`角色「${asset.name}」已分享到角色社区。`)
    } catch (err) {
      busyRef.current = false
      setError(err instanceof Error ? err.message : '分享失败')
      setBusy(false)
    }
  }

  return (
    <div
      {...dialogFocus}
      className="cs-modal"
      role="dialog"
      aria-modal="true"
      aria-label="分享到社区"
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose()
      }}
    >
      <div className="cs-card">
        <div className="csd-head">
          <h2 className="cs-title">分享角色到社区</h2>
          <p className="csd-sub">保存当前角色快照并上架到角色市场，后续修改原节点不会影响已发布版本。</p>
        </div>

        <div className="csd-section">
          <div className="csd-field-head">
            <span className="csd-label">打算怎么提供给别人？</span>
          </div>
          <div className="csd-cards" role="radiogroup" aria-label="定价方式">
            {pricingCards.map((card) => {
              const active = priceType === card.key
              return (
                <button
                  key={card.key}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={busy}
                  className={`csd-plan${active ? ' is-active' : ''}`}
                  onClick={() => setPriceType(card.key)}
                >
                  <span className="csd-plan-top">
                    <span className="csd-plan-name">{card.title}</span>
                    {active && <span className="csd-plan-check" aria-hidden="true">✓</span>}
                  </span>
                  <span className="csd-plan-desc">{card.desc}</span>
                </button>
              )
            })}
          </div>
          {priceType !== 'free' && (
            <label className="csd-field csd-price-field">
              <div className="csd-field-head">
                <span className="csd-label">定多少积分？</span>
                <span className="csd-limit">
                  {priceType === 'free_credits' ? `1–${dailyGrant}，收入当天有效` : '大于 0 的整数'}
                </span>
              </div>
              <input
                className="csd-input"
                type="number"
                min={1}
                value={price}
                onChange={(e) => setPrice(e.target.value)}
                placeholder={priceType === 'free_credits' ? `1..${dailyGrant}` : '积分数量'}
                aria-label="价格"
              />
            </label>
          )}
        </div>

        <label className="csd-field">
          <div className="csd-field-head">
            <span className="csd-label">角色叫什么名字？</span>
            <span className="csd-limit">≤ 64 字</span>
          </div>
          <input
            ref={nameRef}
            className="csd-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={64}
            aria-label="角色名"
          />
        </label>

        <label className="csd-field">
          <div className="csd-field-head">
            <span className="csd-label">一句话介绍这个角色</span>
            <span className="csd-limit">选填 · ≤ 200 字</span>
          </div>
          <input
            className="csd-input"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={200}
            placeholder="例如：冷面古风侠女，适合玄幻与武侠分镜"
            aria-label="角色描述"
          />
        </label>

        <details className="csd-more">
          <summary>还有 3 项可选设置（限量 / 限时 / 收入分配），可以留空</summary>
          <div className="csd-more-body">
            <label className="csd-field">
              <div className="csd-field-head">
                <span className="csd-label csd-label--quiet">限量领取份数</span>
                <span className="csd-limit">留空 = 不限量</span>
              </div>
              <input
                className="csd-input"
                type="number"
                min={1}
                value={totalQuantity}
                onChange={(e) => setTotalQuantity(e.target.value)}
                placeholder="例如 10"
                aria-label="限量数量"
              />
            </label>

            <label className="csd-field">
              <div className="csd-field-head">
                <span className="csd-label csd-label--quiet">限时截止时间</span>
                <span className="csd-limit">留空 = 长期有效</span>
              </div>
              <input
                className="csd-input"
                type="datetime-local"
                value={expiresAt}
                onChange={(e) => setExpiresAt(e.target.value)}
                aria-label="限时截止时间"
              />
            </label>

            <div className="csd-field">
              <div className="csd-field-head">
                <span className="csd-label csd-label--quiet">收入分配</span>
              </div>
              <Select
                ariaLabel="收入分配"
                value={String(donation)}
                onChange={(next) => setDonation(Number(next))}
                className="csd-select"
                options={DONATION_OPTIONS.map((p) => ({ value: String(p), label: donationLabel(p) }))}
              />
            </div>
          </div>
        </details>

        <div className="csd-preview">
          <div className="csd-preview-head">
            <span className="csd-preview-title">发布后社区里会展示</span>
            <span className="csd-preview-count">
              {source.refAssetIds.length > 0 ? `${source.refAssetIds.length} 张参考图` : '角色快照'}
            </span>
          </div>
          <div className="csd-chain">
            <span className="csd-chain-node">{name.trim() || '未命名角色'}</span>
            <span className="csd-chain-sep" aria-hidden="true">→</span>
            <span className="csd-chain-node csd-chain-node--out">{priceSummary}</span>
            {source.voice && <span className="csd-chain-node">含配音设定</span>}
          </div>
        </div>

        {error && <div className="cs-error" role="alert">{error}</div>}
        {shared && <div className="cs-success" role="status" aria-live="polite">{shared}</div>}

        <div className="cs-actions">
          <button type="button" className="cs-btn cs-btn--quiet" onClick={requestClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="cs-btn cs-btn--primary"
            onClick={() => void submit()}
            disabled={busy || Boolean(shared)}
            aria-busy={busy}
          >
            {busy ? '正在分享…' : shared ? '已分享' : '分享'}
          </button>
        </div>
      </div>
    </div>
  )
}
