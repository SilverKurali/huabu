import { useCallback, useEffect, useState } from 'react'

import { fetchExplore, shareAssetUrl, type ExploreItem } from '@/api/client'
import { useProjectStore } from '@/project/store'

import './ExploreView.css'

/**
 * 封面：有封面素材就展示公开素材 URL，没有（cover_asset_id 为空）就渲染占位色块。
 * 公开分享页的素材走公开端点，`<img>` 不需要带鉴权头。
 */
function CoverImage({ token, assetId, alt }: { token: string; assetId: string | null; alt: string }) {
  if (!assetId) return <div className="ev-cover ev-cover--empty" aria-hidden="true" />
  return <img className="ev-cover" src={shareAssetUrl(token, assetId)} alt={alt} />
}

/**
 * 作品广场：聚合所有「已分享」的项目，按热度/最新排序、按名称搜索，
 * 点卡片跳到公开分享页（#/share/{token}）。
 *
 * 只展示接口真实给出的元数据（封面/名称/作者/三计数），
 * 不给作品编造完成度或预览图。
 */
export default function ExploreView() {
  const backToProjects = useProjectStore((s) => s.backToProjects)

  const [items, setItems] = useState<ExploreItem[]>([])
  const [total, setTotal] = useState(0)
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<'latest' | 'hot'>('hot')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async (keyword: string, nextSort: 'latest' | 'hot') => {
    setLoading(true)
    setError('')
    try {
      const page = await fetchExplore({ q: keyword, sort: nextSort })
      setItems(page.items)
      setTotal(page.total)
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load('', 'hot')
  }, [load])

  const search = (e: { preventDefault: () => void }) => {
    e.preventDefault()
    void load(q.trim(), sort)
  }

  const switchSort = (nextSort: 'latest' | 'hot') => {
    if (nextSort === sort) return
    setSort(nextSort)
    void load(q.trim(), nextSort)
  }

  return (
    <div className="ev-shell">
      <header className="ev-head">
        <button type="button" className="ev-back" aria-label="返回项目" onClick={backToProjects}>
          ← 返回
        </button>
        <h1 className="ev-title">广场</h1>
        <div className="ev-sort" role="group" aria-label="排序方式">
          <button
            type="button"
            className={sort === 'hot' ? 'ev-sort-btn ev-sort-btn--active' : 'ev-sort-btn'}
            onClick={() => switchSort('hot')}
            aria-pressed={sort === 'hot'}
          >
            最热
          </button>
          <button
            type="button"
            className={sort === 'latest' ? 'ev-sort-btn ev-sort-btn--active' : 'ev-sort-btn'}
            onClick={() => switchSort('latest')}
            aria-pressed={sort === 'latest'}
          >
            最新
          </button>
        </div>
        <form className="ev-search" onSubmit={search}>
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索作品名称"
            aria-label="搜索作品"
          />
          <button type="submit" className="ev-btn ev-btn--quiet" disabled={loading}>
            搜索
          </button>
        </form>
      </header>

      <main className="ev-main">
        {error && (
          <div className="ev-banner" role="alert">
            <span>{error}</span>
            <button type="button" className="ev-btn ev-btn--quiet" onClick={() => void load('', sort)}>
              重试
            </button>
          </div>
        )}

        {loading && items.length === 0 && (
          <div className="ev-state" role="status">
            <span className="ev-spinner" aria-hidden="true" />
            <span>正在读取广场…</span>
          </div>
        )}

        {!loading && !error && items.length === 0 && (
          <div className="ev-state">
            <span className="ev-state-title">广场还没有作品</span>
            <span>把项目分享出来，就会出现在这里供大家观看。</span>
            <button type="button" className="ev-btn ev-btn--quiet" onClick={backToProjects}>
              返回全部项目
            </button>
          </div>
        )}

        {items.length > 0 && (
          <>
            <div className="ev-count">共 {total} 个作品</div>
            <ul className="ev-grid" role="list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {items.map((item) => (
                <li key={item.share_token} className="ev-card">
                  <button
                    type="button"
                    className="ev-card-hit"
                    aria-label={`查看作品「${item.project_name}」`}
                    onClick={() => {
                      window.location.hash = `#/share/${item.share_token}`
                    }}
                  >
                    <CoverImage token={item.share_token} assetId={item.cover_asset_id} alt={item.project_name} />
                    <div className="ev-card-body">
                      <div className="ev-card-name" title={item.project_name}>{item.project_name}</div>
                      <div className="ev-card-meta">
                        <span className="ev-author">{item.author}</span>
                        <span className="ev-stat">
                          <LikeIcon />
                          {item.like_count}
                        </span>
                        <span className="ev-stat">
                          <FavoriteIcon />
                          {item.favorite_count}
                        </span>
                        <span className="ev-stat">
                          <CommentIcon />
                          {item.comment_count}
                        </span>
                      </div>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </main>
    </div>
  )
}

const iconProps = {
  width: 14,
  height: 14,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
}

function LikeIcon() {
  return (
    <svg {...iconProps}>
      <path d="M12 20s-7-4.3-7-9a4 4 0 017-2.6A4 4 0 0119 11c0 4.7-7 9-7 9z" />
    </svg>
  )
}

function FavoriteIcon() {
  return (
    <svg {...iconProps}>
      <path d="M6 4h10a2 2 0 012 2v14l-7-4-7 4V6a2 2 0 012-2z" />
    </svg>
  )
}

function CommentIcon() {
  return (
    <svg {...iconProps}>
      <path d="M4 6a2 2 0 012-2h12a2 2 0 012 2v8a2 2 0 01-2 2H9l-5 4z" />
    </svg>
  )
}
