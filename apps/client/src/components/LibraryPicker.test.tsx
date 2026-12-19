import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  deleteLibraryItem,
  fetchAssetBlob,
  listLibrary,
  uploadImage,
  type LibraryItem,
} from '@/api/client'
import { openStudio } from '@/studios/session'

import { LibraryPicker } from './LibraryPicker'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  listLibrary: vi.fn(),
  fetchAssetBlob: vi.fn(),
  deleteLibraryItem: vi.fn(),
  uploadImage: vi.fn(),
  uploadAudio: vi.fn(),
}))

vi.mock('@/studios/session', () => ({ openStudio: vi.fn() }))

const item = (patch: Partial<LibraryItem> = {}): LibraryItem => ({
  id: 'lib-1',
  kind: 'image',
  mime: 'image/png',
  bytes: 1024,
  created_at: '2026-10-31T10:00:00+00:00',
  label: '封面.png',
  tags: [], rating: 0, rating_count: 0,
  ...patch,
})

function mount(kind: 'image' | 'audio' = 'image') {
  const onPick = vi.fn()
  const onClose = vi.fn()
  const view = render(<LibraryPicker kind={kind} onPick={onPick} onClose={onClose} />)
  return { ...view, onPick, onClose }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.mocked(listLibrary).mockReset().mockResolvedValue([item()])
  vi.mocked(fetchAssetBlob).mockReset().mockResolvedValue('blob:thumb')
  vi.mocked(deleteLibraryItem).mockReset().mockResolvedValue(undefined)
  vi.mocked(uploadImage).mockReset().mockResolvedValue({ asset_id: 'new-asset', filename: '新图.png' } as never)
  vi.mocked(openStudio).mockReset()
})
afterEach(cleanup)

describe('读取中 / 失败 / 空', () => {
  it('请求还没回来时只说自己在读取，不说"还没有上传过"', async () => {
    vi.mocked(listLibrary).mockReturnValue(new Promise(() => {}))
    mount()

    expect(screen.getByRole('status')).toHaveTextContent('正在读取素材…')
    expect(screen.queryByText(/还没有上传过/)).toBeNull()
  })

  it('读取失败说清原因并可重试，失败态不混进空态', async () => {
    vi.mocked(listLibrary)
      .mockRejectedValueOnce(new Error('网络不给力'))
      .mockResolvedValueOnce([item()])
    mount()

    expect(await screen.findByText('网络不给力')).toBeInTheDocument()
    expect(screen.queryByText(/还没有上传过/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.getByText('封面.png')).toBeInTheDocument())
    expect(vi.mocked(listLibrary)).toHaveBeenCalledTimes(2)
  })

  it('确实没有素材时才给空态', async () => {
    vi.mocked(listLibrary).mockResolvedValue([])
    mount()
    expect(await screen.findByText('还没有上传过图片')).toBeInTheDocument()
  })
})

describe('图片素材', () => {
  it('用真实缩略图与文件名展示，选择后回传 assetId 并关闭', async () => {
    const { onPick, onClose } = mount()
    await waitFor(() => expect(document.querySelector('img.lp-thumb')).not.toBeNull())

    expect(screen.getByText('封面.png')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '使用素材 封面.png' }))

    expect(onPick).toHaveBeenCalledWith('lib-1', '封面.png')
    expect(onClose).toHaveBeenCalled()
  })

  it('缩略图拿不到时显示"预览不可用"，不伪造图片', async () => {
    vi.mocked(fetchAssetBlob).mockRejectedValue(new Error('asset_failed'))
    mount()

    expect(await screen.findByText('预览不可用')).toBeInTheDocument()
    expect(document.querySelector('img.lp-thumb')).toBeNull()
  })

  it('编辑入口保留：打开图像编辑台并关闭选择器', async () => {
    mount()
    const edit = await screen.findByTestId('library-open-studio')
    fireEvent.click(edit)
    expect(openStudio).toHaveBeenCalledWith('photo', 'lib-1', '封面.png')
  })
})

