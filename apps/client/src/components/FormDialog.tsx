import { createContext, useCallback, useContext, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

import { useDialogFocus } from './useDialogFocus'

import './FormDialog.css'

/**
 * 公开分享页的原生 `<dialog>` 挂载点。
 *
 * 原生 dialog 在 top layer，portal 到 body 的弹窗会被它盖住，所以分享层里的
 * FormDialog 必须挂进这个 dialog。只由分享层提供；应用外壳（包括分享时被隐藏的
 * AppContent）永远拿不到它，避免把内部失败弹窗搬进公开页面。
 */
export const ShareLayerContext = createContext<HTMLElement | null>(null)

type Submission = void | Promise<unknown>

interface FormDialogBaseProps {
  title: string
  description?: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  busyLabel?: string
  errorFallback?: string
  onClose: () => void
}

export interface AlertFormDialogProps extends FormDialogBaseProps {
  mode: 'alert'
  onSubmit?: () => Submission
}

export interface ConfirmFormDialogProps extends FormDialogBaseProps {
  mode: 'confirm'
  onSubmit: () => Submission
}

export interface TextFormDialogProps extends FormDialogBaseProps {
  mode: 'text'
  label: string
  initialValue?: string
  placeholder?: string
  validate?: (value: string) => string | null
  onSubmit: (value: string) => Submission
}

export interface RatingFormDialogProps extends FormDialogBaseProps {
  mode: 'rating'
  label: string
  initialValue?: number
  onSubmit: (score: number) => Submission
}

export type FormDialogProps =
  | AlertFormDialogProps
  | ConfirmFormDialogProps
  | TextFormDialogProps
  | RatingFormDialogProps

export function FormDialog(props: FormDialogProps) {
  const id = useId()
  const titleId = `${id}-title`
  const descriptionId = `${id}-description`
  const fieldId = `${id}-field`
  const errorId = `${id}-error`
  const shareLayer = useContext(ShareLayerContext)
  const [text, setText] = useState(props.mode === 'text' ? props.initialValue ?? '' : '')
  const [rating, setRating] = useState(props.mode === 'rating' ? props.initialValue ?? 0 : 0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const fieldRef = useRef<HTMLInputElement>(null)
  const actionRef = useRef<HTMLButtonElement>(null)
  const hasField = props.mode === 'text' || props.mode === 'rating'
  const requestClose = useCallback(() => {
    if (!busyRef.current) props.onClose()
  }, [props.onClose])
  const dialogFocus = useDialogFocus<HTMLDivElement>({
    onClose: requestClose,
    initialFocusRef: hasField ? fieldRef : actionRef,
    // 焦点可能被 disabled 的提交按钮或暗色遮罩丢到 body：Esc 仍要能关掉栈顶弹窗
    windowEscape: true,
  })

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busyRef.current) return
    const validationError = props.mode === 'text'
      ? props.validate?.(text) ?? null
      : props.mode === 'rating' && (!Number.isInteger(rating) || rating < 1 || rating > 5)
        ? '分数需要是 1–5 的整数'
        : null
    if (validationError) {
      setError(validationError)
      return
    }

    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      if (props.mode === 'text') await props.onSubmit(text)
      else if (props.mode === 'rating') await props.onSubmit(rating)
      else await props.onSubmit?.()
      props.onClose()
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : props.errorFallback ?? '操作失败')
      // 提交按钮在 busy 时被 disabled，浏览器会把焦点退给 body；错误落下后把焦点收回面板，
      // 否则失败后 Esc / Tab 都不再受弹窗约束。
      dialogFocus.ref.current?.focus()
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const content = (
    <div
      className="fd-backdrop"
      onMouseDown={(event) => {
        // 点遮罩本身不会触发任何操作；把焦点留在面板里，别让 Esc/Tab 掉到 body
        if (event.target === event.currentTarget) dialogFocus.ref.current?.focus()
      }}
    >
      <div
        {...dialogFocus}
        className="fd-panel"
        data-form-dialog="true"
        role={props.mode === 'alert' ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={props.description ? descriptionId : undefined}
        aria-busy={busy}
      >
        <h2 className="fd-title" id={titleId}>{props.title}</h2>
        {props.description && <p className="fd-description" id={descriptionId}>{props.description}</p>}
        <form className="fd-form" onSubmit={(event) => void submit(event)} noValidate>
          {props.mode === 'text' && (
            <div className="fd-field">
              <label className="fd-label" htmlFor={fieldId}>{props.label}</label>
              <input
                ref={fieldRef}
                id={fieldId}
                className="fd-input"
                type="text"
                value={text}
                placeholder={props.placeholder}
                disabled={busy}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errorId : undefined}
                onChange={(event) => {
                  setText(event.target.value)
                  setError('')
                }}
              />
            </div>
          )}

          {props.mode === 'rating' && (
            <fieldset className="fd-rating" disabled={busy} aria-describedby={error ? errorId : undefined}>
              <legend className="fd-label">{props.label}</legend>
              <div className="fd-rating-options">
                {[1, 2, 3, 4, 5].map((score) => (
                  <label className="fd-rating-option" key={score}>
                    <input
                      ref={score === 1 ? fieldRef : undefined}
                      type="radio"
                      name={`${id}-rating`}
                      value={score}
                      checked={rating === score}
                      aria-invalid={error ? true : undefined}
                      onChange={() => {
                        setRating(score)
                        setError('')
                      }}
                    />
                    <span aria-hidden="true">{score <= rating ? '★' : '☆'}</span>
                    <span>{score} 星</span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          <div className="fd-error" id={errorId} role="alert" aria-live="assertive" aria-atomic="true">
            {error}
          </div>

          <div className="fd-actions">
            {props.mode !== 'alert' && (
              <button
                ref={hasField ? undefined : actionRef}
                type="button"
                className="fd-button fd-button--quiet"
                onClick={requestClose}
                disabled={busy}
              >
                {props.cancelLabel ?? '取消'}
              </button>
            )}
            <button
              ref={props.mode === 'alert' ? actionRef : undefined}
              type="submit"
              className="fd-button fd-button--primary"
              disabled={busy}
            >
              {busy ? props.busyLabel ?? '提交中…' : props.confirmLabel ?? (props.mode === 'alert' ? '知道了' : '确定')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )

  if (typeof document === 'undefined') return null
  // 默认挂 body；只有分享层显式提供挂载点时才进原生 dialog（top layer）。
  return createPortal(content, shareLayer ?? document.body)
}
