import { useCallback, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { isDialogFocusCurrent, useDialogFocus } from '@/components/useDialogFocus'

import {
  IMAGE_EDIT_OPERATIONS,
  operationLabel,
  saveImageEdit,
  type ImageEditOperation,
} from './imageEdit'

import './ImageEditDialog.css'

/** 图片编辑弹窗：选卡片 → 结果预览 → 服务端处理并另存为新图片节点。 */
export function ImageEditDialog({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const [operation, setOperation] = useState<ImageEditOperation>('remove_background')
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
      const result = await saveImageEdit(nodeId, operation)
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

  const activeLabel = operationLabel(operation)

  return createPortal(
    <div
      {...dialogFocus}
      className="ie-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="图片编辑"
      onClick={(event) => {
        if (event.target === event.currentTarget) requestClose()
      }}
    >
      <div className="ie-dialog">
        <div className="ie-head">
          <h2 className="ie-title">图片编辑</h2>
          <p className="ie-hint">想怎么处理这张图？结果会另存为新图片节点。</p>
        </div>

        <div className="ie-ops" role="group" aria-label="编辑方式">
          {IMAGE_EDIT_OPERATIONS.map((op) => {
            const active = operation === op.key
            return (
              <button
                key={op.key}
                type="button"
                className={`ie-op${active ? ' is-active' : ''}`}
                aria-pressed={active}
                disabled={saving}
                onClick={() => setOperation(op.key)}
                data-testid={`image-edit-op-${op.key}`}
              >
                <span className="ie-op-head">
                  <span className="ie-op-name">{op.label}</span>
                  {active && (
                    <span className="ie-op-check" aria-hidden="true">
                      ✓
                    </span>
                  )}
                </span>
                <span className="ie-op-desc">{op.description}</span>
              </button>
            )
          })}
        </div>

        <div className="ie-preview">
          <div className="ie-preview-head">
            <span className="ie-preview-title">完成后画布上会出现</span>
            <span className="ie-preview-count">1 个新节点</span>
          </div>
          <div className="ie-chain">
            <span className="ie-chain-node">原图</span>
            <span className="ie-chain-sep" aria-hidden="true">→</span>
            <span className="ie-chain-node ie-chain-node--out">
              新节点 · {activeLabel}（原素材不变）
            </span>
          </div>
          <p className="ie-preview-note">原图不会被覆盖，处理结果同时保留在素材中心。</p>
        </div>

        {notice && (
          <div className="ie-notice" role="alert">
            {notice}
          </div>
        )}

        <div className="ie-actions">
          <span className="ie-foot-note">服务端处理，不会改动原节点</span>
          <button type="button" className="ie-btn ie-btn--quiet" onClick={requestClose} disabled={saving}>
            取消
          </button>
          <button
            type="button"
            className="ie-btn ie-btn--primary"
            onClick={() => void confirm()}
            disabled={saving}
            data-testid="image-edit-confirm"
          >
            {saving ? '处理中…' : `开始${activeLabel}`}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
