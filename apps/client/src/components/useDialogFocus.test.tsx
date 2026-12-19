import { useState } from 'react'
import { createPortal } from 'react-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { listSnapshots, restoreSnapshot, saveSnapshot } from '@/api/client'
import { ImageEditDialog } from '@/canvas/image-edit/ImageEditDialog'
import { saveImageEdit } from '@/canvas/image-edit/imageEdit'
import SnapshotDialog from '@/canvas/snapshot/SnapshotDialog'
import { NodeGuide } from '@/onboarding/NodeGuide'
import { useNodeGuide } from '@/onboarding/nodeGuideStore'
import { useCanvasStore } from '@/store/canvas'

import { useDialogFocus } from './useDialogFocus'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listSnapshots: vi.fn(),
  saveSnapshot: vi.fn(),
  restoreSnapshot: vi.fn(),
}))

vi.mock('@/canvas/image-edit/imageEdit', async (original) => ({
  ...await original<typeof import('@/canvas/image-edit/imageEdit')>(),
  saveImageEdit: vi.fn(),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function SnapshotHarness() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>打开版本</button>
      <button type="button">背景操作</button>
      {open && <SnapshotDialog onClose={() => setOpen(false)} />}
    </>
  )
}

function ImageEditHarness() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>打开图片编辑</button>
      <button type="button" onClick={() => setOpen(false)}>外部关闭图片编辑</button>
      {open && <ImageEditDialog nodeId="image-1" onClose={() => setOpen(false)} />}
    </>
  )
}

function FocusTestDialog({ label, onClose }: { label: string; onClose: () => void }) {
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose })
  return createPortal(
    <div {...dialogFocus} role="dialog" aria-modal="true" aria-label={label}>
      <button type="button">{label}动作</button>
      <button type="button" onClick={onClose}>关闭{label}</button>
    </div>,
    document.body,
  )
}

function StackHarness() {
  const [aOpen, setAOpen] = useState(true)
  const [bOpen, setBOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setAOpen(false)}>外部关闭A</button>
      <button type="button" onClick={() => setBOpen(true)}>打开B</button>
      {aOpen && <FocusTestDialog label="A" onClose={() => setAOpen(false)} />}
      {bOpen && <FocusTestDialog label="B" onClose={() => setBOpen(false)} />}
    </>
  )
}

function ChainHarness() {
  const [aOpen, setAOpen] = useState(false)
  const [bOpen, setBOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setAOpen(true)}>打开A链</button>
      <button type="button" onClick={() => setBOpen(true)}>打开B链</button>
      <button type="button" onClick={() => setAOpen(false)}>外部关闭A链</button>
      {aOpen && <FocusTestDialog label="A" onClose={() => setAOpen(false)} />}
      {bOpen && <FocusTestDialog label="B" onClose={() => setBOpen(false)} />}
    </>
  )
}

function SummaryDialog() {
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: () => {} })
  return (
    <div {...dialogFocus} role="dialog" aria-modal="true" aria-label="摘要选项">
      <details open>
        <summary>高级选项</summary>
        <input aria-label="高级参数" />
      </details>
      <button type="button">取消摘要</button>
    </div>
  )
}

beforeEach(() => {
  useCanvasStore.setState({ canvasId: 'canvas-1' })
  vi.mocked(listSnapshots).mockResolvedValue([])
  vi.mocked(saveSnapshot).mockResolvedValue({
    id: 'snapshot-1',
    name: '初稿',
    created_at: '2026-11-28T00:00:00Z',
  })
  vi.mocked(saveImageEdit).mockResolvedValue({ ok: false, message: '保留当前选择' })
  useNodeGuide.getState().close()
})

afterEach(() => {
  cleanup()
  useNodeGuide.getState().close()
  vi.clearAllMocks()
})

