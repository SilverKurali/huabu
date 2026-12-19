import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  deleteLibraryItem,
  fetchAssetBlobData,
  rateAsset,
  renameAsset,
  updateAssetTags,
  type LibraryItem,
} from '@/api/client'

import { LibraryCard, type LibraryCardProps } from './LibraryCard'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  renameAsset: vi.fn(),
  updateAssetTags: vi.fn(),
  rateAsset: vi.fn(),
  deleteLibraryItem: vi.fn(),
  fetchAssetBlobData: vi.fn(),
}))

vi.mock('./useLibraryPreview', async (original) => ({
  ...await original<typeof import('./useLibraryPreview')>(),
  useLibraryPreview: () => ({ status: 'idle', retry: vi.fn() }),
}))

// 封面抽取要真实解码视频，jsdom 里做不到；这里直接给"未就绪"
vi.mock('./useVideoCover', async (original) => ({
  ...await original<typeof import('./useVideoCover')>(),
  useVideoCover: () => ({ status: 'idle' }),
}))

const libraryItem: LibraryItem = {
  id: 'a1',
  kind: 'image',
  mime: 'image/png',
  bytes: 2048,
  created_at: '2026-11-01T08:30:00Z',
  label: '旧封面.png',
  tags: ['旧标签'],
  rating: 0,
  rating_count: 0,
}

function mount(overrides: Partial<LibraryCardProps> = {}) {
  const callbacks = {
    onTogglePick: vi.fn(),
    onTogglePreview: vi.fn(),
    onToggleManage: vi.fn(),
    onTagsChanged: vi.fn(),
    onRename: vi.fn(),
    onOpenLightbox: vi.fn(),
    onDeleted: vi.fn(),
  }
  const props: LibraryCardProps = {
    item: libraryItem,
    picked: false,
    previewing: false,
    preview: { status: 'idle', retry: vi.fn() },
    freeze: false,
    managing: false,
    managePicked: false,
    ...callbacks,
    ...overrides,
  }
  render(<LibraryCard {...props} />)
  return callbacks
}

/** 卡片上的小按钮都收进了「⋯」菜单，进菜单才能点到 */
function openMenu(id = 'a1') {
  fireEvent.click(screen.getByTestId(`ml-more-${id}`))
}

