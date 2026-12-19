import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { listSnapshots, restoreSnapshot, saveSnapshot } from '@/api/client'
import { useCanvasStore } from '@/store/canvas'

import SnapshotDialog from './SnapshotDialog'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listSnapshots: vi.fn(),
  restoreSnapshot: vi.fn(),
  saveSnapshot: vi.fn(),
}))

const snapshot = {
  id: 'snapshot-1',
  name: '初稿',
  created_at: '2026-11-29T00:00:00Z',
}

const restored = {
  canvas_id: 'canvas-1',
  name: '画布 1',
  version: 4,
  viewport: { x: 0, y: 0, zoom: 1 },
  nodes: [],
  edges: [],
  groups: [],
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

async function openRestoreConfirmation() {
  render(<SnapshotDialog onClose={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: '回滚' }))
  return screen.findByRole('dialog', { name: '回滚画布版本' })
}

beforeEach(() => {
  vi.spyOn(window, 'confirm').mockReturnValue(false)
  useCanvasStore.setState({ canvasId: 'canvas-1' })
  vi.mocked(listSnapshots).mockResolvedValue([snapshot])
  vi.mocked(restoreSnapshot).mockResolvedValue(restored)
  vi.mocked(saveSnapshot).mockResolvedValue(snapshot)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('快照回滚 FormDialog', () => {
  it('取消嵌套确认不调用回滚，也不关闭画布版本', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await openRestoreConfirmation()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    expect(restoreSnapshot).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: '画布版本' })).toBeInTheDocument()
    expect(confirm).not.toHaveBeenCalled()
  })

  it('确认后异步防重复，成功恢复原返回并关闭外层', async () => {
    const pending = deferred<Awaited<ReturnType<typeof restoreSnapshot>>>()
    vi.mocked(restoreSnapshot).mockReturnValue(pending.promise)
    const onClose = vi.fn()
    const loadFromServer = vi.spyOn(useCanvasStore.getState(), 'loadFromServer').mockImplementation(() => {})
    render(<SnapshotDialog onClose={onClose} />)
    fireEvent.click(await screen.findByRole('button', { name: '回滚' }))
    const dialog = await screen.findByRole('dialog', { name: '回滚画布版本' })
    expect(dialog).toHaveTextContent('回滚到「初稿」？当前未保存的修改会被覆盖。')

    fireEvent.click(screen.getByRole('button', { name: '确认回滚' }))
    fireEvent.click(screen.getByRole('button', { name: '回滚中…' }))
    expect(restoreSnapshot).toHaveBeenCalledTimes(1)
    expect(restoreSnapshot).toHaveBeenCalledWith('canvas-1', 'snapshot-1')

    await act(async () => { pending.resolve(restored) })
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(loadFromServer).toHaveBeenCalledWith(restored)
  })

  it('异步失败保留原始错误，外层与确认弹窗都可继续操作', async () => {
    const pending = deferred<Awaited<ReturnType<typeof restoreSnapshot>>>()
    vi.mocked(restoreSnapshot).mockReturnValue(pending.promise)
    await openRestoreConfirmation()
    fireEvent.click(screen.getByRole('button', { name: '确认回滚' }))

    await act(async () => { pending.reject(new Error('服务端：快照内容损坏')) })

    expect(await screen.findByRole('alert')).toHaveTextContent('服务端：快照内容损坏')
    expect(screen.getByRole('dialog', { name: '回滚画布版本' })).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: '画布版本' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '确认回滚' })).toBeEnabled()
  })

  it('点击遮罩关闭画布版本弹窗，按回车直接保存当前版本', async () => {
    const onClose = vi.fn()
    render(<SnapshotDialog onClose={onClose} />)
    const input = await screen.findByLabelText('版本备注')

    fireEvent.change(input, { target: { value: '定稿' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(saveSnapshot).toHaveBeenCalledWith('canvas-1', '定稿'))

    fireEvent.click(screen.getByRole('dialog', { name: '画布版本' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
