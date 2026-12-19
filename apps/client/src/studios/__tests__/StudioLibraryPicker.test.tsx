import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { LibraryItem, LibraryCatalogPage } from '@/api/client'
import type { StudioFile } from '@/studios/types'

const fetchLibraryCatalog = vi.fn()
const fetchAssetBlobData = vi.fn()
const useAssetMock = vi.fn()

vi.mock('@/api/client', () => ({
  fetchLibraryCatalog: (...args: unknown[]) => fetchLibraryCatalog(...args),
  fetchAssetBlobData: (...args: unknown[]) => fetchAssetBlobData(...args),
}))

vi.mock('@/api/useAsset', () => ({
  useAsset: (assetId?: string) => useAssetMock(assetId),
}))

const { StudioLibraryPicker } = await import('@/studios/StudioLibraryPicker')

const items: LibraryItem[] = [
  { id: 'img1', kind: 'image', mime: 'image/png', bytes: 100, created_at: '2026-01-01T00:00:00Z', label: '海报.png', tags: [], rating: 0, rating_count: 0 },
  { id: 'vid1', kind: 'video', mime: 'video/mp4', bytes: 200, created_at: '2026-01-01T00:00:00Z', label: '成片.mp4', tags: [], rating: 0, rating_count: 0 },
  { id: 'aud1', kind: 'audio', mime: 'audio/mp3', bytes: 50, created_at: '2026-01-01T00:00:00Z', label: '旁白.mp3', tags: [], rating: 0, rating_count: 0 },
]

function page(): LibraryCatalogPage {
  return { items, total: items.length, page: 1, page_size: 100 }
}

function catalogPage(
  entries: LibraryItem[],
  overrides: Partial<Omit<LibraryCatalogPage, 'items'>> = {},
): LibraryCatalogPage {
  return {
    items: entries,
    total: overrides.total ?? entries.length,
    page: overrides.page ?? 1,
    page_size: overrides.page_size ?? 48,
  }
}

function image(id: string, label: string): LibraryItem {
  return { ...items[0]!, id, label }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

beforeEach(() => {
  fetchLibraryCatalog.mockReset()
  fetchAssetBlobData.mockReset()
  useAssetMock.mockReset()
  useAssetMock.mockImplementation((assetId?: string) => {
    if (assetId?.startsWith('img')) return { type: 'image', url: `blob:${assetId}` }
    if (assetId?.startsWith('vid')) return { type: 'video', url: `blob:${assetId}` }
    return undefined
  })
  fetchLibraryCatalog.mockResolvedValue(page())
})

function FocusHarness({ onClose = () => {} }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>素材库入口</button>
      {open && (
        <StudioLibraryPicker
          kind="photo"
          onConfirm={() => {}}
          onClose={() => {
            onClose()
            setOpen(false)
          }}
        />
      )}
    </>
  )
}

async function openPickerFromKeyboard() {
  const opener = screen.getByRole('button', { name: '素材库入口' })
  opener.focus()
  fireEvent.click(opener)
  const dialog = await screen.findByRole('dialog', { name: '从素材库导入到图片台' })
  return { dialog, opener }
}

describe('StudioLibraryPicker 键盘与焦点', () => {
  it('打开时初始聚焦对话框', async () => {
    render(<FocusHarness />)

    const { dialog } = await openPickerFromKeyboard()

    expect(dialog).toHaveFocus()
  })

  it('Tab 与 Shift+Tab 在弹窗可用控件间循环', async () => {
    render(<FocusHarness />)
    const { dialog } = await openPickerFromKeyboard()
    const close = screen.getByRole('button', { name: '关闭' })
    const cancel = screen.getByRole('button', { name: '取消' })

    cancel.focus()
    fireEvent.keyDown(dialog, { key: 'Tab' })
    expect(close).toHaveFocus()

    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })
    expect(cancel).toHaveFocus()

    dialog.focus()
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })
    expect(cancel).toHaveFocus()
  })

  it('Escape 关闭弹窗且不向宿主冒泡', async () => {
    const onClose = vi.fn()
    const onHostKeyDown = vi.fn()
    render(<div onKeyDown={onHostKeyDown}><FocusHarness onClose={onClose} /></div>)
    const { dialog } = await openPickerFromKeyboard()

    fireEvent.keyDown(dialog, { key: 'Escape' })

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(onHostKeyDown).not.toHaveBeenCalled()
  })

  it('关闭后焦点返回原入口', async () => {
    render(<FocusHarness />)
    const { dialog, opener } = await openPickerFromKeyboard()
    expect(dialog).toHaveFocus()

    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
  })

  it('卸载后焦点返回原入口', async () => {
    const opener = document.createElement('button')
    opener.type = 'button'
    opener.textContent = '素材库入口'
    document.body.appendChild(opener)
    opener.focus()
    const view = render(<StudioLibraryPicker kind="photo" onConfirm={() => {}} onClose={() => {}} />)
    try {
      const dialog = await screen.findByRole('dialog', { name: '从素材库导入到图片台' })
      expect(dialog).toHaveFocus()

      view.unmount()

      expect(opener).toHaveFocus()
    } finally {
      opener.remove()
    }
  })
})