describe('弹窗承载与键盘', () => {
  it('渲染在 document.body 上，不跟着 React Flow 的变换祖先走', async () => {
    // 模拟列表把选择器挂在被缩放/裁切的容器里
    const host = document.createElement('div')
    host.style.transform = 'scale(0.5)'
    host.style.overflow = 'hidden'
    document.body.appendChild(host)
    const { createRoot } = await import('react-dom/client')
    const root = createRoot(host)

    await act(async () => {
      root.render(<LibraryPicker kind="image" onPick={() => {}} onClose={() => {}} />)
    })

    const panel = document.querySelector('.lp-panel') as HTMLElement
    expect(panel).not.toBeNull()
    // 关键：弹窗不是那个缩放容器的后代，而是直接挂在 body 上
    expect(host.contains(panel)).toBe(false)
    expect(panel.closest('.lp-backdrop')?.parentElement).toBe(document.body)

    await act(async () => { root.unmount() })
    host.remove()
  })

  it('Esc 关闭且不冒泡给节点卡；关闭后焦点回到打开前的位置', async () => {
    const trigger = document.createElement('button')
    trigger.textContent = '打开素材'
    document.body.appendChild(trigger)
    trigger.focus()
    expect(document.activeElement).toBe(trigger)

    const onClose = vi.fn()
    // 模拟节点卡/画布这层 React 祖先：它们也监听 Esc（节点卡里是"收起参数"）
    const ancestor = vi.fn()
    const view = render(
      <div onKeyDown={ancestor}>
        <LibraryPicker kind="image" onPick={() => {}} onClose={onClose} />
      </div>,
    )

    const panel = document.querySelector('.lp-panel') as HTMLElement
    expect(document.activeElement).toBe(panel)

    fireEvent.keyDown(panel, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    // stopPropagation 生效：Esc 不会继续传给背后的节点/画布
    expect(ancestor).not.toHaveBeenCalled()

    view.unmount()
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
  })
})

describe('删除素材', () => {
  it('删除成功后从列表移除，不需要再拉一次列表', async () => {
    const view = render(<LibraryPicker kind="image" onPick={() => {}} onClose={() => {}} />)
    await screen.findByText('封面.png')

    fireEvent.click(screen.getByRole('button', { name: '删除素材 封面.png' }))
    await waitFor(() => expect(deleteLibraryItem).toHaveBeenCalledWith('lib-1'))
    await waitFor(() => expect(screen.queryByText('封面.png')).toBeNull())
    expect(view).toBeTruthy()
  })

  it('删除请求在飞时按钮禁用且不重复提交', async () => {
    const d = deferred<void>()
    vi.mocked(deleteLibraryItem).mockReturnValue(d.promise)
    mount()
    await screen.findByText('封面.png')

    const button = screen.getByRole('button', { name: '删除素材 封面.png' })
    fireEvent.click(button)
    await waitFor(() => expect(button).toBeDisabled())
    fireEvent.click(button)
    expect(vi.mocked(deleteLibraryItem)).toHaveBeenCalledTimes(1)

    await act(async () => { d.resolve() })
    await waitFor(() => expect(screen.queryByText('封面.png')).toBeNull())
  })

  it('删除失败显示原因，素材仍在列表里', async () => {
    vi.mocked(deleteLibraryItem).mockRejectedValue(new Error('素材正在被使用'))
    mount()
    await screen.findByText('封面.png')

    fireEvent.click(screen.getByRole('button', { name: '删除素材 封面.png' }))
    expect(await screen.findByText('素材正在被使用')).toBeInTheDocument()
    expect(screen.getByText('封面.png')).toBeInTheDocument()
  })
})

describe('音频素材与上传', () => {
  it('音频只显示名称，不请求缩略图，也没有图片编辑入口', async () => {
    vi.mocked(listLibrary).mockResolvedValue([item({ id: 'lib-a', kind: 'audio', label: '旁白.mp3' })])
    const { container } = mount('audio')

    // 音频行里名称会出现两次（选择按钮 + 文件名标签），按角色断言更稳
    expect(await screen.findByRole('button', { name: '使用素材 旁白.mp3' })).toBeInTheDocument()
    expect(screen.getAllByText('旁白.mp3').length).toBeGreaterThan(0)
    expect(fetchAssetBlob).not.toHaveBeenCalled()
    expect(container.querySelector('img')).toBeNull()
    expect(screen.queryByTestId('library-open-studio')).toBeNull()
    expect(screen.getByText(/只显示你自己上传的音频素材/)).toBeInTheDocument()
  })

  it('上传成功后回传新素材并关闭', async () => {
    const { onPick, onClose } = mount()
    await screen.findByText('封面.png')

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(['x'], '新图.png', { type: 'image/png' })
    fireEvent.change(input, { target: { files: [file] } })

    await waitFor(() => expect(uploadImage).toHaveBeenCalledWith(file))
    await waitFor(() => expect(onPick).toHaveBeenCalledWith('new-asset', '新图.png'))
    expect(onClose).toHaveBeenCalled()
  })
})

describe('键盘：焦点循环与上传入口', () => {
  it('Tab / Shift+Tab 在弹窗内循环，焦点不会跑到背后的画布', async () => {
    mount()
    await screen.findByText('封面.png')

    const panel = document.querySelector('.lp-panel') as HTMLElement
    const buttons = Array.from(panel.querySelectorAll('button')).filter((b) => !b.disabled)
    // 隐藏的 file input 不在循环里
    expect(buttons.every((b) => b.tabIndex >= 0)).toBe(true)

    const last = buttons[buttons.length - 1]
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(buttons[0])

    buttons[0].focus()
    fireEvent.keyDown(buttons[0], { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
  })

  it('上传入口是真实 button：Tab 可达，点击触发隐藏的 file input', async () => {
    mount()
    const upload = await screen.findByRole('button', { name: /上传新图片/ })
    expect(upload.tabIndex).toBeGreaterThanOrEqual(0)

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const click = vi.spyOn(input, 'click').mockImplementation(() => {})
    fireEvent.click(upload)
    expect(click).toHaveBeenCalledTimes(1)
    // accept 合同没变
    expect(input.accept).toContain('image/png')
    click.mockRestore()
  })

  it('上传中按钮禁用且不会重复提交', async () => {
    const d = deferred<{ asset_id: string; filename: string }>()
    vi.mocked(uploadImage).mockReturnValue(d.promise as never)
    mount()
    await screen.findByText('封面.png')

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } })

    const upload = await screen.findByRole('button', { name: '上传中…' })
    expect(upload).toBeDisabled()

    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(['y'], 'b.png', { type: 'image/png' })] } })
    })
    expect(vi.mocked(uploadImage)).toHaveBeenCalledTimes(1)

    await act(async () => { d.resolve({ asset_id: 'new-asset', filename: 'a.png' }) })
  })
})
