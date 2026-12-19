import { useEffect, useState } from 'react'

import {
  favoriteSharedProject,
  fetchShareComments,
  fetchShareMe,
  fetchShareProject,
  likeSharedProject,
  postShareComment,
  reportProject,
  shareAssetUrl,
  type ShareComment,
  type ShareProject,
} from '@/api/client'
import { FormDialog } from '@/components/FormDialog'

import './ShareView.css'

function isLoggedIn(): boolean {
  return Boolean(localStorage.getItem('huabu_token'))
}

/**
 * 公开分享页：通过分享 token 查看项目各集成片产物，并互动（评论/点赞/收藏）。
 *
 * 看公开、写需登录：匿名可看评论与计数；评论/点赞/收藏需要登录。
 */
export default function ShareView({ token }: { token: string }) {
  const [project, setProject] = useState<ShareProject | null>(null)
  const [comments, setComments] = useState<ShareComment[]>([])
  const [commentsError, setCommentsError] = useState(false)
  const [error, setError] = useState('')
  const [liked, setLiked] = useState(false)
  const [favorited, setFavorited] = useState(false)
  const [likeCount, setLikeCount] = useState(0)
  const [favoriteCount, setFavoriteCount] = useState(0)
  const [commentText, setCommentText] = useState('')
  const [replyTo, setReplyTo] = useState<ShareComment | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [reportOpen, setReportOpen] = useState(false)

  const loggedIn = isLoggedIn()

  useEffect(() => {
    let alive = true
    fetchShareProject(token)
      .then((data) => {
        if (!alive) return
        setProject(data)
        setLikeCount(data.like_count)
        setFavoriteCount(data.favorite_count)
      })
      .catch(() => {
        if (alive) setError('分享不存在或已失效')
      })
    setCommentsError(false)
    fetchShareComments(token)
      .then((data) => {
        if (alive) {
          setComments(data)
          setCommentsError(false)
        }
      })
      .catch(() => {
        if (alive) setCommentsError(true)
      })
    if (loggedIn) {
      fetchShareMe(token)
        .then((data) => {
          if (alive) {
            setLiked(data.liked)
            setFavorited(data.favorited)
          }
        })
        .catch(() => {
          /* 互动状态加载失败不阻塞 */
        })
    }
    return () => {
      alive = false
    }
  }, [token, loggedIn])

  const goLogin = () => {
    window.location.hash = ''
  }

  const reloadComments = async () => {
    setCommentsError(false)
    try {
      const data = await fetchShareComments(token)
      setComments(data)
    } catch {
      setCommentsError(true)
    }
  }

  const handleLike = async () => {
    if (!loggedIn) return
    setBusy(true)
    try {
      const result = await likeSharedProject(token)
      setLiked(result.liked)
      setLikeCount(result.like_count)
    } catch {
      setNotice('点赞失败')
    } finally {
      setBusy(false)
    }
  }

  const handleFavorite = async () => {
    if (!loggedIn) return
    setBusy(true)
    try {
      const result = await favoriteSharedProject(token)
      setFavorited(result.favorited)
      setFavoriteCount(result.favorite_count)
    } catch {
      setNotice('收藏失败')
    } finally {
      setBusy(false)
    }
  }

  const handleReport = () => {
    if (!loggedIn || !project) return
    setReportOpen(true)
  }

  const submitReport = async (reason: string) => {
    if (!project) return
    setBusy(true)
    try {
      await reportProject(project.project_id, reason.trim())
      setNotice('已提交举报，我们会尽快处理')
    } finally {
      setBusy(false)
    }
  }

  const handleComment = async () => {
    if (!loggedIn) return
    const text = commentText.trim()
    if (!text) return
    setBusy(true)
    try {
      const comment = await postShareComment(token, text, replyTo?.id)
      setComments((prev) => [...prev, comment])
      setCommentText('')
      setReplyTo(null)
    } catch (err) {
      setNotice(err instanceof Error ? err.message : '评论失败')
    } finally {
      setBusy(false)
    }
  }

  if (error) {
    return (
      <div className="sv-shell">
        <div className="sv-state">
          <span className="sv-state-title">{error}</span>
          <p className="sv-state-desc">该分享链接可能已被作者撤销或已过期，你可以返回首页继续使用。</p>
          <button type="button" className="sv-btn sv-btn--primary" onClick={goLogin}>
            {loggedIn ? '返回工作台' : '返回登录'}
          </button>
        </div>
      </div>
    )
  }

  if (!project) {
    return (
      <div className="sv-shell">
        <div className="sv-state">
          <span className="sv-spinner" aria-hidden="true" />
          <span>正在加载…</span>
        </div>
      </div>
    )
  }

  const topLevel = comments.filter((c) => c.parent_id === null)
  const repliesOf = (id: string) => comments.filter((c) => c.parent_id === id)

  return (
    <div className="sv-shell">
      <header className="sv-head">
        <h1 className="sv-title">{project.project_name}</h1>
        <div className="sv-actions">
          <button type="button" className="sv-btn" onClick={() => void handleLike()} disabled={busy || !loggedIn}>
            {liked ? '已赞' : '点赞'} {likeCount}
          </button>
          <button type="button" className="sv-btn" onClick={() => void handleFavorite()} disabled={busy || !loggedIn}>
            {favorited ? '已收藏' : '收藏'} {favoriteCount}
          </button>
          <button type="button" className="sv-btn" onClick={() => void handleReport()} disabled={busy || !loggedIn}>
            举报
          </button>
        </div>
        {!loggedIn && (
          <button type="button" className="sv-login" onClick={goLogin}>
            登录后可评论、点赞、收藏
          </button>
        )}
      </header>

      <main className="sv-main">
        {project.canvases.map((canvas) => (
          <section key={canvas.canvas_id} className="sv-canvas">
            <h2 className="sv-canvas-name">{canvas.name}</h2>
            {canvas.items.length === 0 ? (
              <p className="sv-empty">这一集还没有成片</p>
            ) : (
              <div className="sv-grid">
                {canvas.items.map((item) => (
                  <div key={item.node_id} className="sv-item">
                    <div className="sv-item-title" title={item.title}>{item.title}</div>
                    {item.kind === 'image' && (
                      <img
                        className="sv-media"
                        src={shareAssetUrl(token, item.asset_id)}
                        alt={item.title}
                      />
                    )}
                    {item.kind === 'video' && (
                      <video
                        className="sv-media"
                        src={shareAssetUrl(token, item.asset_id)}
                        controls
                      />
                    )}
                    {item.kind === 'audio' && (
                      <audio
                        className="sv-audio"
                        src={shareAssetUrl(token, item.asset_id)}
                        controls
                      />
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        ))}

        <section className="sv-comments">
          <h2 className="sv-comments-title">评论 {comments.length}</h2>

          {notice && <div className="sv-notice" role="alert">{notice}</div>}

          {loggedIn && (
            <div className="sv-compose">
              {replyTo && (
                <div className="sv-replying">
                  回复 @{replyTo.author}
                  <button type="button" className="sv-cancel" onClick={() => setReplyTo(null)}>
                    取消
                  </button>
                </div>
              )}
              <textarea
                className="sv-compose-input"
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                placeholder={replyTo ? '写下回复…' : '写下评论…'}
                rows={2}
                maxLength={500}
                aria-label="评论内容"
              />
              <button
                type="button"
                className="sv-btn sv-btn--primary"
                onClick={() => void handleComment()}
                disabled={busy || !commentText.trim()}
              >
                发表
              </button>
            </div>
          )}

          {commentsError ? (
            <div className="sv-comments-error" role="alert">
              <span>评论加载失败，请稍后重试</span>
              <button type="button" className="sv-btn" onClick={() => void reloadComments()}>
                重试
              </button>
            </div>
          ) : topLevel.length === 0 ? (
            <p className="sv-empty">还没有评论</p>
          ) : (
            <ul className="sv-comment-list" role="list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {topLevel.map((c) => (
                <li key={c.id} className="sv-comment">
                  <div className="sv-comment-head">
                    <span className="sv-comment-author">{c.author}</span>
                    <span className="sv-comment-time">{new Date(c.created_at).toLocaleString()}</span>
                    {loggedIn && (
                      <button type="button" className="sv-reply" onClick={() => setReplyTo(c)}>
                        回复
                      </button>
                    )}
                  </div>
                  <p className="sv-comment-content">{c.content}</p>
                  {repliesOf(c.id).length > 0 && (
                    <ul className="sv-replies" role="list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                      {repliesOf(c.id).map((r) => (
                        <li key={r.id} className="sv-reply-item">
                          <div className="sv-comment-head">
                            <span className="sv-comment-author">{r.author}</span>
                            <span className="sv-comment-time">{new Date(r.created_at).toLocaleString()}</span>
                          </div>
                          <p className="sv-comment-content">{r.content}</p>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </main>
      {reportOpen && (
        <FormDialog
          mode="text"
          title="举报项目"
          description="举报原因（内容不当 / 侵权 / 其它）"
          label="举报原因"
          confirmLabel="提交举报"
          busyLabel="提交中…"
          errorFallback="举报失败"
          validate={(value) => value.trim() ? null : '请填写举报原因'}
          onSubmit={submitReport}
          onClose={() => setReportOpen(false)}
        />
      )}
    </div>
  )
}