describe('useDialogFocus 代表结构迁移', () => {
  it('内联表单：初始聚焦备注、圈定 Tab、Esc 归还触发器并恢复背景，重渲染不清草稿', async () => {
    const view = render(<SnapshotHarness />)
    const trigger = screen.getByRole('button', { name: '打开版本' })
    const background = screen.getByRole('button', { name: '背景操作' })
    trigger.focus()
    fireEvent.click(trigger)
    await screen.findByText(/还没有保存过版本/)

    const dialog = screen.getByRole('dialog', { name: '画布版本' })
    const name = screen.getByRole('textbox', { name: '版本备注' })
    const close = screen.getByRole('button', { name: '关闭' })
    expect(name).toHaveFocus()
    expect(background.closest('[inert]')).not.toBeNull()
    expect(dialog.closest('[inert]')).toBeNull()

    fireEvent.change(name, { target: { value: '未保存初稿' } })
    view.rerender(<SnapshotHarness />)
    expect(name).toHaveValue('未保存初稿')
    expect(name).toHaveFocus()

    fireEvent.keyDown(name, { key: 'Tab', shiftKey: true })
    expect(close).toHaveFocus()
    fireEvent.keyDown(close, { key: 'Tab' })
    expect(name).toHaveFocus()

    fireEvent.keyDown(name, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '画布版本' })).toBeNull()
    expect(trigger).toHaveFocus()
    expect(background.closest('[inert]')).toBeNull()
  })

  it('body portal：焦点进入弹窗并在首尾循环，背景 inert 不波及 portal 本身', () => {
    const view = render(<ImageEditHarness />)
    const trigger = screen.getByRole('button', { name: '打开图片编辑' })
    trigger.focus()
    fireEvent.click(trigger)

    const dialog = screen.getByRole('dialog', { name: '图片编辑' })
    const first = screen.getByTestId('image-edit-op-remove_background')
    const last = screen.getByTestId('image-edit-confirm')
    expect(dialog).toHaveFocus()
    expect(view.container).toHaveAttribute('inert')
    expect(dialog.closest('[inert]')).toBeNull()

    fireEvent.keyDown(dialog, { key: 'Tab' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(last).toHaveFocus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(first).toHaveFocus()

    fireEvent.keyDown(first, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '图片编辑' })).toBeNull()
    expect(trigger).toHaveFocus()
    expect(view.container).not.toHaveAttribute('inert')
  })

  it('portal 中的异步操作不被焦点移动打断，失败后又保留所选操作', async () => {
    const pending = deferred<Awaited<ReturnType<typeof saveImageEdit>>>()
    vi.mocked(saveImageEdit).mockReturnValueOnce(pending.promise)
    render(<ImageEditHarness />)
    fireEvent.click(screen.getByRole('button', { name: '打开图片编辑' }))
    fireEvent.click(screen.getByTestId('image-edit-op-upscale'))
    fireEvent.click(screen.getByTestId('image-edit-confirm'))

    const dialog = screen.getByRole('dialog', { name: '图片编辑' })
    fireEvent.keyDown(dialog, { key: 'Tab' })
    expect(screen.getByTestId('image-edit-confirm')).toBeDisabled()
    await act(async () => {
      pending.resolve({ ok: false, message: '保留当前选择' })
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('保留当前选择')
    expect(screen.getByTestId('image-edit-op-upscale')).toHaveClass('is-active')
  })

  it('常驻组件按 open 管理焦点，关闭重开不重置已有视图状态', () => {
    render(
      <>
        <button type="button">图解入口</button>
        <button type="button">背景操作</button>
        <NodeGuide />
      </>,
    )
    const trigger = screen.getByRole('button', { name: '图解入口' })
    const background = screen.getByRole('button', { name: '背景操作' })
    trigger.focus()
    act(() => useNodeGuide.getState().show())

    const dialog = screen.getByRole('dialog', { name: '节点图解' })
    expect(dialog).toHaveFocus()
    expect(background.closest('[inert]')).not.toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: '谁连谁（可点击）' }))
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '节点图解' })).toBeNull()
    expect(trigger).toHaveFocus()
    expect(background.closest('[inert]')).toBeNull()

    act(() => useNodeGuide.getState().show())
    expect(screen.getByRole('tab', { name: '谁连谁（可点击）' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('dialog', { name: '节点图解' })).toHaveFocus()
  })
})

