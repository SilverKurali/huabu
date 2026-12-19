import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  addCollaborator,
  copyTemplate,
  enterEvent,
  fetchCharacterCatalog,
  fetchCharacterDetail,
  fetchEvent,
  fetchEventEntries,
  fetchEvents,
  fetchRecycle,
  fetchTemplateCatalog,
  fetchTemplateDetail,
  fetchVoiceFavorites,
  likeTemplate,
  listCollaborators,
  publishTemplate,
  redeemCharacter,
  removeCollaborator,
  restoreCanvas,
  restoreProject,
  unfavoriteVoice,
  type CharacterAssetDetail,
  type EventItem,
  type RecycleList,
  type TemplateDetail,
  type VoiceFavoriteItem,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'

import CharacterMarketView from './CharacterMarketView'
import CollaboratorDialog from './CollaboratorDialog'
import EventsView from './EventsView'
import MarketView from './MarketView'
import PublishDialog from './PublishDialog'
import RecycleView from './RecycleView'
import VoiceLibraryView from './VoiceLibraryView'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  addCollaborator: vi.fn(),
  copyTemplate: vi.fn(),
  enterEvent: vi.fn(),
  fetchCharacterCatalog: vi.fn(),
  fetchCharacterDetail: vi.fn(),
  fetchEvent: vi.fn(),
  fetchEventEntries: vi.fn(),
  fetchEvents: vi.fn(),
  fetchRecycle: vi.fn(),
  fetchTemplateCatalog: vi.fn(),
  fetchTemplateDetail: vi.fn(),
  fetchVoiceFavorites: vi.fn(),
  likeTemplate: vi.fn(),
  listCollaborators: vi.fn(),
  publishTemplate: vi.fn(),
  redeemCharacter: vi.fn(),
  removeCollaborator: vi.fn(),
  restoreCanvas: vi.fn(),
  restoreProject: vi.fn(),
  unfavoriteVoice: vi.fn(),
}))

function template(id: string): TemplateDetail {
  return {
    id,
    name: `模板${id.toUpperCase()}`,
    description: '模板描述',
    cover_asset_id: null,
    author: '作者',
    like_count: 0,
    copy_count: 0,
    published_at: '2026-11-28T00:00:00Z',
    canvas_count: 1,
    owner_id: 'owner-1',
    liked: false,
  }
}

function character(id: string): CharacterAssetDetail {
  return {
    id,
    name: `角色${id.toUpperCase()}`,
    description: '角色描述',
    owner_id: 'owner-1',
    author: '作者',
    price: 0,
    currency: 'paid',
    donation_percent: 0,
    status: 'available',
    copy_count: 0,
    published_at: '2026-11-28T00:00:00Z',
    setting: '角色设定',
    ref_asset_ids: [],
    voice: '',
    remaining: null,
    total_quantity: null,
    expires_at: null,
    owned: false,
  }
}

function eventItem(id: string): EventItem {
  return {
    id,
    name: `活动${id.toUpperCase()}`,
    description: '活动描述',
    cover_asset_id: null,
    start_at: '2026-11-28T00:00:00Z',
    end_at: '2026-11-29T00:00:00Z',
    status: 'ongoing',
    entry_count: 0,
  }
}

const recycleList: RecycleList = {
  projects: [{ id: 'project-deleted', name: '已删项目', deleted_at: '2026-11-28T00:00:00Z' }],
  canvases: [{ id: 'canvas-deleted', name: '已删画布', project_id: 'project-1', deleted_at: '2026-11-28T00:00:00Z' }],
}

const favorite: VoiceFavoriteItem = {
  voice_id: 'voice-a',
  voice_label: '音色A',
  created_at: '2026-11-28T00:00:00Z',
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(window, 'alert').mockImplementation(() => {})
  useProjectStore.setState({
    view: 'events',
    backToProjects: vi.fn(),
    openProject: vi.fn().mockResolvedValue(undefined),
    projects: [{ id: 'project-1', name: '项目一', folder: '' }],
  })
  useCanvasStore.setState({ nodes: [], edges: [], groups: [] })

  vi.mocked(fetchTemplateCatalog).mockResolvedValue({ items: [template('a')], total: 1, page: 1, page_size: 20 })
  vi.mocked(fetchTemplateDetail).mockImplementation(async (id) => template(id))
  vi.mocked(fetchCharacterCatalog).mockResolvedValue({ items: [character('a')], total: 1, page: 1, page_size: 20 })
  vi.mocked(fetchCharacterDetail).mockImplementation(async (id) => character(id))
  vi.mocked(fetchEvents).mockResolvedValue([eventItem('a')])
  vi.mocked(fetchEvent).mockImplementation(async (id) => eventItem(id))
  vi.mocked(fetchEventEntries).mockResolvedValue([])
  vi.mocked(fetchRecycle).mockResolvedValue(recycleList)
  vi.mocked(fetchVoiceFavorites).mockResolvedValue([favorite])
  vi.mocked(listCollaborators).mockResolvedValue([{ user_id: 'user-1', account: ' collaborator ' }])
})

