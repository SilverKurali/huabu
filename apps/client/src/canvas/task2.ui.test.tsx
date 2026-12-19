import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useCanvasStore, type CanvasNode } from '@/store/canvas'

import { decidePaste, shouldIgnoreShortcut, useCanvasShortcuts } from './useCanvasShortcuts'

const node = (id: string, selected = false): CanvasNode => ({
  id,
  type: 'text',
  position: { x: 0, y: 0 },
  selected,
  data: { kind: 'text', title: id, status: 'idle' },
})

function ShortcutHost({ interactionEnabled = true }: { interactionEnabled?: boolean }) {
  useCanvasShortcuts(interactionEnabled)
  return <textarea aria-label="提示词输入" />
}

beforeEach(() => {
  useCanvasStore.setState({
    nodes: [node('a', true), node('b')], edges: [], groups: [], clipboard: null,
    canUndo: true, canRedo: true, connectionNotice: '',
  })
})
afterEach(cleanup)

describe('快捷键不该抢原生语义', () => {
  it('输入框、可编辑区、iframe、弹窗里一律让位', () => {
    const inInput = document.createElement('input')
    document.body.appendChild(inInput)
    expect(shouldIgnoreShortcut({ target: inInput })).toBe(true)

    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    const inner = document.createElement('span')
    editable.appendChild(inner)
    document.body.appendChild(editable)
    expect(shouldIgnoreShortcut({ target: inner })).toBe(true)

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    const button = document.createElement('button')
    dialog.appendChild(button)
    document.body.appendChild(dialog)
    expect(shouldIgnoreShortcut({ target: button })).toBe(true)

    const iframe = document.createElement('iframe')
    document.body.appendChild(iframe)
    expect(shouldIgnoreShortcut({ target: iframe })).toBe(true)

    const canvas = document.createElement('div')
    document.body.appendChild(canvas)
    expect(shouldIgnoreShortcut({ target: canvas })).toBe(false)
    expect(shouldIgnoreShortcut({ target: null })).toBe(false)
  })
})

describe('画布快捷键', () => {
  it('Ctrl+Z 撤销，Ctrl+Shift+Z 重做', () => {
    render(<ShortcutHost />)
    const undo = vi.fn()
    const redo = vi.fn()
    useCanvasStore.setState({ undo, redo })

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(undo).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true })
    expect(redo).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(window, { key: 'y', ctrlKey: true })
    expect(redo).toHaveBeenCalledTimes(2)
  })

  it('在提示词输入框里按 Ctrl+Z 不会撤销节点', () => {
    render(<ShortcutHost />)
    const undo = vi.fn()
    useCanvasStore.setState({ undo })

    fireEvent.keyDown(screen.getByLabelText('提示词输入'), { key: 'z', ctrlKey: true })
    expect(undo).not.toHaveBeenCalled()
  })

  it('Ctrl+C 复制选中节点，Ctrl+D 重复', () => {
    render(<ShortcutHost />)
    const copySelection = vi.fn(() => 1)
    const duplicateSelection = vi.fn(() => 1)
    useCanvasStore.setState({ copySelection, duplicateSelection })

    fireEvent.keyDown(window, { key: 'c', ctrlKey: true })
    expect(copySelection).toHaveBeenCalledWith(['a'])

    fireEvent.keyDown(window, { key: 'd', ctrlKey: true })
    expect(duplicateSelection).toHaveBeenCalledWith(['a'])
  })

  it('没有选中节点时 Ctrl+C / Ctrl+D 不触发动作', () => {
    useCanvasStore.setState({ nodes: [node('a')] })
    render(<ShortcutHost />)
    const copySelection = vi.fn(() => 0)
    useCanvasStore.setState({ copySelection })

    fireEvent.keyDown(window, { key: 'c', ctrlKey: true })
    expect(copySelection).not.toHaveBeenCalled()
  })

  it('interactionEnabled=false 时真实 window 快捷键不动作，恢复后继续', () => {
    const undo = vi.fn()
    const redo = vi.fn()
    const copySelection = vi.fn(() => 1)
    const duplicateSelection = vi.fn(() => 1)
    useCanvasStore.setState({ undo, redo, copySelection, duplicateSelection })
    const { rerender } = render(<ShortcutHost interactionEnabled={false} />)

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'z', metaKey: true, shiftKey: true })
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true })
    fireEvent.keyDown(window, { key: 'd', metaKey: true })

    expect(undo).not.toHaveBeenCalled()
    expect(redo).not.toHaveBeenCalled()
    expect(copySelection).not.toHaveBeenCalled()
    expect(duplicateSelection).not.toHaveBeenCalled()

    rerender(<ShortcutHost interactionEnabled />)
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(undo).toHaveBeenCalledTimes(1)
  })
})

describe('粘贴判定只有一处', () => {
  const file = { kind: 'file', getAsFile: () => ({ name: 'a.png' }) } as never
  const canvasTarget = () => document.createElement('div')

  it('有文件就走文件（优先于节点剪贴板），两者都有也只上传一次', () => {
    const target = canvasTarget()
    const decision = decidePaste(
      { target, clipboardData: { items: [file] } },
      { hasNodeClipboard: true },
    )
    expect(decision).toMatchObject({ action: 'files' })
  })

  it('没有文件且节点剪贴板非空才粘节点', () => {
    const target = canvasTarget()
    expect(decidePaste({ target, clipboardData: { items: [] } }, { hasNodeClipboard: true }))
      .toEqual({ action: 'nodes' })
  })

  it('没有可粘的东西时不处理，交回浏览器', () => {
    expect(decidePaste({ target: canvasTarget(), clipboardData: { items: [] } }, { hasNodeClipboard: false }))
      .toEqual({ action: 'ignore' })
    // 没有任何 clipboardData 时按"没有文件"处理：节点剪贴板有内容就粘节点
    expect(decidePaste({ target: canvasTarget(), clipboardData: null }, { hasNodeClipboard: false }))
      .toEqual({ action: 'ignore' })
    expect(decidePaste({ target: canvasTarget(), clipboardData: null }, { hasNodeClipboard: true }))
      .toEqual({ action: 'nodes' })
  })

  it('输入框 / 可编辑区 / 弹窗 / iframe 内一律忽略', () => {
    const input = document.createElement('input')
    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    const iframe = document.createElement('iframe')
    for (const target of [input, editable, dialog, iframe]) {
      expect(decidePaste(
        { target, clipboardData: { items: [file] } },
        { hasNodeClipboard: true },
      )).toEqual({ action: 'ignore' })
    }
  })

  it('Ctrl+V 不会被 keydown 拦截（否则浏览器不会再派发 paste）', () => {
    render(<ShortcutHost />)
    const event = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
  })
})
