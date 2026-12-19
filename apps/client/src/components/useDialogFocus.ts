import { useCallback, useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from 'react'

export const DIALOG_INERT_EXEMPT_ATTRIBUTE = 'data-dialog-inert-exempt'

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'audio[controls]',
  'video[controls]',
  'iframe',
  'summary',
  '[contenteditable="true"]',
  '[tabindex]',
].join(',')

interface DialogRecord {
  element: HTMLElement
  fallbacks: (HTMLElement | null)[]
  releases: (() => void)[]
  active: boolean
}

interface InertHold {
  count: number
  originallyInert: boolean
}

const dialogStack: DialogRecord[] = []
const records = new WeakMap<HTMLElement, DialogRecord>()
const inertHolds = new WeakMap<HTMLElement, InertHold>()

function focusableElements(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((element) => {
    if (element.tabIndex < 0 || element.closest('[inert], [hidden], [aria-hidden="true"]')) return false
    const style = window.getComputedStyle(element)
    return style.display !== 'none' && style.visibility !== 'hidden'
  })
}

function canReceiveFocus(element: HTMLElement | null): element is HTMLElement {
  if (!element?.isConnected || element.closest('[inert], [hidden], [aria-hidden="true"]')) return false
  if ('disabled' in element && element.disabled) return false
  const style = window.getComputedStyle(element)
  return style.display !== 'none' && style.visibility !== 'hidden'
}

function acquireInert(element: HTMLElement): () => void {
  if (element.hasAttribute(DIALOG_INERT_EXEMPT_ATTRIBUTE)) return () => {}
  const existing = inertHolds.get(element)
  if (existing) {
    existing.count += 1
  } else {
    inertHolds.set(element, { count: 1, originallyInert: element.hasAttribute('inert') })
    element.setAttribute('inert', '')
  }

  let released = false
  return () => {
    if (released) return
    released = true
    const hold = inertHolds.get(element)
    if (!hold) return
    hold.count -= 1
    if (hold.count > 0) return
    if (!hold.originallyInert) element.removeAttribute('inert')
    inertHolds.delete(element)
  }
}

function topDialog(): DialogRecord | undefined {
  return dialogStack[dialogStack.length - 1]
}

function openShareDialog(): HTMLDialogElement | null {
  return document.querySelector<HTMLDialogElement>(`dialog[${DIALOG_INERT_EXEMPT_ATTRIBUTE}][open]`)
}

function isTop(record: DialogRecord | null): record is DialogRecord {
  if (record === null || !record.active || topDialog() !== record) return false
  const share = openShareDialog()
  return !share || share.contains(record.element)
}

function restoreFocus(record: DialogRecord) {
  const remaining = topDialog()
  const share = openShareDialog()
  const nestedInShare = share?.contains(record.element) ?? false
  const [previous, ...ancestors] = record.fallbacks
  const candidates: (HTMLElement | null)[] = share && !nestedInShare
    ? [share, previous, remaining?.element ?? null, ...ancestors, document.body]
    : [previous, ...(share ? [share] : []), remaining?.element ?? null, ...ancestors, document.body]
  const target = candidates.find((candidate) => canReceiveFocus(candidate))
  target?.focus()
}

export function isDialogFocusAlive(ref: RefObject<HTMLElement | null>): boolean {
  const element = ref.current
  if (!element?.isConnected) return false
  return records.get(element)?.active === true
}

export function isDialogFocusCurrent(ref: RefObject<HTMLElement | null>): boolean {
  const element = ref.current
  if (!element) return false
  const record = records.get(element)
  return isTop(record ?? null)
}

export function useDialogFocus<T extends HTMLElement>({
  onClose,
  initialFocusRef,
  open = true,
  windowEscape = false,
  canEscape,
}: {
  onClose: () => void
  initialFocusRef?: RefObject<HTMLElement | null>
  open?: boolean
  windowEscape?: boolean
  canEscape?: () => boolean
}) {
  const dialogRef = useRef<T>(null)
  const recordRef = useRef<DialogRecord | null>(null)
  const latest = useRef({ onClose, initialFocusRef, canEscape })
  latest.current = { onClose, initialFocusRef, canEscape }

  useLayoutEffect(() => {
    if (!open) return
    const dialog = dialogRef.current
    if (!dialog) return

    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const record: DialogRecord = {
      element: dialog,
      fallbacks: [previous, ...(topDialog()?.fallbacks ?? [])],
      releases: [],
      active: true,
    }
    recordRef.current = record
    records.set(dialog, record)
    dialogStack.push(record)

    let branch: HTMLElement = dialog
    while (branch.parentElement) {
      const parent: HTMLElement = branch.parentElement
      for (const sibling of Array.from(parent.children)) {
        if (sibling === branch || !(sibling instanceof HTMLElement)) continue
        record.releases.push(acquireInert(sibling))
      }
      if (parent === document.body) break
      branch = parent
    }

    const initial = latest.current.initialFocusRef?.current
    const initialTarget = initial && dialog.contains(initial) && canReceiveFocus(initial) ? initial : dialog
    const share = openShareDialog()
    ;(share && !share.contains(dialog) ? share : initialTarget).focus()

    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!windowEscape || event.key !== 'Escape' || event.defaultPrevented || !isTop(recordRef.current)) return
      if (latest.current.canEscape?.() === false) return
      if (event.target instanceof Element && event.target.closest(`[${DIALOG_INERT_EXEMPT_ATTRIBUTE}]`)) return
      event.preventDefault()
      event.stopPropagation()
      latest.current.onClose()
    }
    window.addEventListener('keydown', onWindowKeyDown)

    return () => {
      window.removeEventListener('keydown', onWindowKeyDown)
      const index = dialogStack.indexOf(record)
      const wasTop = index === dialogStack.length - 1
      if (index >= 0) dialogStack.splice(index, 1)
      record.active = false
      records.delete(dialog)
      for (const release of record.releases.reverse()) release()
      if (recordRef.current === record) recordRef.current = null
      if (wasTop) restoreFocus(record)
    }
  }, [open, windowEscape])

  const onKeyDown = useCallback((event: KeyboardEvent<T>) => {
    if (event.defaultPrevented || !isTop(recordRef.current)) return
    const dialog = dialogRef.current
    if (!dialog) return

    if (event.key === 'Escape') {
      if (latest.current.canEscape?.() === false) return
      event.preventDefault()
      event.stopPropagation()
      latest.current.onClose()
      return
    }
    if (event.key !== 'Tab') return

    const elements = focusableElements(dialog)
    const first = elements[0]
    const last = elements[elements.length - 1]
    const active = document.activeElement
    if (!first || !last) {
      event.preventDefault()
      dialog.focus()
      return
    }

    const activeIndex = elements.indexOf(active as HTMLElement)
    if (activeIndex === -1 || (event.shiftKey && active === first) || (!event.shiftKey && active === last)) {
      event.preventDefault()
      ;(event.shiftKey ? last : first).focus()
    }
  }, [])

  return { ref: dialogRef, onKeyDown, tabIndex: -1 }
}
