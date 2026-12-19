import { useCallback, useRef, useState } from 'react'

import { publishTemplate } from '@/api/client'
import { FormDialog } from '@/components/FormDialog'
import { isDialogFocusCurrent, useDialogFocus } from '@/components/useDialogFocus'

import './PublishDialog.css'

/**
 * 发布对话框：把一个画布项目发布为模板市场的模板。
 *
 * 同一项目再次发布会更新原模板（服务端按 source_project_id 唯一），
 * 这里不区分新建/更新，成功统一提示"已发布"。
 */
export default function PublishDialog({
  projectId,
  projectName,
  onClose,
}: {
  projectId: string
  projectName: string
  onClose: () => void
}) {
  const [name, setName] = useState(projectName)
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [publishedMessage, setPublishedMessage] = useState<string | null>(null)
  const busyRef = useRef(false)
  const nameRef = useRef<HTMLInputElement>(null)
  const requestClose = useCallback(() => {
    if (!busyRef.current) onClose()
  }, [onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({
    onClose: requestClose,
    initialFocusRef: nameRef,
    open: publishedMessage === null,
  })

  const submit = async () => {
    const trimmed = name.trim()
    if (!trimmed) {
      setError('模板名不能为空')
      return
    }
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      const template = await publishTemplate({
        project_id: projectId,
        name: trimmed,
        description: description.trim(),
      })
      busyRef.current = false
      setBusy(false)
      if (!isDialogFocusCurrent(dialogFocus.ref)) return
      setPublishedMessage(`模板「${template.name}」已发布，可在模板市场查看。`)
    } catch (err) {
      busyRef.current = false
      setError(err instanceof Error ? err.message : '发布失败')
      setBusy(false)
    }
  }

  if (publishedMessage !== null) {
    return (
      <FormDialog
        mode="alert"
        title="发布成功"
        description={publishedMessage}
        onClose={onClose}
      />
    )
  }

  return (
    <div {...dialogFocus} className="pd-modal" role="dialog" aria-modal="true" aria-label="发布为模板">
      <div className="pd-card">
        <h2 className="pd-title">发布为模板</h2>

        <label className="pd-field">
          <span className="pd-label">模板名称</span>
          <input
            ref={nameRef}
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={64}
            placeholder="给模板起个名字"
            aria-label="模板名称"
          />
        </label>

        <label className="pd-field">
          <span className="pd-label">描述（选填）</span>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={200}
            rows={3}
            placeholder="一句话介绍这个模板"
            aria-label="模板描述"
          />
        </label>

        {error && <div className="pd-error" role="alert">{error}</div>}

        <div className="pd-actions">
          <button
            type="button"
            className="pd-btn pd-btn--primary"
            onClick={() => void submit()}
            disabled={busy}
            aria-busy={busy}
          >
            {busy ? '正在发布…' : '发布'}
          </button>
          <button
            type="button"
            className="pd-btn pd-btn--quiet"
            onClick={requestClose}
            disabled={busy}
          >
            取消
          </button>
        </div>
      </div>
    </div>
  )
}
