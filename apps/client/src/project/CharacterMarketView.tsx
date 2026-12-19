import { useCallback, useEffect, useRef, useState } from 'react'

import {
  fetchCharacterCatalog,
  fetchCharacterDetail,
  redeemCharacter,
  type CharacterAssetDetail,
  type CharacterAssetSummary,
  deleteCharacterAsset,
} from '@/api/client'
import { FormDialog } from '@/components/FormDialog'
import { useDialogFocus } from '@/components/useDialogFocus'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'

import './CharacterMarketView.css'

const STATUS_LABEL: Record<CharacterAssetSummary['status'], string> = {
  available: '可兑换',
  sold_out: '已售罄',
  expired: '已过期',
}

function priceLabel(item: CharacterAssetSummary): string {
  if (item.price === 0) return '免费'
  return item.currency === 'free' ? `${item.price} 免费积分` : `${item.price} 积分`
}

/**
 * 社区角色市场：浏览别人分享的角色，用积分兑换到自己的画布。
 *
 * 只展示接口真实给出的元数据；参考图是分享者的素材（有归属校验），详情里只显示
 * 张数、不加载缩略图——兑换成功后才拿到属于自己的副本。
 */
export default function CharacterMarketView() {
  const backToProjects = useProjectStore((s) => s.backToProjects)

  const [items, setItems] = useState<CharacterAssetSummary[]>([])
  const [total, setTotal] = useState(0)
  const [q, setQ] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [detail, setDetail] = useState<CharacterAssetDetail | null>(null)
  /** 收回角色的二次确认：收回后市场里就没有了，已兑换的副本不受影响 */
  const [confirmRevoke, setConfirmRevoke] = useState(false)
  const [revoking, setRevoking] = useState(false)
  const [feedback, setFeedback] = useState<{ title: string; description: string } | null>(null)
  const detailSequence = useRef(0)
  const actionSequence = useRef(0)
  const currentDetailId = useRef<string | null>(null)
  const actionBusy = useRef(false)
  const closeDetail = useCallback(() => {
    if (actionBusy.current) return
    detailSequence.current += 1
    actionSequence.current += 1
    currentDetailId.current = null
    setDetail(null)
  }, [])
  const dialogFocus = useDialogFocus<HTMLDivElement>({
    onClose: closeDetail,
    open: detail !== null,
  })
  const [busyId, setBusyId] = useState<string | null>(null)

  const load = useCallback(async (keyword: string) => {
    setLoading(true)
    setError('')
    try {
      const page = await fetchCharacterCatalog({ q: keyword })
      setItems(page.items)
      setTotal(page.total)
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load('')
  }, [load])

  const search = (e: { preventDefault: () => void }) => {
    e.preventDefault()
    void load(q.trim())
  }

  const openDetail = useCallback(async (id: string) => {
    const sequence = ++detailSequence.current
    actionSequence.current += 1
    actionBusy.current = false
    currentDetailId.current = id
    setBusyId(null)
    try {
      const next = await fetchCharacterDetail(id)
      if (detailSequence.current === sequence && currentDetailId.current === id) setDetail(next)
    } catch (err) {
      if (detailSequence.current === sequence && currentDetailId.current === id) {
        setFeedback({ title: '打开失败', description: err instanceof Error ? err.message : '打开失败' })
      }
    }
  }, [])

  const handleRedeem = useCallback(async () => {
    if (!detail || actionBusy.current) return
    const id = detail.id
    const sequence = ++actionSequence.current
    actionBusy.current = true
    setBusyId(id)
    try {
      const redeemed = await redeemCharacter(id)
      if (actionSequence.current !== sequence || currentDetailId.current !== id) return
      useProjectStore.setState({ view: 'canvas' })
      const canvas = useCanvasStore.getState()
      const maxX = canvas.nodes.reduce((m, n) => Math.max(m, n.position.x), 0)
      const position = { x: canvas.nodes.length ? maxX + 450 : 120, y: 120 }
      canvas.addFilledNode('character', position, {
        title: redeemed.name,
        prompt: redeemed.setting,
        voice: redeemed.voice || undefined,
        refAssetIds: redeemed.ref_asset_ids.length ? redeemed.ref_asset_ids : undefined,
      })
      currentDetailId.current = null
      setDetail(null)
    } catch (err) {
      if (actionSequence.current === sequence && currentDetailId.current === id) {
        setFeedback({ title: '兑换失败', description: err instanceof Error ? err.message : '兑换失败' })
        actionBusy.current = false
        setBusyId(null)
      }
    }
  }, [detail])

  /** 收回自己分享的角色（server 侧按 owner 校验，别人的角色根本拿不到这个状态） */
  async function handleRevoke() {
    if (!detail || revoking) return
    const id = detail.id
    setRevoking(true)
    try {
      await deleteCharacterAsset(id)
      setConfirmRevoke(false)
      setDetail(null)
      await load(q)
      setFeedback({
        title: '已收回',
        description: '这个角色不再出现在角色库里；已经被人兑换走的副本不受影响。',
      })
    } catch (err) {
      setFeedback({ title: '收回失败', description: err instanceof Error ? err.message : '收回失败' })
    } finally {
      setRevoking(false)
    }
  }

  return (
    <div className="cm-shell">
      <header className="cm-head">
        <button type="button" className="cm-back" aria-label="返回项目" onClick={backToProjects}>
          ← 返回
        </button>
        <h1 className="cm-title">角色社区</h1>
        <form className="cm-search" onSubmit={search}>
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索角色名或描述"
            aria-label="搜索角色"
          />
          <button type="submit" className="cm-btn cm-btn--quiet" disabled={loading}>
            搜索
          </button>
        </form>
      </header>

      <main className="cm-main">
        {error && (
          <div className="cm-banner" role="alert">
            <span>{error}</span>
            <button type="button" className="cm-btn cm-btn--quiet" onClick={() => void load('')}>
              重试
            </button>
          </div>
        )}

        {loading && items.length === 0 && (
          <div className="cm-state" role="status">
            <span className="cm-spinner" aria-hidden="true" />
            <span>正在读取角色…</span>
          </div>
        )}

        {!loading && !error && items.length === 0 && (
          <div className="cm-state">
            <span className="cm-state-title">还没有角色</span>
            <span>在画布上打开角色卡，点「分享到社区」后就会出现在这里。</span>
            <button type="button" className="cm-btn cm-btn--quiet" onClick={backToProjects}>
              返回全部项目
            </button>
          </div>
        )}

        {items.length > 0 && (
          <>
            <div className="cm-count">共 {total} 个角色</div>
            <ul className="cm-grid" role="list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {items.map((item) => (
                <li key={item.id} className="cm-card">
                  <button
                    type="button"
                    className="cm-card-hit"
                    aria-label={`查看角色「${item.name}」`}
                    onClick={() => void openDetail(item.id)}
                  >
                    <div className="cm-card-body">
                      <div className="cm-card-name" title={item.name}>{item.name}</div>
                      <div className="cm-card-desc" title={item.description}>{item.description || '—'}</div>
                      <div className="cm-card-meta">
                        <span className="cm-author">{item.author}</span>
                        <span className="cm-price">{priceLabel(item)}</span>
                        <span className={`cm-status cm-status--${item.status}`}>{STATUS_LABEL[item.status]}</span>
                        <span>兑换 {item.copy_count}</span>
                      </div>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </main>

      {detail && (
        <div {...dialogFocus} className="cm-modal" role="dialog" aria-modal="true" aria-label={detail.name}>
          <div className="cm-modal-card">
            <h2 className="cm-modal-title">{detail.name}</h2>
            <div className="cm-modal-meta">
              <span>{detail.author}</span>
              <span className="cm-price">{priceLabel(detail)}</span>
              <span className={`cm-status cm-status--${detail.status}`}>{STATUS_LABEL[detail.status]}</span>
              <span>兑换 {detail.copy_count}</span>
            </div>
            {detail.description && <p className="cm-modal-desc">{detail.description}</p>}
            {detail.setting && (
              <div className="cm-modal-setting">
                <div className="cm-modal-label">设定</div>
                <p>{detail.setting}</p>
              </div>
            )}
            <div className="cm-modal-meta">
              {detail.voice && <span>音色：{detail.voice}</span>}
              <span>参考图 {detail.ref_asset_ids.length} 张</span>
              {detail.remaining !== null && <span>剩余 {detail.remaining} 份</span>}
              {detail.donation_percent > 0 && <span>捐赠 {detail.donation_percent}%</span>}
            </div>
            <div className="cm-modal-actions">
              <button
                type="button"
                className="cm-btn cm-btn--primary"
                onClick={() => void handleRedeem()}
                disabled={detail.status !== 'available' || detail.owned || busyId === detail.id}
                aria-busy={busyId === detail.id}
              >
                {busyId === detail.id
                  ? '正在兑换…'
                  : detail.owned
                    ? '这是我分享的角色'
                    : detail.status !== 'available'
                      ? STATUS_LABEL[detail.status]
                      : `兑换到画布${detail.price ? `（${priceLabel(detail)}）` : ''}`}
              </button>
              {detail.owned && !confirmRevoke && (
                <button
                  type="button"
                  className="cm-btn cm-btn--quiet"
                  data-testid="revoke-start"
                  onClick={() => setConfirmRevoke(true)}
                >
                  收回
                </button>
              )}
              {detail.owned && confirmRevoke && (
                <>
                  <button
                    type="button"
                    className="cm-btn cm-btn--quiet"
                    data-testid="revoke-confirm"
                    disabled={revoking}
                    onClick={() => void handleRevoke()}
                  >
                    {revoking ? '收回中…' : '确认收回'}
                  </button>
                  <button
                    type="button"
                    className="cm-btn cm-btn--quiet"
                    onClick={() => setConfirmRevoke(false)}
                  >
                    取消
                  </button>
                </>
              )}
              {!confirmRevoke && (
                <button type="button" className="cm-btn cm-btn--quiet" onClick={closeDetail}>
                  关闭
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      {feedback && (
        <FormDialog
          mode="alert"
          title={feedback.title}
          description={feedback.description}
          onClose={() => setFeedback(null)}
        />
      )}
    </div>
  )
}
