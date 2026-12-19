import { useCallback, useEffect, useRef, useState } from 'react'

import {
  copyTemplate,
  fetchAssetBlob,
  fetchTemplateCatalog,
  fetchTemplateDetail,
  likeTemplate,
  me,
  unpublishTemplate,
  type TemplateDetail,
  type TemplateSummary,
} from '@/api/client'
import { FormDialog } from '@/components/FormDialog'
import { useDialogFocus } from '@/components/useDialogFocus'
import { useProjectStore } from '@/project/store'

import './MarketView.css'

/**
 * 封面：封面素材是 asset_id，要带鉴权才能读，所以走 fetchAssetBlob 拿 blob URL。
 * 没有封面（cover_asset_id 为空）就渲染占位色块，不引外部图。
 */
function CoverImage({ assetId, alt }: { assetId: string | null; alt: string }) {
  const [url, setUrl] = useState<string | null>(null)

  useEffect(() => {
    if (!assetId) {
      setUrl(null)
      return
    }
    let alive = true
    let objectUrl: string | null = null
    fetchAssetBlob(assetId)
      .then((u) => {
        objectUrl = u
        if (alive) setUrl(u)
      })
      .catch(() => {
        /* 封面加载失败就保持占位 */
      })
    return () => {
      alive = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [assetId])

  if (!url) return <div className="mv-cover mv-cover--empty" aria-hidden="true" />
  return <img className="mv-cover" src={url} alt={alt} />
}

/**
 * 模板市场：浏览别人发布的画布项目模板，复制到自己的工作区，或点赞。
 *
 * 只展示接口真实给出的元数据（封面/标题/作者/点赞/复制数/画布数），
 * 不给模板编造完成度或预览图。
 */
export default function MarketView() {
  const backToProjects = useProjectStore((s) => s.backToProjects)
  const openProject = useProjectStore((s) => s.openProject)

  const [items, setItems] = useState<TemplateSummary[]>([])
  const [total, setTotal] = useState(0)
  const [q, setQ] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [detail, setDetail] = useState<TemplateDetail | null>(null)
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
    setConfirmUnpublish(false)
    setDetail(null)
  }, [])
  const dialogFocus = useDialogFocus<HTMLDivElement>({
    onClose: closeDetail,
    open: detail !== null,
  })
  const [busyId, setBusyId] = useState<string | null>(null)
  const [likeBusy, setLikeBusy] = useState(false)
  /** 自己的账号：只有作者本人能看到「下架」（服务端还会再校验一次归属） */
  const [myAccount, setMyAccount] = useState<string | null>(null)
  const [confirmUnpublish, setConfirmUnpublish] = useState(false)
  const [unpublishing, setUnpublishing] = useState(false)

  useEffect(() => {
    let alive = true
    me()
      .then((u) => {
        if (alive) setMyAccount(u.account)
      })
      .catch(() => {
        /* 拿不到当前账号就不提供下架入口，浏览照旧 */
      })
    return () => {
      alive = false
    }
  }, [])

  const load = useCallback(async (keyword: string) => {
    setLoading(true)
    setError('')
    try {
      const page = await fetchTemplateCatalog({ q: keyword })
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
    setLikeBusy(false)
    setConfirmUnpublish(false)
    try {
      const next = await fetchTemplateDetail(id)
      if (detailSequence.current === sequence && currentDetailId.current === id) setDetail(next)
    } catch (err) {
      if (detailSequence.current === sequence && currentDetailId.current === id) {
        setFeedback({ title: '打开失败', description: err instanceof Error ? err.message : '打开失败' })
      }
    }
  }, [])

  const handleCopy = useCallback(async () => {
    if (!detail || actionBusy.current) return
    const id = detail.id
    const sequence = ++actionSequence.current
    actionBusy.current = true
    setBusyId(id)
    try {
      const copied = await copyTemplate(id)
      if (actionSequence.current === sequence && currentDetailId.current === id) {
        await openProject(copied.project_id)
      }
    } catch (err) {
      if (actionSequence.current === sequence && currentDetailId.current === id) {
        setFeedback({ title: '复制失败', description: err instanceof Error ? err.message : '复制失败' })
        setBusyId(null)
        actionBusy.current = false
      }
    }
  }, [detail, openProject])

  const handleLike = useCallback(async () => {
    if (!detail || actionBusy.current) return
    const id = detail.id
    const sequence = ++actionSequence.current
    actionBusy.current = true
    setLikeBusy(true)
    const prev = { liked: detail.liked, like_count: detail.like_count }
    setDetail({
      ...detail,
      liked: !detail.liked,
      like_count: detail.like_count + (detail.liked ? -1 : 1),
    })
    try {
      const result = await likeTemplate(id)
      if (actionSequence.current === sequence && currentDetailId.current === id) {
        setDetail((current) => (current?.id === id ? { ...current, liked: result.liked, like_count: result.like_count } : current))
      }
    } catch (err) {
      if (actionSequence.current === sequence && currentDetailId.current === id) {
        setDetail((current) => (current?.id === id ? { ...current, liked: prev.liked, like_count: prev.like_count } : current))
        setFeedback({ title: '点赞失败', description: err instanceof Error ? err.message : '点赞失败' })
      }
    } finally {
      if (actionSequence.current === sequence) {
        actionBusy.current = false
        setLikeBusy(false)
      }
    }
  }, [detail])

  /** 下架自己的模板：只在详情里、只对作者本人出现，且要二次确认 */
  const handleUnpublish = useCallback(async () => {
    if (!detail || actionBusy.current) return
    const id = detail.id
    const sequence = ++actionSequence.current
    actionBusy.current = true
    setUnpublishing(true)
    try {
      await unpublishTemplate(id)
      if (actionSequence.current === sequence) {
        setConfirmUnpublish(false)
        currentDetailId.current = null
        setDetail(null)
        await load(q)
        setFeedback({
          title: '已下架',
          description: '这个模板不再出现在市场里；已经被人复制走的副本不受影响。',
        })
      }
    } catch (err) {
      setFeedback({ title: '下架失败', description: err instanceof Error ? err.message : '下架失败' })
    } finally {
      actionBusy.current = false
      setUnpublishing(false)
    }
  }, [detail, load, q])

  const mine = myAccount !== null && detail !== null && detail.author === myAccount

  return (
    <div className="mv-shell">
      <header className="mv-head">
        <button type="button" className="mv-back" aria-label="返回项目" onClick={backToProjects}>
          ← 返回
        </button>
        <h1 className="mv-title">模板市场</h1>
        <form className="mv-search" onSubmit={search}>
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索模板名称或描述"
            aria-label="搜索模板"
          />
          <button type="submit" className="mv-btn mv-btn--quiet" disabled={loading}>
            搜索
          </button>
        </form>
      </header>

      <main className="mv-main">
        {error && (
          <div className="mv-banner" role="alert">
            <span>{error}</span>
            <button type="button" className="mv-btn mv-btn--quiet" onClick={() => void load('')}>
              重试
            </button>
          </div>
        )}

        {loading && items.length === 0 && (
          <div className="mv-state" role="status">
            <span className="mv-spinner" aria-hidden="true" />
            <span>正在读取模板…</span>
          </div>
        )}

        {!loading && !error && items.length === 0 && (
          <div className="mv-state">
            <span className="mv-state-title">还没有模板</span>
            <span>把画布项目发布成模板后，会出现在这里供大家复制。</span>
            <button type="button" className="mv-btn mv-btn--quiet" onClick={backToProjects}>
              返回全部项目
            </button>
          </div>
        )}

        {items.length > 0 && (
          <>
            <div className="mv-count">共 {total} 个模板</div>
            <ul className="mv-grid" role="list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {items.map((item) => (
                <li key={item.id} className="mv-card">
                  <button
                    type="button"
                    className="mv-card-hit"
                    aria-label={`查看模板「${item.name}」`}
                    onClick={() => void openDetail(item.id)}
                  >
                    <CoverImage assetId={item.cover_asset_id} alt={item.name} />
                    <div className="mv-card-body">
                      <div className="mv-card-name" title={item.name}>{item.name}</div>
                      <div className="mv-card-meta">
                        <span className="mv-author">{item.author}</span>
                        <span className="mv-stat">
                          <HeartIcon />
                          {item.like_count}
                        </span>
                        <span>复制 {item.copy_count}</span>
                        <span>{item.canvas_count} 画布</span>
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
        <div {...dialogFocus} className="mv-modal" role="dialog" aria-modal="true" aria-label={detail.name}>
          <div className="mv-modal-card">
            <div className="mv-modal-head">
              <CoverImage assetId={detail.cover_asset_id} alt={detail.name} />
              <div className="mv-modal-title">
                <h2>{detail.name}</h2>
                <div className="mv-modal-meta">
                  <span>{detail.author}</span>
                  <span className="mv-stat">
                    <HeartIcon />
                    {detail.like_count}
                  </span>
                  <span>复制 {detail.copy_count}</span>
                  <span>{detail.canvas_count} 画布</span>
                </div>
              </div>
            </div>
            {detail.description && <p className="mv-modal-desc">{detail.description}</p>}
            <div className="mv-modal-actions">
              <button
                type="button"
                className="mv-btn mv-btn--quiet"
                onClick={() => void handleLike()}
                disabled={likeBusy}
                aria-pressed={detail.liked}
              >
                {detail.liked ? '已点赞' : '点赞'}
              </button>
              <button
                type="button"
                className="mv-btn mv-btn--primary"
                onClick={() => void handleCopy()}
                disabled={busyId === detail.id}
                aria-busy={busyId === detail.id}
              >
                {busyId === detail.id ? '正在复制…' : '复制到我的工作区'}
              </button>
              {mine && !confirmUnpublish && (
                <button
                  type="button"
                  className="mv-btn mv-btn--quiet"
                  data-testid="unpublish-start"
                  onClick={() => setConfirmUnpublish(true)}
                >
                  下架
                </button>
              )}
              {mine && confirmUnpublish && (
                <>
                  <button
                    type="button"
                    className="mv-btn mv-btn--quiet"
                    data-testid="unpublish-confirm"
                    disabled={unpublishing}
                    onClick={() => void handleUnpublish()}
                  >
                    {unpublishing ? '下架中…' : '确认下架'}
                  </button>
                  <button
                    type="button"
                    className="mv-btn mv-btn--quiet"
                    onClick={() => setConfirmUnpublish(false)}
                  >
                    取消
                  </button>
                </>
              )}
              {!confirmUnpublish && (
                <button type="button" className="mv-btn mv-btn--quiet" onClick={closeDetail}>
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

function HeartIcon() {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 20s-7-4.3-7-9a4 4 0 017-2.6A4 4 0 0119 11c0 4.7-7 9-7 9z" />
    </svg>
  )
}
