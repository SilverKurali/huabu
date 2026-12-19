import { useCallback, useEffect, useRef, useState } from 'react'

import {
  enterEvent,
  fetchEvent,
  fetchEventEntries,
  fetchEvents,
  type EventEntry,
  type EventItem,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { FormDialog } from '@/components/FormDialog'
import { Select } from '@/components/Select'
import { useDialogFocus } from '@/components/useDialogFocus'

import './EventsView.css'

const STATUS_LABEL: Record<string, string> = {
  ongoing: '进行中',
  upcoming: '未开始',
  ended: '已结束',
}

function timeLabel(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString()
}

/** 活动 / 比赛：浏览、详情、投稿（选自己的项目）。 */
export default function EventsView() {
  const backToProjects = useProjectStore((s) => s.backToProjects)
  const projects = useProjectStore((s) => s.projects)

  const [items, setItems] = useState<EventItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<EventItem | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const detailSequence = useRef(0)
  const actionSequence = useRef(0)
  const currentDetailId = useRef<string | null>(null)
  const actionBusy = useRef(false)
  const closeDetail = useCallback(() => {
    if (actionBusy.current) return
    detailSequence.current += 1
    actionSequence.current += 1
    currentDetailId.current = null
    setSelected(null)
  }, [])
  const dialogFocus = useDialogFocus<HTMLDivElement>({
    onClose: closeDetail,
    open: selected !== null,
  })
  const [entries, setEntries] = useState<EventEntry[]>([])
  const [projectId, setProjectId] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setItems(await fetchEvents())
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const openDetail = useCallback(async (item: EventItem) => {
    const id = item.id
    const sequence = ++detailSequence.current
    actionSequence.current += 1
    actionBusy.current = false
    currentDetailId.current = id
    setSelected(item)
    setEntries([])
    setProjectId('')
    setBusy(false)
    try {
      const [detail, list] = await Promise.all([fetchEvent(id), fetchEventEntries(id)])
      if (detailSequence.current !== sequence || currentDetailId.current !== id) return
      setSelected(detail)
      setEntries(list)
    } catch (err) {
      if (detailSequence.current === sequence && currentDetailId.current === id) {
        setError(err instanceof Error ? err.message : '详情加载失败')
      }
    }
  }, [])

  const submit = async () => {
    if (!selected || !projectId || actionBusy.current) return
    const id = selected.id
    const sequence = ++actionSequence.current
    actionBusy.current = true
    setBusy(true)
    try {
      await enterEvent(id, projectId)
      if (actionSequence.current !== sequence || currentDetailId.current !== id) return
      const [list, updated] = await Promise.all([fetchEventEntries(id), fetchEvent(id)])
      if (actionSequence.current !== sequence || currentDetailId.current !== id) return
      setProjectId('')
      setEntries(list)
      setSelected(updated)
    } catch (err) {
      if (actionSequence.current === sequence && currentDetailId.current === id) {
        setFeedback(err instanceof Error ? err.message : '投稿失败')
      }
    } finally {
      if (actionSequence.current === sequence) {
        actionBusy.current = false
        setBusy(false)
      }
    }
  }

  return (
    <div className="ev-shell events-page">
      <header className="ev-head">
        <button type="button" className="ev-back" aria-label="返回项目" onClick={backToProjects}>
          ← 返回
        </button>
        <h1 className="ev-title">活动 / 比赛</h1>
      </header>

      <main className="ev-main">
        {error && (
          <div className="ev-banner" role="alert">
            <span>{error}</span>
            <button type="button" className="ev-btn ev-btn--quiet" onClick={() => void load()}>
              重试
            </button>
          </div>
        )}

        {loading && items.length === 0 && <div className="ev-state">正在读取活动…</div>}
        {!loading && !error && items.length === 0 && (
          <div className="ev-state">
            <span className="ev-state-title">暂时没有活动</span>
            <span>新的创作活动上线后会在这里公布，你可以先回到工作台继续创作。</span>
            <button type="button" className="ev-btn ev-btn--quiet" onClick={backToProjects}>
              返回全部项目
            </button>
          </div>
        )}

        <ul className="ev-list" role="list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {items.map((item) => (
            <li key={item.id} className="ev-card">
              <button type="button" className="ev-card-main" onClick={() => void openDetail(item)}>
                <span className="ev-card-name">{item.name}</span>
                <span className={`ev-badge ev-badge--${item.status}`}>{STATUS_LABEL[item.status] ?? item.status}</span>
                <span className="ev-card-desc">{item.description}</span>
                <span className="ev-card-meta">
                  {timeLabel(item.start_at)} 起 · {item.entry_count} 个投稿
                </span>
              </button>
            </li>
          ))}
        </ul>
      </main>

      {selected && (
        <div {...dialogFocus} className="ev-modal" role="dialog" aria-modal="true" aria-label={selected.name}>
          <div className="ev-detail">
            <h2 className="ev-detail-title">{selected.name}</h2>
            <span className={`ev-badge ev-badge--${selected.status}`}>{STATUS_LABEL[selected.status] ?? selected.status}</span>
            <p className="ev-detail-desc">{selected.description}</p>
            <p className="ev-detail-meta">
              {timeLabel(selected.start_at)} — {timeLabel(selected.end_at)} · {selected.entry_count} 个投稿
            </p>

            {selected.status !== 'ended' && (
              <div className="ev-enter">
                <Select
                  className="ev-select"
                  ariaLabel="选择要投稿的项目"
                  value={projectId}
                  onChange={setProjectId}
                  options={[
                    { value: '', label: '选择要投稿的项目…' },
                    ...projects.map((p) => ({ value: p.id, label: p.name })),
                  ]}
                />
                <button
                  type="button"
                  className="ev-btn ev-btn--primary"
                  onClick={() => void submit()}
                  disabled={busy || !projectId}
                >
                  {busy ? '投稿中…' : '投稿'}
                </button>
              </div>
            )}

            <div className="ev-entries">
              <div className="ev-entries-title">投稿作品（{entries.length}）</div>
              {entries.length === 0 ? (
                <div className="ev-entries-empty">还没有人投稿。</div>
              ) : (
                <ul role="list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                  {entries.map((entry) => (
                    <li key={entry.id} className="ev-entry">
                      <span className="ev-entry-name">{entry.project_name}</span>
                      <span className="ev-entry-author">by {entry.author}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="ev-detail-actions">
              <button type="button" className="ev-btn ev-btn--quiet" onClick={closeDetail}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
      {feedback !== null && (
        <FormDialog
          mode="alert"
          title="投稿失败"
          description={feedback}
          onClose={() => setFeedback(null)}
        />
      )}
    </div>
  )
}
