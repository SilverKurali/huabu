import type { CanvasNodeData } from '@huabu/shared'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useCanvasStore } from '@/store/canvas'

import { ImageResultVersions } from './ImageResultVersions'
import { NodeBody } from './NodeBody'

const data = (): CanvasNodeData => ({
  kind: 'image',
  title: '海报',
  status: 'succeeded',
  assetId: 'asset-b',
  resultVersions: [
    { assetId: 'asset-a', taskId: 'task-a' },
    { assetId: 'asset-b', taskId: 'task-b' },
  ],
})

let testSequence = 0
let urlSequence = 0
let fetcher: ReturnType<typeof vi.fn>

describe('图片结果版本', () => {
  beforeEach(() => {
    localStorage.setItem('huabu_token', `image-versions-${++testSequence}`)
    urlSequence = 0
    fetcher = vi.fn().mockImplementation(() => Promise.resolve(
      new Response(new Blob(['image'], { type: 'image/png' }), {
        headers: { 'content-type': 'image/png' },
      }),
    ))
    vi.stubGlobal('fetch', fetcher)
    vi.stubGlobal('URL', Object.assign(class extends URL {}, {
      createObjectURL: vi.fn(() => `blob:asset-${++urlSequence}`),
      revokeObjectURL: vi.fn(),
    }))
    useCanvasStore.setState({
      nodes: [{ id: 'node-1', type: 'image', position: { x: 0, y: 0 }, data: data() }],
      edges: [],
      groups: [],
    })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('切换版本只更新当前 assetId，不新增版本', () => {
    const update = vi.spyOn(useCanvasStore.getState(), 'updateNodeData')
    render(<ImageResultVersions nodeId="node-1" data={data()} />)

    expect(screen.getByRole('button', { name: 'V2' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'V1' }))
    expect(update).toHaveBeenCalledWith('node-1', { assetId: 'asset-a' })
  })

  it('双图对比可交换左右版本且不改变当前选择，Esc 关闭', async () => {
    const update = vi.spyOn(useCanvasStore.getState(), 'updateNodeData')
    render(<ImageResultVersions nodeId="node-1" data={data()} />)

    fireEvent.click(screen.getByRole('button', { name: '对比' }))
    expect(screen.getByRole('dialog', { name: '海报：结果版本对比' })).toBeInTheDocument()
    expect(await screen.findByRole('img', { name: '左侧 版本 1' })).toHaveAttribute('src', 'blob:asset-1')
    expect(await screen.findByRole('img', { name: '右侧 版本 2' })).toHaveAttribute('src', 'blob:asset-2')

    fireEvent.click(screen.getByRole('button', { name: '交换左右版本' }))
    expect(screen.getByRole('img', { name: '左侧 版本 2' })).toHaveAttribute('src', 'blob:asset-2')
    expect(screen.getByRole('img', { name: '右侧 版本 1' })).toHaveAttribute('src', 'blob:asset-1')
    expect(update).not.toHaveBeenCalled()

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('当前是 V1 时默认对比 V2 与 V1，而不是左右相同', async () => {
    const current = { ...data(), assetId: 'asset-a' }
    render(<ImageResultVersions nodeId="node-1" data={current} />)

    fireEvent.click(screen.getByRole('button', { name: '对比' }))
    expect(await screen.findByRole('img', { name: '左侧 版本 2' })).toBeInTheDocument()
    expect(await screen.findByRole('img', { name: '右侧 版本 1' })).toBeInTheDocument()
  })

  it('节点和对比弹窗共享下载，左右交换与 V1 → V2 → V1 都不新增请求', async () => {
    const current = { ...data(), assetId: 'asset-a' }
    const view = (nodeData: CanvasNodeData) => (
      <>
        <NodeBody nodeId="node-1" data={nodeData} creative />
        <ImageResultVersions nodeId="node-1" data={nodeData} />
      </>
    )
    const { rerender } = render(view(current))
    expect(await screen.findByRole('img', { name: '海报' })).toHaveAttribute('src', 'blob:asset-1')

    fireEvent.click(screen.getByRole('button', { name: '对比' }))
    expect(await screen.findByRole('img', { name: '左侧 版本 2' })).toHaveAttribute('src', 'blob:asset-2')
    expect(await screen.findByRole('img', { name: '右侧 版本 1' })).toHaveAttribute('src', 'blob:asset-1')
    expect(fetcher).toHaveBeenCalledTimes(2)

    fireEvent.click(screen.getByRole('button', { name: '交换左右版本' }))
    expect(screen.getByRole('img', { name: '左侧 版本 1' })).toHaveAttribute('src', 'blob:asset-1')
    expect(screen.getByRole('img', { name: '右侧 版本 2' })).toHaveAttribute('src', 'blob:asset-2')
    expect(fetcher).toHaveBeenCalledTimes(2)

    rerender(view({ ...current, assetId: 'asset-b' }))
    expect(await screen.findByRole('img', { name: '海报' })).toHaveAttribute('src', 'blob:asset-2')
    rerender(view(current))
    expect(await screen.findByRole('img', { name: '海报' })).toHaveAttribute('src', 'blob:asset-1')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('taskId、queued、running 任一生成中状态都禁用切换，工具条不参与拖拽和平移', () => {
    const update = vi.spyOn(useCanvasStore.getState(), 'updateNodeData')
    const { container, rerender } = render(<ImageResultVersions nodeId="node-1" data={data()} />)
    expect(container.firstElementChild).toHaveClass('nc-versions', 'nodrag', 'nopan')

    for (const patch of [
      { taskId: 'task-active' },
      { status: 'queued' as const },
      { status: 'running' as const },
    ]) {
      rerender(<ImageResultVersions nodeId="node-1" data={{ ...data(), ...patch }} />)
      const button = screen.getByRole('button', { name: 'V1' })
      expect(button).toBeDisabled()
      expect(button).toHaveAttribute('title', '本次生成结束后可切换历史版本')
      fireEvent.click(button)
    }
    expect(update).not.toHaveBeenCalled()
  })

  it('对比弹窗挂载收焦，重渲染不抢焦，关闭回对比按钮', () => {
    const current = data()
    const { rerender } = render(<ImageResultVersions nodeId="node-1" data={current} />)
    const opener = screen.getByRole('button', { name: '对比' })
    opener.focus()
    fireEvent.click(opener)
    const dialog = screen.getByRole('dialog', { name: '海报：结果版本对比' })
    expect(dialog.contains(document.activeElement)).toBe(true)

    const right = screen.getByRole('combobox', { name: '右侧版本' })
    right.focus()
    rerender(<ImageResultVersions nodeId="node-1" data={{ ...current, title: '新海报' }} />)
    expect(right).toHaveFocus()

    fireEvent.keyDown(right, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
  })

  it('对比弹窗 Tab / Shift+Tab 首尾循环，portal 选项不算焦点外泄', () => {
    render(<ImageResultVersions nodeId="node-1" data={data()} />)
    fireEvent.click(screen.getByRole('button', { name: '对比' }))
    const close = screen.getByRole('button', { name: '关闭版本对比' })
    const left = screen.getByRole('combobox', { name: '左侧版本' })
    const right = screen.getByRole('combobox', { name: '右侧版本' })

    right.focus()
    fireEvent.keyDown(right, { key: 'Tab' })
    expect(close).toHaveFocus()
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
    expect(right).toHaveFocus()

    fireEvent.click(left)
    const option = screen.getByRole('option', { name: '版本 1' })
    expect(option).toHaveFocus()
    fireEvent.keyDown(option, { key: 'Tab' })
    expect(left).toHaveFocus()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('嵌套 Select 先消费 Esc，defaultPrevented 的 Esc 不再关闭对比窗', () => {
    render(<ImageResultVersions nodeId="node-1" data={data()} />)
    fireEvent.click(screen.getByRole('button', { name: '对比' }))
    const left = screen.getByRole('combobox', { name: '左侧版本' })
    fireEvent.click(left)

    fireEvent.keyDown(screen.getByRole('option', { name: '版本 1' }), { key: 'Escape' })
    expect(left).toHaveFocus()
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    const prevented = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    prevented.preventDefault()
    fireEvent(left, prevented)
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    fireEvent.keyDown(left, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('单版本不显示版本工具条', () => {
    const single = { ...data(), resultVersions: [{ assetId: 'asset-a' }] }
    const { container } = render(<ImageResultVersions nodeId="node-1" data={single} />)
    expect(container).toBeEmptyDOMElement()
  })
})