afterEach(() => {
  cleanup()
  expect(window.alert).not.toHaveBeenCalled()
  vi.restoreAllMocks()
})

describe('市场详情反馈', () => {
  it('打开失败用 FormDialog 保留服务端原文，关闭后不自动重试', async () => {
    vi.mocked(fetchTemplateDetail).mockRejectedValue(new Error('模板详情原文'))
    render(<MarketView />)
    fireEvent.click(await screen.findByRole('button', { name: '查看模板「模板A」' }))

    const dialog = await screen.findByRole('alertdialog', { name: '打开失败' })
    expect(dialog).toHaveAccessibleDescription('模板详情原文')
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(fetchTemplateDetail).toHaveBeenCalledTimes(1)
  })

  it('复制失败保留原文和当前详情，关闭提示不触发复制或导航', async () => {
    vi.mocked(copyTemplate).mockRejectedValue(new Error('复制接口原文'))
    render(<MarketView />)
    fireEvent.click(await screen.findByRole('button', { name: '查看模板「模板A」' }))
    fireEvent.click(await screen.findByRole('button', { name: '复制到我的工作区' }))

    const dialog = await screen.findByRole('alertdialog', { name: '复制失败' })
    expect(dialog).toHaveAccessibleDescription('复制接口原文')
    expect(screen.getByRole('dialog', { name: '模板A' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(copyTemplate).toHaveBeenCalledTimes(1)
    expect(useProjectStore.getState().openProject).not.toHaveBeenCalled()
  })

  it('点赞失败保留原文并回滚乐观状态，关闭提示不重复点赞', async () => {
    vi.mocked(likeTemplate).mockRejectedValue(new Error('点赞接口原文'))
    render(<MarketView />)
    fireEvent.click(await screen.findByRole('button', { name: '查看模板「模板A」' }))
    fireEvent.click(await screen.findByRole('button', { name: '点赞' }))

    const dialog = await screen.findByRole('alertdialog', { name: '点赞失败' })
    expect(dialog).toHaveAccessibleDescription('点赞接口原文')
    expect(screen.getByRole('button', { name: '点赞' })).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(likeTemplate).toHaveBeenCalledTimes(1)
  })
})

describe('角色社区反馈', () => {
  it('打开失败保留服务端原文', async () => {
    vi.mocked(fetchCharacterDetail).mockRejectedValue(new Error('角色详情原文'))
    render(<CharacterMarketView />)
    fireEvent.click(await screen.findByRole('button', { name: '查看角色「角色A」' }))

    const dialog = await screen.findByRole('alertdialog', { name: '打开失败' })
    expect(dialog).toHaveAccessibleDescription('角色详情原文')
  })

  it('兑换失败保留原文，不切画布、不插节点、不自动再次扣费', async () => {
    vi.mocked(redeemCharacter).mockRejectedValue(new Error('积分不足原文'))
    useProjectStore.setState({ view: 'characters' })
    render(<CharacterMarketView />)
    fireEvent.click(await screen.findByRole('button', { name: '查看角色「角色A」' }))
    fireEvent.click(await screen.findByRole('button', { name: '兑换到画布' }))

    const dialog = await screen.findByRole('alertdialog', { name: '兑换失败' })
    expect(dialog).toHaveAccessibleDescription('积分不足原文')
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(redeemCharacter).toHaveBeenCalledTimes(1)
    expect(useProjectStore.getState().view).toBe('characters')
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
  })
})

describe('活动投稿反馈', () => {
  it('投稿失败保留审核原文和项目草稿，关闭提示不自动重投', async () => {
    vi.mocked(enterEvent).mockRejectedValue(new Error('活动审核原文'))
    render(<EventsView />)
    fireEvent.click(await screen.findByRole('button', { name: /活动A/ }))
    await screen.findByRole('dialog', { name: '活动A' })
    fireEvent.click(screen.getByRole('combobox', { name: '选择要投稿的项目' }))
    fireEvent.click(screen.getByRole('option', { name: '项目一' }))
    fireEvent.click(screen.getByRole('button', { name: '投稿' }))

    const dialog = await screen.findByRole('alertdialog', { name: '投稿失败' })
    expect(dialog).toHaveAccessibleDescription('活动审核原文')
    expect(screen.getByRole('combobox', { name: '选择要投稿的项目' })).toHaveAttribute('data-value', 'project-1')
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(enterEvent).toHaveBeenCalledTimes(1)
    expect(enterEvent).toHaveBeenCalledWith('a', 'project-1')
    expect(fetchEventEntries).toHaveBeenCalledTimes(1)
  })
})

describe('列表与协作者内联反馈', () => {
  it('项目和画布恢复失败共用一个 FormDialog，连续失败不叠加弹窗', async () => {
    vi.mocked(restoreProject).mockRejectedValue(new Error('项目恢复原文'))
    vi.mocked(restoreCanvas).mockRejectedValue(new Error('画布恢复原文'))
    render(<RecycleView />)
    const projectRow = (await screen.findByText('已删项目')).closest('li')
    const canvasRow = screen.getByText('已删画布').closest('li')
    expect(projectRow).not.toBeNull()
    expect(canvasRow).not.toBeNull()

    fireEvent.click(within(projectRow as HTMLElement).getByRole('button', { name: '恢复' }))
    const firstDialog = await screen.findByRole('alertdialog', { name: '恢复失败' })
    expect(firstDialog).toHaveAccessibleDescription('项目恢复原文')
    fireEvent.click(within(canvasRow as HTMLElement).getByRole('button', { name: '恢复' }))
    await waitFor(() => expect(screen.getByRole('alertdialog', { name: '恢复失败' })).toHaveAccessibleDescription('画布恢复原文'))

    expect(screen.getAllByRole('alertdialog')).toHaveLength(1)
    expect(restoreProject).toHaveBeenCalledTimes(1)
    expect(restoreCanvas).toHaveBeenCalledTimes(1)
    expect(fetchRecycle).toHaveBeenCalledTimes(1)
  })

  it('取消收藏失败在 FormDialog 中保留原文', async () => {
    vi.mocked(unfavoriteVoice).mockRejectedValue(new Error('取消收藏原文'))
    render(<VoiceLibraryView />)
    fireEvent.click(await screen.findByRole('button', { name: '取消收藏' }))

    const dialog = await screen.findByRole('alertdialog', { name: '取消收藏失败' })
    expect(dialog).toHaveAccessibleDescription('取消收藏原文')
    expect(screen.getByText('音色A')).toBeInTheDocument()
    expect(unfavoriteVoice).toHaveBeenCalledTimes(1)
    expect(fetchVoiceFavorites).toHaveBeenCalledTimes(1)
  })

  it('添加和移除协作者失败都留在当前弹窗，输入草稿不丢', async () => {
    vi.mocked(addCollaborator).mockRejectedValue(new Error('邀请账号原文'))
    vi.mocked(removeCollaborator).mockRejectedValue(new Error('移除协作者原文'))
    render(<CollaboratorDialog projectId="project-1" projectName="项目一" onClose={vi.fn()} />)
    const dialog = await screen.findByRole('dialog', { name: '协作者管理' })
    const input = await screen.findByRole('textbox', { name: '对方账号' })
    fireEvent.change(input, { target: { value: '  new-account  ' } })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))

    expect(await within(dialog).findByText('邀请账号原文')).toBeInTheDocument()
    expect(input).toHaveValue('  new-account  ')
    fireEvent.click(screen.getByRole('button', { name: '移除' }))
    expect(await within(dialog).findByText('移除协作者原文')).toBeInTheDocument()

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(addCollaborator).toHaveBeenCalledTimes(1)
    expect(addCollaborator).toHaveBeenCalledWith('project-1', 'new-account')
    expect(removeCollaborator).toHaveBeenCalledTimes(1)
    expect(listCollaborators).toHaveBeenCalledTimes(1)
  })
})

describe('发布模板反馈', () => {
  it('失败内联保留草稿，手动重试成功后先展示原文再关闭', async () => {
    const onClose = vi.fn()
    vi.mocked(publishTemplate)
      .mockRejectedValueOnce(new Error('发布审核原文'))
      .mockResolvedValueOnce({ ...template('published'), name: '发布版' })
    render(<PublishDialog projectId="project-1" projectName="初始名" onClose={onClose} />)
    const name = screen.getByRole('textbox', { name: '模板名称' })
    const description = screen.getByRole('textbox', { name: '模板描述' })
    fireEvent.change(name, { target: { value: '  发布版  ' } })
    fireEvent.change(description, { target: { value: '  保留这段描述  ' } })
    fireEvent.click(screen.getByRole('button', { name: '发布' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('发布审核原文')
    expect(name).toHaveValue('  发布版  ')
    expect(description).toHaveValue('  保留这段描述  ')
    expect(onClose).not.toHaveBeenCalled()
    expect(publishTemplate).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '发布' }))
    const dialog = await screen.findByRole('alertdialog', { name: '发布成功' })
    expect(dialog).toHaveAccessibleDescription('模板「发布版」已发布，可在模板市场查看。')
    expect(onClose).not.toHaveBeenCalled()
    expect(publishTemplate).toHaveBeenCalledTimes(2)
    expect(publishTemplate).toHaveBeenLastCalledWith({
      project_id: 'project-1',
      name: '发布版',
      description: '保留这段描述',
    })

    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(publishTemplate).toHaveBeenCalledTimes(2)
  })
})
