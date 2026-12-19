import { useCallback, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { isDialogFocusCurrent, useDialogFocus } from '@/components/useDialogFocus'

import { saveAudioSeparate } from './audioSeparate'

import '../image-edit/ImageEditDialog.css'

/** 人声分离弹窗：结果预览 → 服务端分离 → 保存为人声/伴奏/音效音频节点。 */
export function AudioSeparateDialog({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const savingRef = useRef(false)
  const requestClose = useCallback(() => {
    if (!savingRef.current) onClose()
  }, [onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: requestClose })

  const confirm = async () => {
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setNotice('')
    try {
      const result = await saveAudioSeparate(nodeId)
      if (result.ok) {
        if (isDialogFocusCurrent(dialogFocus.ref)) onClose()
        return
      }
      setNotice(result.message)
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return createPortal(
    <div
      {...dialogFocus}
      className="ie-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="人声分离"
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose()
      }}
    >
      <div className="ie-dialog">
        <div className="ie-head">
          <h2 className="ie-title">人声分离</h2>
          <p className="ie-hint">把这段音频按轨道拆开，方便单独配音、消声或混音。</p>
        </div>

        <div className="ie-preview">
          <div className="ie-preview-head">
            <span className="ie-preview-title">分离后画布上会出现</span>
            <span className="ie-preview-count">最多 3 个音频节点</span>
          </div>
          <div className="ie-chain">
            <span className="ie-chain-node">原音频</span>
            <span className="ie-chain-sep" aria-hidden="true">→</span>
            <span className="ie-chain-node ie-chain-node--out">人声</span>
            <span className="ie-chain-sep" aria-hidden="true">+</span>
            <span className="ie-chain-node ie-chain-node--out">伴奏</span>
            <span className="ie-chain-sep" aria-hidden="true">+</span>
            <span className="ie-chain-node ie-chain-node--out">音效</span>
          </div>
          <p className="ie-preview-note">原音频不动，按实际分离出的轨道各存为一个新节点。</p>
        </div>

        {notice && (
          <div className="ie-notice" role="alert">
            {notice}
          </div>
        )}

        <div className="ie-actions">
          <span className="ie-foot-note">服务端分离，结果同步保留在素材中心</span>
          <button type="button" className="ie-btn ie-btn--quiet" onClick={requestClose} disabled={saving}>
            取消
          </button>
          <button
            type="button"
            className="ie-btn ie-btn--primary"
            onClick={() => void confirm()}
            disabled={saving}
            data-testid="audio-separate-confirm"
          >
            {saving ? '分离中…' : '开始分离'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
