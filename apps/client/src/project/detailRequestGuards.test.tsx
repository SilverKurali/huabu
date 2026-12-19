import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  copyTemplate,
  enterEvent,
  fetchCharacterCatalog,
  fetchCharacterDetail,
  fetchCourse,
  fetchCourses,
  fetchEvent,
  fetchEventEntries,
  fetchEvents,
  fetchTemplateCatalog,
  fetchTemplateDetail,
  redeemCharacter,
  type CharacterAssetDetail,
  type CourseDetail,
  type EventEntry,
  type EventItem,
  type TemplateDetail,
} from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'

import CharacterMarketView from './CharacterMarketView'
import CoursesView from './CoursesView'
import EventsView from './EventsView'
import MarketView from './MarketView'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  copyTemplate: vi.fn(),
  enterEvent: vi.fn(),
  fetchCharacterCatalog: vi.fn(),
  fetchCharacterDetail: vi.fn(),
  fetchCourse: vi.fn(),
  fetchCourses: vi.fn(),
  fetchEvent: vi.fn(),
  fetchEventEntries: vi.fn(),
  fetchEvents: vi.fn(),
  fetchTemplateCatalog: vi.fn(),
  fetchTemplateDetail: vi.fn(),
  redeemCharacter: vi.fn(),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function course(id: string): CourseDetail {
  return {
    id,
    category: 'tutorial',
    title: `课程${id.toUpperCase()}`,
    description: `课程${id.toUpperCase()}描述`,
    cover_asset_id: null,
    body: `课程${id.toUpperCase()}正文`,
  }
}

function template(id: string): TemplateDetail {
  return {
    id,
    name: `模板${id.toUpperCase()}`,
    description: `模板${id.toUpperCase()}描述`,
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
    description: `角色${id.toUpperCase()}描述`,
    owner_id: 'owner-1',
    author: '作者',
    price: 0,
    currency: 'paid',
    donation_percent: 0,
    status: 'available',
    copy_count: 0,
    published_at: '2026-11-28T00:00:00Z',
    setting: `角色${id.toUpperCase()}设定`,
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
    description: `活动${id.toUpperCase()}描述`,
    cover_asset_id: null,
    start_at: '2026-11-28T00:00:00Z',
    end_at: '2026-11-29T00:00:00Z',
    status: 'ongoing',
    entry_count: 0,
  }
}

function entry(id: string): EventEntry {
  return {
    id,
    project_id: 'project-1',
    project_name: '项目一',
    author: '作者',
    created_at: '2026-11-28T00:00:00Z',
  }
}

