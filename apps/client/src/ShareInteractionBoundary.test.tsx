import type { ReactNode } from 'react'

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ReactFlowProvider } from '@xyflow/react'

import App from '@/App'
import { listModels } from '@/api/client'
import { Dock } from '@/canvas/Dock'
import { RunBar } from '@/canvas/RunBar'
import { useRunner } from '@/canvas/runnerStore'
import { StoryboardDialog } from '@/canvas/storyboard/StoryboardDialog'
import AudioTransformDialog from '@/canvas/transform/AudioTransformDialog'
import DramaPresetDialog from '@/canvas/preset/DramaPresetDialog'
import { Select } from '@/components/Select'
import { Onboarding } from '@/onboarding/Onboarding'
import { useProjectStore } from '@/project/store'
import { useCanvasStore, type CanvasNode } from '@/store/canvas'
import { StudioMenu } from '@/studios/StudioMenu'

vi.mock('@/pages/Login', () => ({
  default: () => <button>登录入口</button>,
}))
vi.mock('@/pages/ShareView', async () => {
  const { useState } = await import('react')
  return {
    default: ({ token }: { token: string }) => {
      const [draft, setDraft] = useState('')
      const [clicks, setClicks] = useState(0)
      return (
        <div>
          <h1>公开分享 {token}</h1>
          <input
            aria-label="分享评论草稿"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <button onClick={() => setClicks((value) => value + 1)}>分享按钮 {clicks}</button>
        </div>
      )
    },
  }
})
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listModels: vi.fn(),
}))
vi.mock('@/studios/session', () => ({ openStudio: vi.fn() }))

function changeHash(hash: string) {
  act(() => {
    window.history.replaceState(null, '', hash || '/')
    fireEvent(window, new HashChangeEvent('hashchange'))
  })
}

function renderBeforeShare(ui: ReactNode) {
  window.history.replaceState(null, '', '/')
  return render(<>{ui}<App /></>)
}

function renderHiddenWithShare(ui: ReactNode) {
  return render(
    <>
      <div style={{ display: 'none' }}>{ui}</div>
      <App />
    </>,
  )
}

beforeEach(() => {
  window.history.replaceState(null, '', '#/share/work-a')
  localStorage.clear()
  useProjectStore.setState({
    view: 'canvas', projects: [], projectId: null, canvases: [], canvasId: null,
    loading: false, error: '',
  })
  useCanvasStore.setState({
    nodes: [], edges: [], groups: [], canvasId: 'canvas-1', placement: null,
    viewport: { x: 0, y: 0, zoom: 1 }, dirty: false,
  })
  useRunner.getState().reset()
  vi.mocked(listModels).mockReset().mockResolvedValue([])
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.history.replaceState(null, '', '/')
})

