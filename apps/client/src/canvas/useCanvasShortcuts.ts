import { useEffect } from 'react'

import { useCanvasStore } from '@/store/canvas'

/**
 * 画布快捷键。
 *
 * 铁律：输入框、文本域、可编辑区、iframe（编辑台）、弹窗里的操作一律走原生语义，
 * 绝不在这里劫持 —— 在提示词里按 Ctrl+Z 必须是"撤销这段文字"，不是撤销节点。
 */
const NATIVE_INPUT = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], iframe'
/** 弹窗/抽屉：里面的 Ctrl+C 属于它们自己 */
const DIALOG = '[role="dialog"], [aria-modal="true"], [data-shortcut-scope="off"]'

export function shouldIgnoreShortcut(event: {
  target: EventTarget | null
  defaultPrevented?: boolean
}): boolean {
  if (event.defaultPrevented) return true
  const node = event.target as Element | null
  if (!node || typeof node.closest !== 'function') return false
  if (node.closest(NATIVE_INPUT)) return true
  if (node.closest(DIALOG)) return true
  return false
}

/** 只把"选中节点 id"交给动作，具体行为由 store 决定 */
export function selectedNodeIds(): string[] {
  return useCanvasStore.getState().nodes.filter((node) => node.selected).map((node) => node.id)
}

export function useCanvasShortcuts(interactionEnabled = true) {
  useEffect(() => {
    if (!interactionEnabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (shouldIgnoreShortcut(event)) return
      const mod = event.metaKey || event.ctrlKey
      const store = useCanvasStore.getState()

      if (mod && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        if (event.shiftKey) store.redo()
        else store.undo()
        return
      }
      if (mod && event.key.toLowerCase() === 'y') {
        event.preventDefault()
        store.redo()
        return
      }
      if (mod && event.key.toLowerCase() === 'c') {
        const ids = selectedNodeIds()
        if (ids.length === 0) return
        event.preventDefault()
        store.copySelection(ids)
        return
      }
      // Ctrl/Cmd+V 刻意**不处理**：浏览器里对 keydown preventDefault 会抑制随后的原生
      // paste 事件，图片粘贴入口就被拦死了。粘贴统一由 paste 事件（+ 工具栏按钮）驱动，
      // 保证一次按键只产生一次动作，也不与原生文本框行为打架。
      if (mod && event.key.toLowerCase() === 'd') {
        const ids = selectedNodeIds()
        if (ids.length === 0) return
        event.preventDefault()
        store.duplicateSelection(ids)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [interactionEnabled])
}

/** 从剪贴板事件里取出媒体文件（截图/复制的图片） */
export function filesFromClipboard(event: ClipboardEvent): File[] {
  const items = event.clipboardData?.items
  if (!items) return []
  const files: File[] = []
  for (const item of items) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file) files.push(file)
  }
  return files
}

export interface PasteLikeEvent {
  target: EventTarget | null
  defaultPrevented?: boolean
  clipboardData: { items?: ArrayLike<{ kind: string; getAsFile: () => File | null }> } | null
}

export type PasteDecision =
  | { action: 'ignore' }
  | { action: 'files'; files: File[] }
  | { action: 'nodes' }

/**
 * 粘贴事件该做什么，只有这一处判定。
 *
 * 优先级刻意固定：
 * 1. 输入框/可编辑区/弹窗/iframe 内 → 忽略（保留它们自己的粘贴语义）；
 * 2. 剪贴板里有文件 → 走上传（此时**不**再粘节点，避免"图片 + 旧节点"混插）；
 * 3. 内部节点剪贴板非空且没有文件 → 粘节点；
 * 4. 其它（例如纯文本粘贴）→ 忽略，交回浏览器默认。
 */
export function decidePaste(
  event: PasteLikeEvent,
  options: { hasNodeClipboard: boolean },
): PasteDecision {
  if (shouldIgnoreShortcut(event)) return { action: 'ignore' }

  const files = filesFromClipboard(event as unknown as ClipboardEvent)
  if (files.length > 0) return { action: 'files', files }
  if (options.hasNodeClipboard) return { action: 'nodes' }
  return { action: 'ignore' }
}