beforeEach(() => {
  vi.spyOn(window, 'alert').mockImplementation(() => {})
  useProjectStore.setState({
    view: 'events',
    backToProjects: vi.fn(),
    openProject: vi.fn().mockResolvedValue(undefined),
    projects: [{ id: 'project-1', name: '项目一', folder: '' }],
  })
  useCanvasStore.setState({ nodes: [], edges: [], groups: [] })

  vi.mocked(fetchCourses).mockResolvedValue([course('a'), course('b')])
  vi.mocked(fetchTemplateCatalog).mockResolvedValue({ items: [template('a'), template('b')], total: 2, page: 1, page_size: 20 })
  vi.mocked(fetchCharacterCatalog).mockResolvedValue({ items: [character('a'), character('b')], total: 2, page: 1, page_size: 20 })
  vi.mocked(fetchEvents).mockResolvedValue([eventItem('a'), eventItem('b')])
  vi.mocked(fetchEventEntries).mockResolvedValue([])
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe('详情关闭与当前 ID 守卫', () => {
  it('Courses：关闭当前详情后，迟到的下一份详情不得重开', async () => {
    const pending = deferred<CourseDetail>()
    vi.mocked(fetchCourse).mockImplementation(async (id) => id === 'a' ? course('a') : pending.promise)
    render(<CoursesView />)
    fireEvent.click(await screen.findByRole('button', { name: /课程A/ }))
    await screen.findByRole('dialog', { name: '课程A' })
    fireEvent.click(screen.getByRole('button', { name: /课程B/ }))
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    await act(async () => { pending.resolve(course('b')) })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Courses：详情加载失败用 FormDialog 保留原文，课程列表不丢', async () => {
    vi.mocked(fetchCourse).mockRejectedValue(new Error('课程详情原文'))
    render(<CoursesView />)
    fireEvent.click(await screen.findByRole('button', { name: /课程A/ }))

    const dialog = await screen.findByRole('alertdialog', { name: '课程详情加载失败' })
    expect(dialog).toHaveAccessibleDescription('课程详情原文')
    expect(screen.getByRole('button', { name: /课程B/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await act(async () => {})
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(fetchCourse).toHaveBeenCalledTimes(1)
  })

  it('Market：关闭当前详情后，迟到的下一份详情不得重开', async () => {
    const pending = deferred<TemplateDetail>()
    vi.mocked(fetchTemplateDetail).mockImplementation(async (id) => id === 'a' ? template('a') : pending.promise)
    render(<MarketView />)
    fireEvent.click(await screen.findByRole('button', { name: '查看模板「模板A」' }))
    await screen.findByRole('dialog', { name: '模板A' })
    fireEvent.click(screen.getByRole('button', { name: '查看模板「模板B」' }))
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    await act(async () => { pending.resolve(template('b')) })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('CharacterMarket：关闭当前详情后，迟到的下一份详情不得重开', async () => {
    const pending = deferred<CharacterAssetDetail>()
    vi.mocked(fetchCharacterDetail).mockImplementation(async (id) => id === 'a' ? character('a') : pending.promise)
    render(<CharacterMarketView />)
    fireEvent.click(await screen.findByRole('button', { name: '查看角色「角色A」' }))
    await screen.findByRole('dialog', { name: '角色A' })
    fireEvent.click(screen.getByRole('button', { name: '查看角色「角色B」' }))
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    await act(async () => { pending.resolve(character('b')) })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Events：关闭当前详情后，迟到的详情与投稿列表不得重开', async () => {
    const detail = deferred<EventItem>()
    const entries = deferred<EventEntry[]>()
    vi.mocked(fetchEvent).mockImplementation(async (id) => id === 'a' ? eventItem('a') : detail.promise)
    vi.mocked(fetchEventEntries).mockImplementation(async (id) => id === 'a' ? [] : entries.promise)
    render(<EventsView />)
    fireEvent.click(await screen.findByRole('button', { name: /活动A/ }))
    await screen.findByRole('dialog', { name: '活动A' })
    fireEvent.click(screen.getByRole('button', { name: /活动B/ }))
    await screen.findByRole('dialog', { name: '活动B' })
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    await act(async () => {
      detail.resolve(eventItem('b'))
      entries.resolve([])
    })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('提交、复制与兑换的所有权', () => {
  it('Events：A 投稿期间切到 B，A 的后续回执不得覆盖 B', async () => {
    const submitting = deferred<EventEntry>()
    vi.mocked(fetchEvent).mockImplementation(async (id) => eventItem(id))
    vi.mocked(enterEvent).mockReturnValueOnce(submitting.promise)
    render(<EventsView />)
    fireEvent.click(await screen.findByRole('button', { name: /活动A/ }))
    await screen.findByRole('dialog', { name: '活动A' })
    fireEvent.click(screen.getByRole('combobox', { name: '选择要投稿的项目' }))
    fireEvent.click(screen.getByRole('option', { name: '项目一' }))
    fireEvent.click(screen.getByRole('button', { name: '投稿' }))
    fireEvent.click(screen.getByRole('button', { name: /活动B/ }))
    await screen.findByRole('dialog', { name: '活动B' })

    await act(async () => { submitting.resolve(entry('entry-a')) })
    expect(screen.getByRole('dialog', { name: '活动B' })).toBeInTheDocument()
  })

  it('Market：A 复制期间切到 B，A 完成后不得导航或覆盖 B', async () => {
    const copying = deferred<{ project_id: string; canvas_id: string }>()
    vi.mocked(fetchTemplateDetail).mockImplementation(async (id) => template(id))
    vi.mocked(copyTemplate).mockReturnValueOnce(copying.promise)
    render(<MarketView />)
    fireEvent.click(await screen.findByRole('button', { name: '查看模板「模板A」' }))
    await screen.findByRole('dialog', { name: '模板A' })
    fireEvent.click(screen.getByRole('button', { name: '复制到我的工作区' }))
    fireEvent.click(screen.getByRole('button', { name: '查看模板「模板B」' }))
    await screen.findByRole('dialog', { name: '模板B' })

    await act(async () => { copying.resolve({ project_id: 'copied-a', canvas_id: 'canvas-a' }) })
    expect(useProjectStore.getState().openProject).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: '模板B' })).toBeInTheDocument()
  })

  it('CharacterMarket：A 兑换期间切到 B，A 完成后不得切视图、插节点或关闭 B', async () => {
    const redeeming = deferred<{ redemption_id: string; name: string; setting: string; ref_asset_ids: string[]; voice: string }>()
    vi.mocked(fetchCharacterDetail).mockImplementation(async (id) => character(id))
    vi.mocked(redeemCharacter).mockReturnValueOnce(redeeming.promise)
    useProjectStore.setState({ view: 'characters' })
    render(<CharacterMarketView />)
    fireEvent.click(await screen.findByRole('button', { name: '查看角色「角色A」' }))
    await screen.findByRole('dialog', { name: '角色A' })
    fireEvent.click(screen.getByRole('button', { name: '兑换到画布' }))
    fireEvent.click(screen.getByRole('button', { name: '查看角色「角色B」' }))
    await screen.findByRole('dialog', { name: '角色B' })

    await act(async () => {
      redeeming.resolve({
        redemption_id: 'redemption-a',
        name: '旧角色',
        setting: '旧设定',
        ref_asset_ids: [],
        voice: '',
      })
    })
    expect(useProjectStore.getState().view).toBe('characters')
    expect(useCanvasStore.getState().nodes).toHaveLength(0)
    expect(screen.getByRole('dialog', { name: '角色B' })).toBeInTheDocument()
  })
})