describe('分享统一交互边界', () => {
  it('分享内 bubble 不到 window/document，按钮输入与默认行为保留，返回后监听恢复', () => {
    const windowKey = vi.fn()
    const documentKey = vi.fn()
    const windowMouse = vi.fn()
    const documentMouse = vi.fn()
    const windowPaste = vi.fn()
    const documentPaste = vi.fn()
    window.addEventListener('keydown', windowKey)
    document.addEventListener('keydown', documentKey)
    window.addEventListener('mousedown', windowMouse)
    document.addEventListener('mousedown', documentMouse)
    window.addEventListener('paste', windowPaste)
    document.addEventListener('paste', documentPaste)
    try {
      render(<App />)
      const input = screen.getByLabelText('分享评论草稿')
      const button = screen.getByRole('button', { name: '分享按钮 0' })
      input.focus()
      expect(input).toHaveFocus()

      const key = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      input.dispatchEvent(key)
      const mouse = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
      button.dispatchEvent(mouse)
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      input.dispatchEvent(paste)

      expect(key.defaultPrevented).toBe(false)
      expect(mouse.defaultPrevented).toBe(false)
      expect(paste.defaultPrevented).toBe(false)
      expect(windowKey).not.toHaveBeenCalled()
      expect(documentKey).not.toHaveBeenCalled()
      expect(windowMouse).not.toHaveBeenCalled()
      expect(documentMouse).not.toHaveBeenCalled()
      expect(windowPaste).not.toHaveBeenCalled()
      expect(documentPaste).not.toHaveBeenCalled()

      fireEvent.click(button)
      expect(screen.getByRole('button', { name: '分享按钮 1' })).toBeInTheDocument()
      fireEvent.change(input, { target: { value: '仍可输入' } })
      expect(input).toHaveValue('仍可输入')

      changeHash('')
      fireEvent.keyDown(screen.getByText('登录入口'), { key: 'Escape' })
      expect(windowKey).toHaveBeenCalledTimes(1)
      expect(documentKey).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('keydown', windowKey)
      document.removeEventListener('keydown', documentKey)
      window.removeEventListener('mousedown', windowMouse)
      document.removeEventListener('mousedown', documentMouse)
      window.removeEventListener('paste', windowPaste)
      document.removeEventListener('paste', documentPaste)
    }
  })

  it('原生 showModal 打开分享，cancel 清 hash 并 close 恢复', async () => {
    const showModal = vi.spyOn(HTMLDialogElement.prototype, 'showModal')
    const close = vi.spyOn(HTMLDialogElement.prototype, 'close')
    render(<App />)
    const dialog = screen.getByTestId('share-focus') as HTMLDialogElement

    expect(dialog.tagName).toBe('DIALOG')
    expect(showModal).toHaveBeenCalledTimes(1)
    expect(dialog.open).toBe(true)

    const cancel = new Event('cancel', { cancelable: true })
    fireEvent(dialog, cancel)

    expect(cancel.defaultPrevented).toBe(true)
    expect(window.location.hash).toBe('')
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    expect(dialog.open).toBe(false)
    expect(screen.getByText('登录入口')).toBeInTheDocument()
  })

  it('预开 Select 与音频 portal 后进分享，modal 保留状态并在返回恢复焦点', () => {
    const onClose = vi.fn()
    const source: CanvasNode = {
      id: 'audio-1', type: 'audio', position: { x: 0, y: 0 },
      data: { kind: 'audio', title: '音频', status: 'succeeded', assetId: 'asset-1' },
    }
    renderBeforeShare(
      <>
        <Select
          ariaLabel="画面比例"
          value="4:3"
          options={[{ value: '4:3', label: '4:3' }, { value: '1:1', label: '1:1' }]}
          onChange={() => {}}
        />
        <AudioTransformDialog source={source} onClose={onClose} />
      </>,
    )
    fireEvent.click(screen.getByRole('combobox', { name: '画面比例' }))
    const duration = screen.getByLabelText('裁剪时长')
    fireEvent.change(duration, { target: { value: '5' } })
    duration.focus()

    changeHash('#/share/work-a')

    const modal = screen.getByTestId('share-focus') as HTMLDialogElement
    expect(modal.tagName).toBe('DIALOG')
    expect(modal.open).toBe(true)
    expect(modal.parentElement).toBe(document.body)
    expect(modal.closest('[inert]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '分享按钮 0' }))
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: '音频裁剪/变速' })).toBeInTheDocument()

    changeHash('')

    expect(modal.open).toBe(false)
    expect(modal.parentElement).toBe(document.body)
    expect(modal.closest('[inert]')).toBeNull()
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    expect(duration).toHaveValue(5)
    expect(duration).toHaveFocus()
  })

  it('预开内联弹窗后进分享，分享永久 portal 到 body 且自身与祖先不被 inert', () => {
    renderBeforeShare(<DramaPresetDialog onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: '爆款题材预设' })).toBeInTheDocument()

    changeHash('#/share/work-a')
    const modal = screen.getByTestId('share-focus') as HTMLDialogElement
    expect(modal.parentElement).toBe(document.body)
    expect(modal.closest('[inert]')).toBeNull()
    expect(modal).toHaveAttribute('data-dialog-inert-exempt', 'true')

    changeHash('')
    expect(modal.parentElement).toBe(document.body)
    expect(modal.closest('[inert]')).toBeNull()
    expect(screen.getByRole('dialog', { name: '爆款题材预设' })).toBeInTheDocument()
  })

  it('分享 Escape 不关闭分镜或丢草稿，hash 返回后恢复', () => {
    const onClose = vi.fn()
    renderHiddenWithShare(<StoryboardDialog origin={{ x: 0, y: 0 }} onClose={onClose} />)
    fireEvent.change(screen.getByTestId('storyboard-script'), { target: { value: '保留草稿' } })

    fireEvent.keyDown(screen.getByLabelText('分享评论草稿'), { key: 'Escape' })

    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('storyboard-script')).toHaveValue('保留草稿')

    changeHash('')
    fireEvent.keyDown(screen.getByText('登录入口'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('分享 Enter 不推进隐藏引导，hash 返回后恢复', () => {
    const onFinish = vi.fn()
    renderHiddenWithShare(<Onboarding onFinish={onFinish} />)

    fireEvent.keyDown(screen.getByLabelText('分享评论草稿'), { key: 'Enter' })

    expect(screen.getByText('欢迎来到画布')).toBeInTheDocument()
    expect(onFinish).not.toHaveBeenCalled()

    changeHash('')
    fireEvent.keyDown(screen.getByText('登录入口'), { key: 'Enter' })
    expect(screen.getByText('欢迎来到画布')).toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: 'Enter' })
    expect(screen.getByText('第一步：添加节点')).toBeInTheDocument()
  })

  it('分享外点不关 Studio 菜单，hash 返回后恢复', () => {
    renderHiddenWithShare(<StudioMenu />)
    fireEvent.click(screen.getByTestId('studio-menu-trigger'))
    expect(screen.getByRole('menu', { name: '工作台', hidden: true })).toBeInTheDocument()

    fireEvent.mouseDown(screen.getByLabelText('分享评论草稿'))

    expect(screen.getByRole('menu', { name: '工作台', hidden: true })).toBeInTheDocument()

    changeHash('')
    fireEvent.mouseDown(screen.getByText('登录入口'))
    expect(screen.queryByRole('menu', { name: '工作台', hidden: true })).toBeNull()
  })

  it('分享外点不关 Dock 菜单，hash 返回后恢复', () => {
    renderHiddenWithShare(
      <ReactFlowProvider>
        <Dock />
      </ReactFlowProvider>,
    )
    fireEvent.click(screen.getByTitle('添加节点'))
    expect(screen.getByLabelText('添加内容')).toBeInTheDocument()

    fireEvent.mouseDown(screen.getByLabelText('分享评论草稿'))

    expect(screen.getByLabelText('添加内容')).toBeInTheDocument()

    changeHash('')
    fireEvent.mouseDown(screen.getByText('登录入口'))
    expect(screen.queryByLabelText('添加内容')).toBeNull()
  })

  it('分享外点不关 RunBar 失败项，hash 返回后恢复', () => {
    useRunner.setState({ running: false, failed: ['失败一'], failureItems: [{ reason: '失败一' }] })
    renderHiddenWithShare(<RunBar />)
    fireEvent.click(screen.getByRole('button', { name: '1 个失败', hidden: true }))
    expect(screen.getByRole('dialog', { name: '失败项', hidden: true })).toBeInTheDocument()

    fireEvent.mouseDown(screen.getByLabelText('分享评论草稿'))

    expect(screen.getByRole('dialog', { name: '失败项', hidden: true })).toBeInTheDocument()

    changeHash('')
    fireEvent.mouseDown(screen.getByText('登录入口'))
    expect(screen.queryByRole('dialog', { name: '失败项', hidden: true })).toBeNull()
  })

  it('Select 的 scroll capture 在分享内不重排，hash 返回后恢复', () => {
    renderHiddenWithShare(
      <Select
        ariaLabel="画面比例"
        value="4:3"
        options={[{ value: '4:3', label: '4:3' }, { value: '1:1', label: '1:1' }]}
        onChange={() => {}}
      />,
    )
    const trigger = screen.getByRole('combobox', { name: '画面比例', hidden: true })
    const rect = vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      left: 10, right: 110, top: 80, bottom: 100, width: 100, height: 20,
    } as DOMRect)
    fireEvent.click(trigger)
    const listbox = screen.getByRole('listbox', { hidden: true })
    const initialTop = listbox.style.top
    rect.mockReturnValue({
      left: 10, right: 110, top: 180, bottom: 200, width: 100, height: 20,
    } as DOMRect)

    fireEvent.scroll(screen.getByTestId('share-focus'))

    expect(listbox.style.top).toBe(initialTop)

    changeHash('')
    fireEvent.scroll(screen.getByText('登录入口'))
    expect(listbox.style.top).not.toBe(initialTop)
  })

  it('Select 在 document 根滚动时也跳过重排，返回后恢复', () => {
    renderHiddenWithShare(
      <Select
        ariaLabel="画面比例"
        value="4:3"
        options={[{ value: '4:3', label: '4:3' }, { value: '1:1', label: '1:1' }]}
        onChange={() => {}}
      />,
    )
    const trigger = screen.getByRole('combobox', { name: '画面比例', hidden: true })
    const rect = vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      left: 10, right: 110, top: 80, bottom: 100, width: 100, height: 20,
    } as DOMRect)
    fireEvent.click(trigger)
    const listbox = screen.getByRole('listbox', { hidden: true })
    const initialTop = listbox.style.top
    rect.mockReturnValue({
      left: 10, right: 110, top: 180, bottom: 200, width: 100, height: 20,
    } as DOMRect)

    fireEvent.scroll(document)

    expect(listbox.style.top).toBe(initialTop)

    changeHash('')
    fireEvent.scroll(document)
    expect(listbox.style.top).not.toBe(initialTop)
  })

  it('Select 的 document capture 外点也不关闭，hash 返回后恢复', () => {
    renderHiddenWithShare(
      <Select
        ariaLabel="画面比例"
        value="4:3"
        options={[{ value: '4:3', label: '4:3' }, { value: '1:1', label: '1:1' }]}
        onChange={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('combobox', { name: '画面比例', hidden: true }))
    expect(screen.getByRole('listbox', { hidden: true })).toBeInTheDocument()

    fireEvent.mouseDown(screen.getByLabelText('分享评论草稿'))

    expect(screen.getByRole('listbox', { hidden: true })).toBeInTheDocument()

    changeHash('')
    fireEvent.mouseDown(screen.getByText('登录入口'))
    expect(screen.queryByRole('listbox', { hidden: true })).toBeNull()
  })
})
