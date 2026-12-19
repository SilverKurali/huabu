import { useCallback, useEffect, useRef, useState } from 'react'

import { useDialogFocus } from '@/components/useDialogFocus'

import {
  addCollaborator,
  listCollaborators,
  removeCollaborator,
  type Collaborator,
} from '@/api/client'

import './ProjectsView.css'

/** 项目协作者管理弹窗：owner 邀请他人协作编辑画布。 */
export default function CollaboratorDialog({
  projectId,
  projectName,
  onClose,
}: {
  projectId: string
  projectName: string
  onClose: () => void
}) {
  const [items, setItems] = useState<Collaborator[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [account, setAccount] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const busyRef = useRef(false)
  const accountRef = useRef<HTMLInputElement>(null)
  const requestClose = useCallback(() => {
    if (!busyRef.current) onClose()
  }, [onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: requestClose, initialFocusRef: accountRef })

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setItems(await listCollaborators(projectId))
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    void load()
  }, [load])

  const add = async () => {
    const trimmed = account.trim()
    if (!trimmed || busyRef.current) return
    busyRef.current = true
    try {
      await addCollaborator(projectId, trimmed)
      setAccount('')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '添加失败')
    } finally {
      busyRef.current = false
    }
  }

  const remove = async (userId: string) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusyId(userId)
    try {
      await removeCollaborator(projectId, userId)
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '移除失败')
    } finally {
      busyRef.current = false
      setBusyId(null)
    }
  }

  return (
    <div {...dialogFocus} className="pw-modal" role="dialog" aria-modal="true" aria-label="协作者管理">
      <div className="pw-dialog">
        <h2 className="pw-dialog-title">协作「{projectName}」</h2>
        <p className="pw-dialog-sub">输入对方账号邀请协作编辑；协作者可打开并编辑画布，但不能删除/分享项目。</p>

        <div className="pw-key-create">
          <input
            ref={accountRef}
            className="pw-input"
            value={account}
            placeholder="对方账号"
            aria-label="对方账号"
            onChange={(e) => setAccount(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void add()
            }}
          />
          <button type="button" className="pw-open" onClick={() => void add()} disabled={!account.trim()}>
            添加
          </button>
        </div>

        {error && <div className="pw-error">{error}</div>}
        {loading && items.length === 0 && <div className="pw-state">正在读取…</div>}
        {!loading && !error && items.length === 0 && <div className="pw-state">还没有协作者。</div>}

        <ul className="pw-key-list" role="list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {items.map((item) => (
            <li key={item.user_id} className="pw-key-row">
              <div className="pw-key-row-body">
                <span className="pw-key-name">{item.account}</span>
              </div>
              <button
                type="button"
                className="pw-delete"
                onClick={() => void remove(item.user_id)}
                disabled={busyId === item.user_id}
              >
                {busyId === item.user_id ? '移除中…' : '移除'}
              </button>
            </li>
          ))}
        </ul>

        <div className="pw-dialog-actions">
          <button type="button" className="pw-open" onClick={requestClose} disabled={busyId !== null}>
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