describe('弹窗栈与关闭所有权反例', () => {
  it('A 上再开 B 时只有 B 处理 Esc，并归还到 A', () => {
    render(<StackHarness />)
    const a = screen.getByRole('dialog', { name: 'A' })
    fireEvent.click(screen.getByRole('button', { name: '打开B' }))
    const b = screen.getByRole('dialog', { name: 'B' })

    fireEvent.keyDown(a, { key: 'Escape' })
    expect(screen.getByRole('dialog', { name: 'A' })).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'B' })).toBeInTheDocument()

    fireEvent.keyDown(b, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'B' })).toBeNull()
    expect(a).toHaveFocus()
  })

  it('A 开 B 开后先关 A：B 的背景持有不失效，关 B 后所有 inert 才释放', () => {
    const view = render(<StackHarness />)
    fireEvent.click(screen.getByRole('button', { name: '打开B' }))
    const b = screen.getByRole('dialog', { name: 'B' })

    fireEvent.click(screen.getByRole('button', { name: '外部关闭A' }))
    expect(screen.queryByRole('dialog', { name: 'A' })).toBeNull()
    expect(b).toHaveFocus()
    expect(view.container).toHaveAttribute('inert')
    expect(b.closest('[inert]')).toBeNull()

    fireEvent.keyDown(b, { key: 'Escape' })
    expect(view.container).not.toHaveAttribute('inert')
  })

  it('previous 被禁用时关闭 B 回退到顶层 A，而不是把焦点丢到 body', () => {
    render(<StackHarness />)
    const a = screen.getByRole('dialog', { name: 'A' })
    const previous = screen.getByRole('button', { name: 'A动作' }) as HTMLButtonElement
    previous.focus()
    fireEvent.click(screen.getByRole('button', { name: '打开B' }))
    previous.disabled = true

    fireEvent.keyDown(screen.getByRole('dialog', { name: 'B' }), { key: 'Escape' })
    expect(a).toHaveFocus()
  })

  it('忙时 Esc 与取消按钮共用一个同步 guard，都不关闭', async () => {
    const pending = deferred<Awaited<ReturnType<typeof saveImageEdit>>>()
    vi.mocked(saveImageEdit).mockReturnValueOnce(pending.promise)
    render(<ImageEditHarness />)
    fireEvent.click(screen.getByRole('button', { name: '打开图片编辑' }))
    fireEvent.click(screen.getByTestId('image-edit-confirm'))
    const dialog = screen.getByRole('dialog', { name: '图片编辑' })

    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(dialog).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(dialog).toBeInTheDocument()

    await act(async () => {
      pending.resolve({ ok: false, message: '完成后才能关闭' })
    })
  })

  it('A 关闭后重开 B，A 的迟到成功响应不得关闭或覆盖 B', async () => {
    const pending = deferred<Awaited<ReturnType<typeof saveImageEdit>>>()
    vi.mocked(saveImageEdit).mockReturnValueOnce(pending.promise)
    render(<ImageEditHarness />)
    fireEvent.click(screen.getByRole('button', { name: '打开图片编辑' }))
    fireEvent.click(screen.getByTestId('image-edit-op-upscale'))
    fireEvent.click(screen.getByTestId('image-edit-confirm'))

    fireEvent.click(screen.getByRole('button', { name: '外部关闭图片编辑' }))
    fireEvent.click(screen.getByRole('button', { name: '打开图片编辑' }))
    fireEvent.click(screen.getByTestId('image-edit-op-matting'))
    await act(async () => {
      pending.resolve({ ok: true, nodeId: 'old-result', message: '旧实例已完成' })
    })

    const current = screen.getByRole('dialog', { name: '图片编辑' })
    expect(current).toBeInTheDocument()
    expect(screen.getByTestId('image-edit-op-matting')).toHaveClass('is-active')
    expect(screen.queryByText('旧实例已完成')).toBeNull()
  })

  it('summary 进入 FOCUSABLE，正反向 Tab 都在摘要与末按钮间循环', () => {
    render(<SummaryDialog />)
    const summary = screen.getByText('高级选项')
    const cancel = screen.getByRole('button', { name: '取消摘要' })

    cancel.focus()
    fireEvent.keyDown(cancel, { key: 'Tab' })
    expect(summary).toHaveFocus()
    fireEvent.keyDown(summary, { key: 'Tab', shiftKey: true })
    expect(cancel).toHaveFocus()
  })
})

