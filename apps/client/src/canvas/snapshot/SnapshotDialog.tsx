import { useCallback, useEffect, useRef, useState } from 'react'

import {
  listSnapshots,
  restoreSnapshot,
  saveSnapshot,
  type SnapshotOut,
} from '@/api/client'
import { FormDialog } from '@/components/FormDialog'
import { isDialogFocusAlive, isDialogFocusCurrent, useDialogFocus } from '@/components/useDialogFocus'
import { useCanvasStore } from '@/store/canvas'

import './SnapshotDialog.css'

function timeLabel(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString()
}

/**
 * 画布快照（版本）：手动「保存当前版本」，随时可回滚到某个版本。
 */
export default function SnapshotDialog({ onClose }: { onClose: () => void }) {
  const canvasId = useCanvasStore((s) => s.canvasId)

  const [items, setItems] = useState<SnapshotOut[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [restoreTarget, setRestoreTarget] = useState<SnapshotOut | null>(null)
  const restoredRef = useRef<Awaited<ReturnType<typeof restoreSnapshot>> | null>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const requestClose = useCallback(() => {
    if (!busyRef.current) onClose()
  }, [onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: requestClose, initialFocusRef: nameRef })

  const load = useCallback(async () => {
    if (!canvasId) return
    setLoading(true)
    setError('')
    try {
      setItems(await listSnapshots(canvasId))
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [canvasId])

  useEffect(() => {
    void load()
  }, [load])

  const handleSave = async () => {
    if (!canvasId || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      await saveSnapshot(canvasId, name.trim())
      setName('')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败')
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const handleRestore = (item: SnapshotOut) => {
    if (!canvasId || busyRef.current) return
    setRestoreTarget(item)
  }

  const confirmRestore = async () => {
    if (!canvasId || !restoreTarget || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      restoredRef.current = await restoreSnapshot(canvasId, restoreTarget.id)
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  useEffect(() => {
    if (restoreTarget || !restoredRef.current) return
    const restored = restoredRef.current
    restoredRef.current = null
    if (!isDialogFocusAlive(dialogFocus.ref)) return
    useCanvasStore.getState().loadFromServer(restored)
    if (isDialogFocusCurrent(dialogFocus.ref)) onClose()
  }, [restoreTarget, onClose, dialogFocus.ref])

  return (
    <>
    <div
      {...dialogFocus}
      className="sn-modal"
      role="dialog"
      aria-modal="true"
      aria-label="画布版本"
      onClick={(event) => {
        if (event.target === event.currentTarget && !restoreTarget) requestClose()
      }}
    >
      <div className="sn-card">
        <div className="sn-head">
          <h2 className="sn-title">画布版本</h2>
          <p className="sn-sub">改到关键节点就存一版，随时可以回到任意历史快照。</p>
        </div>

        <div className="sn-save">
          <input
            ref={nameRef}
            className="sn-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleSave()
              }
            }}
            placeholder="版本备注（可选），例如：初稿 / 定稿"
            maxLength={64}
            aria-label="版本备注"
          />
          <button type="button" className="sn-btn sn-btn--primary" onClick={() => void handleSave()} disabled={busy}>
            {busy ? '保存中…' : '保存当前版本'}
          </button>
        </div>

        {error && <div className="sn-error" role="alert">{error}</div>}

        {loading && items.length === 0 && (
          <div className="sn-state" role="status">正在读取版本…</div>
        )}

        {!loading && !error && items.length === 0 && (
          <div className="sn-state">还没有保存过版本。改到满意状态后点「保存当前版本」。</div>
        )}

        {items.length > 0 && (
          <ul className="sn-list" role="list">
            {items.map((item) => (
              <li key={item.id} className="sn-row">
                <div className="sn-row-body">
                  <span className="sn-row-name">{item.name || '未命名版本'}</span>
                  <span className="sn-row-time">{timeLabel(item.created_at)}</span>
                </div>
                <button
                  type="button"
                  className="sn-btn sn-btn--quiet"
                  onClick={() => void handleRestore(item)}
                  disabled={busy}
                >
                  回滚
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="sn-actions">
          <button type="button" className="sn-btn sn-btn--quiet" onClick={requestClose} disabled={busy}>
            关闭
          </button>
        </div>
      </div>
    </div>
    {restoreTarget && (
      <FormDialog
        mode="confirm"
        title="回滚画布版本"
        description={`回滚到「${restoreTarget.name || '未命名版本'}」？当前未保存的修改会被覆盖。`}
        confirmLabel="确认回滚"
        busyLabel="回滚中…"
        errorFallback="回滚失败"
        onSubmit={confirmRestore}
        onClose={() => setRestoreTarget(null)}
      />
    )}
    </>
  )
}