describe('StudioLibraryPicker 目录契约', () => {
  it('每页请求不超过服务端 catalog 的 48 条上限', async () => {
    render(<StudioLibraryPicker kind="photo" onConfirm={() => {}} onClose={() => {}} />)

    expect(await screen.findByText('海报.png')).toBeInTheDocument()
    expect(fetchLibraryCatalog).toHaveBeenCalledWith(expect.objectContaining({
      page: 1,
      page_size: 48,
    }))
  })
})

describe('StudioLibraryPicker 服务端搜索与分页', () => {
  it('输入防抖后携带 q 查询，清空后重新查询全量', async () => {
    const remote = image('img49', '第 49 条远程海报.png')
    fetchLibraryCatalog.mockImplementation(async (query: { q?: string }) => (
      query.q ? catalogPage([remote]) : page()
    ))
    render(<StudioLibraryPicker kind="photo" onConfirm={() => {}} onClose={() => {}} />)
    expect(await screen.findByText('海报.png')).toBeInTheDocument()
    const initialCalls = fetchLibraryCatalog.mock.calls.length
    const search = screen.getByPlaceholderText('按文件名搜索')

    fireEvent.change(search, { target: { value: '远' } })
    fireEvent.change(search, { target: { value: '  远程  ' } })
    expect(fetchLibraryCatalog).toHaveBeenCalledTimes(initialCalls)

    await waitFor(() => expect(fetchLibraryCatalog).toHaveBeenCalledTimes(initialCalls + 1))
    expect(fetchLibraryCatalog.mock.calls.at(-1)?.[0]).toMatchObject({
      q: '远程',
      page: 1,
      page_size: 48,
    })
    expect(await screen.findByText(remote.label)).toBeInTheDocument()
    expect(screen.queryByText('海报.png')).not.toBeInTheDocument()

    fireEvent.change(search, { target: { value: '' } })
    expect(fetchLibraryCatalog).toHaveBeenCalledTimes(initialCalls + 1)
    await waitFor(() => expect(fetchLibraryCatalog).toHaveBeenCalledTimes(initialCalls + 2))
    expect(fetchLibraryCatalog.mock.calls.at(-1)?.[0]).toMatchObject({
      q: undefined,
      page: 1,
    })
    expect(await screen.findByText('海报.png')).toBeInTheDocument()
  })

  it('按 total/page_size 计算总页数，加载后续页时禁用翻页', async () => {
    const remote = image('img49', '第二页素材.png')
    const secondPage = deferred<LibraryCatalogPage>()
    fetchLibraryCatalog.mockImplementation((query: { page?: number }) => (
      query.page === 2
        ? secondPage.promise
        : Promise.resolve(catalogPage([items[0]!], { total: 97, page: 1 }))
    ))
    render(<StudioLibraryPicker kind="photo" onConfirm={() => {}} onClose={() => {}} />)

    expect(await screen.findByText('海报.png')).toBeInTheDocument()
    expect(screen.getByText('第 1/3 页 · 共 97 项')).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('button', { name: '上一页' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下一页' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: '下一页' }))
    expect(screen.getByRole('button', { name: '上一页' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下一页' })).toBeDisabled()
    expect(screen.getByText('正在加载素材…')).toBeInTheDocument()

    await act(async () => {
      secondPage.resolve(catalogPage([remote], { total: 97, page: 2 }))
    })
    expect(await screen.findByText(remote.label)).toBeInTheDocument()
    expect(fetchLibraryCatalog.mock.calls.at(-1)?.[0]).toMatchObject({ page: 2 })
    expect(screen.getByText('第 2/3 页 · 共 97 项')).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('button', { name: '上一页' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '下一页' })).toBeEnabled()
  })

  it('总数收缩导致当前页越界时回到最后有效页重新查询', async () => {
    fetchLibraryCatalog
      .mockResolvedValueOnce(catalogPage([items[0]!], { total: 97, page: 1 }))
      .mockResolvedValueOnce(catalogPage([], { total: 48, page: 2 }))
      .mockResolvedValueOnce(catalogPage([items[0]!], { total: 48, page: 1 }))
    render(<StudioLibraryPicker kind="photo" onConfirm={() => {}} onClose={() => {}} />)
    expect(await screen.findByText('海报.png')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '下一页' }))

    await waitFor(() => expect(fetchLibraryCatalog).toHaveBeenCalledTimes(3))
    expect(fetchLibraryCatalog.mock.calls.map((call) => call[0].page)).toEqual([1, 2, 1])
    expect(await screen.findByText('海报.png')).toBeInTheDocument()
    expect(screen.getByText('第 1/1 页 · 共 48 项')).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('button', { name: '上一页' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下一页' })).toBeDisabled()
  })

  it('快速搜索时晚到的旧响应不会覆盖新结果', async () => {
    const initial = deferred<LibraryCatalogPage>()
    const latest = deferred<LibraryCatalogPage>()
    const remote = image('img49', '最新远程结果.png')
    fetchLibraryCatalog
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(latest.promise)
    render(<StudioLibraryPicker kind="photo" onConfirm={() => {}} onClose={() => {}} />)
    await waitFor(() => expect(fetchLibraryCatalog).toHaveBeenCalledTimes(1))

    fireEvent.change(screen.getByPlaceholderText('按文件名搜索'), { target: { value: '最新' } })
    await waitFor(() => expect(fetchLibraryCatalog).toHaveBeenCalledTimes(2))
    expect(fetchLibraryCatalog.mock.calls[1]?.[0]).toMatchObject({ q: '最新', page: 1 })

    await act(async () => {
      latest.resolve(catalogPage([remote]))
    })
    expect(await screen.findByText(remote.label)).toBeInTheDocument()

    await act(async () => {
      initial.resolve(page())
    })
    expect(screen.getByText(remote.label)).toBeInTheDocument()
    expect(screen.queryByText('海报.png')).not.toBeInTheDocument()
    expect(screen.queryByText('素材列表加载失败')).not.toBeInTheDocument()
  })

  it('跨页保留已选项和勾选顺序', async () => {
    const remote = image('img49', '第二页待导入.png')
    fetchLibraryCatalog.mockImplementation(async (query: { page?: number }) => (
      query.page === 2
        ? catalogPage([remote], { total: 97, page: 2 })
        : catalogPage([items[0]!], { total: 97, page: query.page ?? 1 })
    ))
    render(<StudioLibraryPicker kind="photo" onConfirm={() => {}} onClose={() => {}} />)

    fireEvent.click(await screen.findByRole('button', { name: '选择素材：海报.png' }))
    fireEvent.click(screen.getByRole('button', { name: '下一页' }))
    fireEvent.click(await screen.findByRole('button', { name: `选择素材：${remote.label}` }))
    expect(screen.getByRole('button', { name: '导入工作台（2）' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: '上一页' }))
    expect(await screen.findByText('海报.png')).toBeInTheDocument()
    expect(screen.getByText('✓')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '导入工作台（2）' })).toBeEnabled()
  })
})

describe('StudioLibraryPicker 媒体卡片', () => {
  it('图片从加载状态转为真实缩略图，卡片信息与选择状态彼此独立', async () => {
    useAssetMock.mockImplementation(() => undefined)
    const view = render(<StudioLibraryPicker kind="film" onConfirm={() => {}} onClose={() => {}} />)
    expect(await screen.findByText('海报.png')).toBeInTheDocument()
    expect(screen.getByText('正在加载预览')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()

    useAssetMock.mockImplementation((assetId?: string) => (
      assetId === 'img1' ? { type: 'image', url: 'blob:img1' } : undefined
    ))
    view.rerender(<StudioLibraryPicker kind="film" onConfirm={() => {}} onClose={() => {}} />)

    const thumbnail = await screen.findByRole('img', { name: '海报.png' })
    expect(thumbnail).toHaveAttribute('src', 'blob:img1')
    expect(useAssetMock).toHaveBeenCalledWith('img1')
    expect(screen.getByText('海报.png')).toHaveAttribute('title', '海报.png')
    expect(screen.getByText('图片')).toBeInTheDocument()
    expect(screen.getByText('100 B')).toBeInTheDocument()

    const imageSelect = screen.getByRole('button', { name: '选择素材：海报.png' })
    const videoSelect = screen.getByRole('button', { name: '选择素材：成片.mp4' })
    expect(imageSelect).toHaveAttribute('aria-pressed', 'false')
    expect(videoSelect).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(imageSelect)
    expect(screen.getByRole('button', { name: '取消选择：海报.png' })).toHaveAttribute('aria-pressed', 'true')
    expect(videoSelect).toHaveAttribute('aria-pressed', 'false')
  })

  it('图片解码失败时显示回退而不是伪造图像', async () => {
    render(<StudioLibraryPicker kind="photo" onConfirm={() => {}} onClose={() => {}} />)
    const thumbnail = await screen.findByRole('img', { name: '海报.png' })

    fireEvent.error(thumbnail)

    expect(await screen.findByText('暂不能预览')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.getByText('海报.png')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '选择素材：海报.png' })).toBeEnabled()
  })

  it('视频点击后才加载，可切换单项并关闭，且不自动播放', async () => {
    const secondVideo: LibraryItem = { ...items[1]!, id: 'vid2', label: '第二段.mp4' }
    fetchLibraryCatalog.mockResolvedValue(catalogPage([items[1]!, secondVideo]))
    const { container } = render(<StudioLibraryPicker kind="film" onConfirm={() => {}} onClose={() => {}} />)
    expect(await screen.findByText('成片.mp4')).toBeInTheDocument()
    expect(container.querySelector('video')).toBeNull()
    expect(useAssetMock).not.toHaveBeenCalledWith('vid1')
    expect(useAssetMock).not.toHaveBeenCalledWith('vid2')

    fireEvent.click(screen.getByRole('button', { name: '预览视频：成片.mp4' }))
    await waitFor(() => expect(container.querySelector('video')).toHaveAttribute('src', 'blob:vid1'))
    expect(useAssetMock).toHaveBeenCalledWith('vid1')
    expect(useAssetMock).not.toHaveBeenCalledWith('vid2')
    expect(container.querySelector('video')).toHaveAttribute('controls')
    expect(container.querySelector('video')).toHaveAttribute('preload', 'metadata')
    expect(container.querySelector('video')).not.toHaveAttribute('autoplay')

    fireEvent.click(screen.getByRole('button', { name: '预览视频：第二段.mp4' }))
    await waitFor(() => expect(container.querySelector('video')).toHaveAttribute('src', 'blob:vid2'))
    expect(container.querySelectorAll('video')).toHaveLength(1)
    expect(screen.getByRole('button', { name: '预览视频：成片.mp4' })).toBeInTheDocument()

    const closePreview = screen.getByRole('button', { name: '关闭视频预览：第二段.mp4' })
    closePreview.focus()
    fireEvent.click(closePreview)
    expect(container.querySelector('video')).toBeNull()
    expect(screen.getByRole('button', { name: '预览视频：第二段.mp4' })).toHaveFocus()
  })

  it('视频预览失败仍保留文件信息和可选操作', async () => {
    useAssetMock.mockImplementation((assetId?: string) => (
      assetId === 'vid1' ? { type: 'text', error: '素材加载失败' } : undefined
    ))
    const { container } = render(<StudioLibraryPicker kind="film" onConfirm={() => {}} onClose={() => {}} />)
    expect(await screen.findByText('成片.mp4')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '预览视频：成片.mp4' }))

    expect(await screen.findByText('暂不能预览')).toBeInTheDocument()
    expect(container.querySelector('video')).toBeNull()
    expect(screen.getByText('成片.mp4')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '选择素材：成片.mp4' }))
    expect(screen.getByRole('button', { name: '取消选择：成片.mp4' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('文本或未知类型只显示文件占位和名称，不请求媒体内容', async () => {
    const textItem: LibraryItem = {
      ...items[0]!,
      id: 'text1',
      kind: 'text',
      mime: 'text/plain',
      label: '分镜脚本.txt',
    }
    fetchLibraryCatalog.mockResolvedValue(catalogPage([textItem]))
    const { container } = render(<StudioLibraryPicker kind="film" onConfirm={() => {}} onClose={() => {}} />)

    expect(await screen.findByText('分镜脚本.txt')).toBeInTheDocument()
    expect(screen.getByText('文件')).toBeInTheDocument()
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('video')).toBeNull()
    expect(useAssetMock).not.toHaveBeenCalledWith('text1')
    expect(screen.getByRole('button', { name: '选择素材：分镜脚本.txt' })).toBeDisabled()
  })
})

describe('StudioLibraryPicker 类型过滤', () => {
  it('图片台只列图片，不列视频/音频', async () => {
    render(<StudioLibraryPicker kind="photo" onConfirm={() => {}} onClose={() => {}} />)
    expect(await screen.findByText('海报.png')).toBeInTheDocument()
    expect(screen.queryByText('成片.mp4')).not.toBeInTheDocument()
    expect(screen.queryByText('旁白.mp3')).not.toBeInTheDocument()
    // photo 只向服务端请求图片，不拉全量
    expect(fetchLibraryCatalog).toHaveBeenCalledWith(expect.objectContaining({ kind: 'image' }))
  })

  it('视频台列图片+视频，不吃音频', async () => {
    render(<StudioLibraryPicker kind="film" onConfirm={() => {}} onClose={() => {}} />)
    expect(await screen.findByText('海报.png')).toBeInTheDocument()
    expect(screen.getByText('成片.mp4')).toBeInTheDocument()
    expect(screen.queryByText('旁白.mp3')).not.toBeInTheDocument()
  })
})

describe('StudioLibraryPicker 确认导入', () => {
  it('按勾选顺序取回 Blob，转成 StudioFile 交给宿主', async () => {
    fetchAssetBlobData.mockImplementation(async (id: string) => {
      if (id === 'img1') return { blob: new Blob(['p'], { type: 'image/png' }), mime: 'image/png', name: 'img1' }
      return { blob: new Blob(['v'], { type: 'video/mp4' }), mime: 'video/mp4', name: 'vid1' }
    })
    const onConfirm = vi.fn()
    render(<StudioLibraryPicker kind="film" onConfirm={onConfirm} onClose={() => {}} />)

    fireEvent.click(await screen.findByRole('button', { name: '选择素材：成片.mp4' }))
    fireEvent.click(screen.getByRole('button', { name: '选择素材：海报.png' }))
    fireEvent.click(screen.getByText('导入工作台（2）'))

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1))
    const files = onConfirm.mock.calls[0][0] as StudioFile[]
    expect(files.map((f) => f.name)).toEqual(['成片.mp4', '海报.png'])
    expect(fetchAssetBlobData).toHaveBeenNthCalledWith(1, 'vid1')
    expect(fetchAssetBlobData).toHaveBeenNthCalledWith(2, 'img1')
  })

  it('某个素材取回失败时跳过，其余照常交给宿主', async () => {
    fetchAssetBlobData.mockImplementation(async (id: string) => {
      if (id === 'vid1') throw new Error('素材加载失败')
      return { blob: new Blob(['p'], { type: 'image/png' }), mime: 'image/png', name: 'img1' }
    })
    const onConfirm = vi.fn()
    render(<StudioLibraryPicker kind="film" onConfirm={onConfirm} onClose={() => {}} />)

    fireEvent.click(await screen.findByRole('button', { name: '选择素材：成片.mp4' }))
    fireEvent.click(screen.getByRole('button', { name: '选择素材：海报.png' }))
    fireEvent.click(screen.getByText('导入工作台（2）'))

    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1))
    const files = onConfirm.mock.calls[0][0] as StudioFile[]
    expect(files.map((f) => f.name)).toEqual(['海报.png'])
    // 跳过提示
    expect(screen.getByText(/无法导入/)).toBeInTheDocument()
  })

  it('类型不被工作台接受时跳过并提示', async () => {
    // 图片台不收音频：即便库里有这条记录，取回后也会被 toStudioFile 拒绝
    fetchAssetBlobData.mockResolvedValue({
      blob: new Blob(['x'], { type: 'audio/mp3' }),
      mime: 'audio/mp3',
      name: 'img1',
    })
    const onConfirm = vi.fn()
    render(<StudioLibraryPicker kind="photo" onConfirm={onConfirm} onClose={() => {}} />)

    fireEvent.click(await screen.findByRole('button', { name: '选择素材：海报.png' }))
    fireEvent.click(screen.getByText('导入工作台（1）'))

    await waitFor(() =>
      expect(screen.getByText(/无法导入/)).toBeInTheDocument(),
    )
    expect(onConfirm).not.toHaveBeenCalled()
  })
})