describe('原生分享层的栈顶优先级', () => {
  it('分享打开时新弹窗不抢焦，底层弹窗也不处理 Esc', () => {
    const share = document.createElement('dialog')
    share.setAttribute('data-dialog-inert-exempt', 'true')
    share.tabIndex = -1
    document.body.appendChild(share)
    share.showModal()
    render(<StackHarness />)

    share.focus()
    fireEvent.click(screen.getByRole('button', { name: '打开B' }))
    const b = screen.getByRole('dialog', { name: 'B' })
    expect(share).toHaveFocus()
    fireEvent.keyDown(b, { key: 'Escape' })
    expect(b).toBeInTheDocument()
    share.remove()
  })
})

describe('分享覆盖下的业务结果与祖先焦点链', () => {
  it('Snapshot：deferred 回滚在分享中应用一次，onClose 仍等栈顶，ABA 不重复应用', async () => {
    const item = { id: 'snapshot-restore', name: '已确认版本', created_at: '2026-11-28T00:00:00Z' }
    const restored = {
      canvas_id: 'canvas-1', name: '回滚后的画布', version: 2,
      viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [], groups: [],
    } as never
    const pending = deferred<Awaited<ReturnType<typeof restoreSnapshot>>>()
    vi.mocked(listSnapshots).mockResolvedValue([item])
    vi.mocked(restoreSnapshot).mockReturnValueOnce(pending.promise)
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const apply = vi.spyOn(useCanvasStore.getState(), 'loadFromServer')
    render(<SnapshotHarness />)
    fireEvent.click(screen.getByRole('button', { name: '打开版本' }))
    fireEvent.click(await screen.findByRole('button', { name: '回滚' }))
    fireEvent.click(await screen.findByRole('button', { name: '确认回滚' }))
    expect(window.confirm).not.toHaveBeenCalled()

    const share = document.createElement('dialog')
    share.setAttribute('data-dialog-inert-exempt', 'true')
    document.body.appendChild(share)
    share.showModal()
    await act(async () => { pending.resolve(restored) })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply).toHaveBeenCalledWith(restored)
    expect(screen.getByRole('dialog', { name: '画布版本', hidden: true })).toBeInTheDocument()

    share.close()
    const dialog = screen.getByRole('dialog', { name: '画布版本' })
    expect(dialog).toBeInTheDocument()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '画布版本' })).toBeNull()
    expect(apply).toHaveBeenCalledTimes(1)
    share.remove()
  })

  it('A 开 B 后先关 A，再关 B 时沿祖先触发器链回到 A 的入口，不落 body', () => {
    render(<ChainHarness />)
    const trigger = screen.getByRole('button', { name: '打开A链' })
    trigger.focus()
    fireEvent.click(trigger)
    screen.getByRole('dialog', { name: 'A' }).focus()
    fireEvent.click(screen.getByRole('button', { name: '打开B链' }))
    fireEvent.click(screen.getByRole('button', { name: '外部关闭A链' }))
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'B' }), { key: 'Escape' })

    expect(trigger).toHaveFocus()
    expect(document.body).not.toHaveFocus()
  })
})