beforeEach(() => {
  vi.stubGlobal('prompt', vi.fn(() => null))
  vi.stubGlobal('alert', vi.fn())
  vi.mocked(renameAsset).mockReset().mockResolvedValue({ id: 'a1', label: '新封面.png' })
  vi.mocked(updateAssetTags).mockReset().mockResolvedValue({ tags: [] })
  vi.mocked(rateAsset).mockReset().mockResolvedValue({ rating: 4, rating_count: 1 })
  vi.mocked(deleteLibraryItem).mockReset().mockResolvedValue(undefined)
  vi.mocked(fetchAssetBlobData).mockReset().mockResolvedValue({
    blob: new Blob(['x'], { type: 'image/png' }),
    mime: 'image/png',
    name: '旧封面.png',
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('LibraryCard「⋯」更多操作', () => {
  it('默认收在菜单里，展开后保留插入、下载、评分、标签、重命名、删除全部能力', () => {
    mount()
    expect(screen.queryByTestId('ml-menu-a1')).toBeNull()

    openMenu()
    const menu = screen.getByTestId('ml-menu-a1')
    expect(menu).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /预览/ })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: /加入已选/ })).toBeInTheDocument()
    expect(screen.getByTestId('ml-download-a1')).toBeInTheDocument()
    expect(screen.getByTestId('ml-rate-a1')).toBeInTheDocument()
    expect(screen.getByTestId('ml-tag-edit-a1')).toBeInTheDocument()
    expect(screen.getByTestId('ml-rename-a1')).toBeInTheDocument()
    expect(screen.getByTestId('ml-delete-a1')).toBeInTheDocument()
  })

  it('Escape 收起菜单并把焦点还给「⋯」按钮，点菜单项后菜单关闭', () => {
    mount()
    openMenu()
    expect(screen.getByTestId('ml-more-a1')).toHaveAttribute('aria-expanded', 'true')

    // 菜单在 document 上收 Esc（真实键盘事件就是从焦点元素冒泡上去的）
    fireEvent.keyDown(screen.getByTestId('ml-menu-a1'), { key: 'Escape' })
    expect(screen.queryByTestId('ml-menu-a1')).toBeNull()
    expect(screen.getByTestId('ml-more-a1')).toHaveAttribute('aria-expanded', 'false')
    expect(document.activeElement).toBe(screen.getByTestId('ml-more-a1'))

    openMenu()
    fireEvent.click(screen.getByTestId('ml-rename-a1'))
    expect(screen.queryByTestId('ml-menu-a1')).toBeNull()
  })

  it('缩略图整块可点，点开走灯箱而不是就地预览', () => {
    const callbacks = mount()
    fireEvent.click(screen.getByTestId('ml-lightbox-open-a1'))
    expect(callbacks.onOpenLightbox).toHaveBeenCalledTimes(1)
    expect(callbacks.onTogglePreview).not.toHaveBeenCalled()
  })

  it('菜单里的「预览」仍然就地展开', () => {
    const callbacks = mount()
    openMenu()
    fireEvent.click(screen.getByTestId('ml-preview-a1'))
    expect(callbacks.onTogglePreview).toHaveBeenCalledTimes(1)
  })

  it('菜单里的「加入已选」仍然切换选中', () => {
    const callbacks = mount()
    openMenu()
    fireEvent.click(screen.getByTestId('ml-menu-pick-a1'))
    expect(callbacks.onTogglePick).toHaveBeenCalledTimes(1)
  })

  it('下载用原始 Blob 自己触发 <a download>，文件名取显示名之外的原始名兜底', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const createObjectURL = vi.fn(() => 'blob:mock')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL })

    mount()
    openMenu()
    fireEvent.click(screen.getByTestId('ml-download-a1'))

    await waitFor(() => expect(fetchAssetBlobData).toHaveBeenCalledWith('a1'))
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1))
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    click.mockRestore()
  })

  it('下载失败时把原因写在卡片上，不弹 window.alert', async () => {
    vi.mocked(fetchAssetBlobData).mockRejectedValue(new Error('素材已被删除'))
    mount()
    openMenu()
    fireEvent.click(screen.getByTestId('ml-download-a1'))

    expect(await screen.findByTestId('ml-card-notice-a1')).toHaveTextContent('素材已被删除')
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('删除要二次确认，成功后通知父组件刷新', async () => {
    const callbacks = mount()
    openMenu()
    fireEvent.click(screen.getByTestId('ml-delete-a1'))
    expect(screen.getByRole('dialog', { name: '删除这个素材？' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    await waitFor(() => expect(deleteLibraryItem).toHaveBeenCalledWith('a1'))
    await waitFor(() => expect(callbacks.onDeleted).toHaveBeenCalledTimes(1))
    expect(window.alert).not.toHaveBeenCalled()
  })
})

describe('LibraryCard 可点星级', () => {
  it('未评分时点第 4 颗星直接提交 4 分，不再开对话框', async () => {
    const callbacks = mount()
    const stars = screen.getByRole('group', { name: '给 旧封面.png 评分' })
    expect(stars).toBeInTheDocument()
    expect(screen.getByTestId('ml-rating-a1')).toHaveTextContent('未评分')

    fireEvent.click(screen.getByTestId('ml-star-a1-4'))
    await waitFor(() => expect(rateAsset).toHaveBeenCalledWith('a1', 4))
    expect(callbacks.onTagsChanged).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(window.prompt).not.toHaveBeenCalled()
  })

  it('已评分时星星按四舍五入高亮，点第 3 颗就按 3 分提交', async () => {
    mount({ item: { ...libraryItem, rating: 3, rating_count: 2 } })
    expect(screen.getByTestId('ml-rating-a1')).toHaveTextContent('3.0（2）')
    expect(screen.getByTestId('ml-star-a1-3')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('ml-star-a1-4')).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(screen.getByTestId('ml-star-a1-3'))
    await waitFor(() => expect(rateAsset).toHaveBeenCalledWith('a1', 3))
  })

  it('评分失败把真实错误写在卡片上，星级回滚', async () => {
    vi.mocked(rateAsset).mockRejectedValue(new Error('评分服务暂不可用'))
    mount()
    fireEvent.click(screen.getByTestId('ml-star-a1-5'))
    expect(await screen.findByTestId('ml-card-notice-a1')).toHaveTextContent('评分服务暂不可用')
    expect(screen.getByTestId('ml-rating-a1')).toHaveTextContent('未评分')
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('只读态（冻结/管理）下星级按钮禁用', () => {
    mount({ freeze: true })
    expect(screen.getByTestId('ml-star-a1-1')).toBeDisabled()
  })
})

describe('LibraryCard 共享表单', () => {
  it('重命名校验空值、保留输入并按 trim 后的名字提交', async () => {
    const callbacks = mount()
    openMenu()
    fireEvent.click(screen.getByTestId('ml-rename-a1'))
    const input = screen.getByRole('textbox', { name: '素材名' })
    expect(screen.getByRole('dialog', { name: '重命名素材' })).toBeInTheDocument()
    expect(input).toHaveValue('旧封面.png')

    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(screen.getByRole('alert')).toHaveTextContent('素材名不能为空')
    expect(renameAsset).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '  新封面.png  ' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(renameAsset).toHaveBeenCalledWith('a1', '新封面.png'))
    expect(callbacks.onRename).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '重命名素材' })).toBeNull())
    expect(window.prompt).not.toHaveBeenCalled()
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('重命名失败显示服务端原文且不丢草稿', async () => {
    vi.mocked(renameAsset).mockRejectedValue(new Error('服务端：名称已被占用'))
    const callbacks = mount()
    openMenu()
    fireEvent.click(screen.getByTestId('ml-rename-a1'))
    const input = screen.getByRole('textbox', { name: '素材名' })
    fireEvent.change(input, { target: { value: '尚未保存成功的名字' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('服务端：名称已被占用'))
    expect(input).toHaveValue('尚未保存成功的名字')
    expect(screen.getByRole('dialog', { name: '重命名素材' })).toBeInTheDocument()
    expect(callbacks.onRename).not.toHaveBeenCalled()
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('标签仍按中英文逗号拆分并过滤空项，成功后刷新', async () => {
    const callbacks = mount()
    openMenu()
    fireEvent.click(screen.getByTestId('ml-tag-edit-a1'))
    const input = screen.getByRole('textbox', { name: '素材标签' })
    fireEvent.change(input, { target: { value: ' 风景, 人像，  夜景 ,, ' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(updateAssetTags).toHaveBeenCalledWith('a1', ['风景', '人像', '夜景']))
    expect(callbacks.onTagsChanged).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '编辑素材标签' })).toBeNull())
    expect(window.prompt).not.toHaveBeenCalled()
  })

  it('标签失败显示真实原文并保留待重试内容', async () => {
    vi.mocked(updateAssetTags).mockRejectedValue(new Error('标签最多 10 个'))
    const callbacks = mount()
    openMenu()
    fireEvent.click(screen.getByTestId('ml-tag-edit-a1'))
    const input = screen.getByRole('textbox', { name: '素材标签' })
    fireEvent.change(input, { target: { value: '准备重试的标签' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('标签最多 10 个'))
    expect(input).toHaveValue('准备重试的标签')
    expect(callbacks.onTagsChanged).not.toHaveBeenCalled()
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('菜单里的「评分…」仍可精确打分（保留原有精度入口）', async () => {
    const callbacks = mount()
    openMenu()
    fireEvent.click(screen.getByTestId('ml-rate-a1'))
    expect(screen.getByRole('dialog', { name: '给这个产物打分' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: '4 星' }))
    fireEvent.click(screen.getByRole('button', { name: '确定' }))

    await waitFor(() => expect(rateAsset).toHaveBeenCalledWith('a1', 4))
    expect(callbacks.onTagsChanged).toHaveBeenCalledTimes(1)
    expect(window.prompt).not.toHaveBeenCalled()
  })

  it('评分对话框失败保留所选星级并显示真实错误', async () => {
    vi.mocked(rateAsset).mockRejectedValue(new Error('评分服务暂不可用'))
    mount()
    openMenu()
    fireEvent.click(screen.getByTestId('ml-rate-a1'))
    fireEvent.click(screen.getByRole('radio', { name: '5 星' }))
    fireEvent.click(screen.getByRole('button', { name: '确定' }))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('评分服务暂不可用'))
    expect(screen.getByRole('radio', { name: '5 星' })).toBeChecked()
    expect(window.alert).not.toHaveBeenCalled()
  })
})

describe('LibraryCard 显示名', () => {
  it('带 UUID 的原名只显示可读部分，原名留在 title 里兜底', () => {
    mount({
      item: {
        ...libraryItem,
        label: '9f2b6c1e-4d8a-4c3b-b0e1-d7a5f6c8b9a0.png',
      },
    })
    const name = screen.getByTestId('ml-name-a1')
    expect(name.textContent?.trim()).toBeTruthy()
    expect(name.textContent).not.toContain('9f2b6c1e')
    expect(name).toHaveAttribute('title', '9f2b6c1e-4d8a-4c3b-b0e1-d7a5f6c8b9a0.png')
  })
})
