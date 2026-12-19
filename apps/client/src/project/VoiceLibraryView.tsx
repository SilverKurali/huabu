import { useCallback, useEffect, useState } from 'react'

import {
  fetchVoiceFavorites,
  unfavoriteVoice,
  type VoiceFavoriteItem,
} from '@/api/client'
import { FormDialog } from '@/components/FormDialog'
import { useProjectStore } from '@/project/store'

import './VoiceLibraryView.css'

/** 音色库：我收藏的音色，跨项目复用。 */
export default function VoiceLibraryView() {
  const backToProjects = useProjectStore((s) => s.backToProjects)

  const [items, setItems] = useState<VoiceFavoriteItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setItems(await fetchVoiceFavorites())
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const remove = async (voiceId: string) => {
    setBusyId(voiceId)
    try {
      await unfavoriteVoice(voiceId)
      await load()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '取消收藏失败')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="vl-shell">
      <header className="vl-head">
        <button type="button" className="vl-back" aria-label="返回项目" onClick={backToProjects}>
          ← 返回
        </button>
        <h1 className="vl-title">音色库</h1>
      </header>

      <main className="vl-main">
        {error && (
          <div className="vl-banner" role="alert">
            <span>{error}</span>
            <button type="button" className="vl-btn vl-btn--quiet" onClick={() => void load()}>
              重试
            </button>
          </div>
        )}

        {loading && items.length === 0 && <div className="vl-state">正在读取收藏音色…</div>}
        {!loading && !error && items.length === 0 && (
          <div className="vl-state">
            <div className="vl-state-title">还没有收藏音色</div>
            <span>在角色卡的音色选择里点「收藏」，就能在这里跨项目复用。</span>
            <button type="button" className="vl-btn vl-btn--quiet" onClick={backToProjects}>
              返回全部项目
            </button>
          </div>
        )}

        <ul className="vl-list" role="list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {items.map((item) => (
            <li key={item.voice_id} className="vl-row">
              <div className="vl-row-body">
                <span className="vl-row-name">{item.voice_label || item.voice_id}</span>
                <span className="vl-row-id">{item.voice_id}</span>
              </div>
              <button
                type="button"
                className="vl-btn vl-btn--quiet"
                onClick={() => void remove(item.voice_id)}
                disabled={busyId === item.voice_id}
              >
                {busyId === item.voice_id ? '取消中…' : '取消收藏'}
              </button>
            </li>
          ))}
        </ul>
      </main>
      {actionError !== null && (
        <FormDialog
          mode="alert"
          title="取消收藏失败"
          description={actionError}
          onClose={() => setActionError(null)}
        />
      )}
    </div>
  )
}
