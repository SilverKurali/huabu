import { useCallback, useEffect, useState } from 'react'

import {
  fetchRecycle,
  restoreCanvas,
  restoreProject,
  type RecycleCanvas,
  type RecycleList,
  type RecycleProject,
} from '@/api/client'
import { FormDialog } from '@/components/FormDialog'
import { useProjectStore } from '@/project/store'

import './RecycleView.css'

function timeLabel(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString()
}

/**
 * 回收站：软删的项目与独立软删的画布，一键恢复。
 *
 * 只展示接口真实给出的信息；恢复成功后刷新列表，不做彻底删除。
 */
export default function RecycleView() {
  const backToProjects = useProjectStore((s) => s.backToProjects)

  const [data, setData] = useState<RecycleList>({ projects: [], canvases: [] })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [restoredNotice, setRestoredNotice] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setData(await fetchRecycle())
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const handleRestoreProject = useCallback(async (item: RecycleProject) => {
    setBusyId(item.id)
    setRestoredNotice('')
    try {
      await restoreProject(item.id)
      await load()
      setRestoredNotice(`已恢复项目「${item.name}」，可返回全部项目查看。`)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '恢复失败')
    } finally {
      setBusyId(null)
    }
  }, [load])

  const handleRestoreCanvas = useCallback(async (item: RecycleCanvas) => {
    setBusyId(item.id)
    setRestoredNotice('')
    try {
      await restoreCanvas(item.id)
      await load()
      setRestoredNotice(`已恢复画布「${item.name}」，可返回项目继续编辑。`)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '恢复失败')
    } finally {
      setBusyId(null)
    }
  }, [load])

  const empty = data.projects.length === 0 && data.canvases.length === 0

  return (
    <div className="rv-shell">
      <header className="rv-head">
        <button type="button" className="rv-back" aria-label="返回项目" onClick={backToProjects}>
          ← 返回
        </button>
        <h1 className="rv-title">回收站</h1>
      </header>

      <main className="rv-main">
        {restoredNotice && (
          <div className="rv-banner rv-banner--success" role="status">
            <span>{restoredNotice}</span>
            <div className="rv-banner-actions">
              <button type="button" className="rv-btn rv-btn--quiet" onClick={backToProjects}>
                返回全部项目
              </button>
              <button type="button" className="rv-btn rv-btn--quiet" onClick={() => setRestoredNotice('')}>
                知道了
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="rv-banner" role="alert">
            <span>{error}</span>
            <button type="button" className="rv-btn rv-btn--quiet" onClick={() => void load()}>
              重试
            </button>
          </div>
        )}

        {loading && empty && (
          <div className="rv-state" role="status">
            <span className="rv-spinner" aria-hidden="true" />
            <span>正在读取回收站…</span>
          </div>
        )}

        {!loading && !error && empty && (
          <div className="rv-state">
            <span className="rv-state-title">回收站是空的</span>
            <span>删除的项目和画布会出现在这里，可以恢复。</span>
            <button type="button" className="rv-btn rv-btn--quiet" onClick={backToProjects}>
              返回全部项目
            </button>
          </div>
        )}

        {data.projects.length > 0 && (
          <section className="rv-section">
            <h2 className="rv-section-title">项目</h2>
            <ul className="rv-list" role="list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {data.projects.map((item) => (
                <li key={item.id} className="rv-row">
                  <div className="rv-row-body">
                    <span className="rv-row-name">{item.name}</span>
                    <span className="rv-row-time">删除于 {timeLabel(item.deleted_at)}</span>
                  </div>
                  <button
                    type="button"
                    className="rv-btn rv-btn--primary"
                    onClick={() => void handleRestoreProject(item)}
                    disabled={busyId === item.id}
                  >
                    {busyId === item.id ? '恢复中…' : '恢复'}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {data.canvases.length > 0 && (
          <section className="rv-section">
            <h2 className="rv-section-title">画布</h2>
            <ul className="rv-list" role="list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {data.canvases.map((item) => (
                <li key={item.id} className="rv-row">
                  <div className="rv-row-body">
                    <span className="rv-row-name">{item.name}</span>
                    <span className="rv-row-time">删除于 {timeLabel(item.deleted_at)}</span>
                  </div>
                  <button
                    type="button"
                    className="rv-btn rv-btn--primary"
                    onClick={() => void handleRestoreCanvas(item)}
                    disabled={busyId === item.id}
                  >
                    {busyId === item.id ? '恢复中…' : '恢复'}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </main>
      {actionError !== null && (
        <FormDialog
          mode="alert"
          title="恢复失败"
          description={actionError}
          onClose={() => setActionError(null)}
        />
      )}
    </div>
  )
}
