import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchCaseCatalog, type CaseCatalogPage } from '@/api/client'
import { useCanvasStore } from '@/store/canvas'

import { CaseLibraryDialog } from './CaseLibraryDialog'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchCaseCatalog: vi.fn(),
}))

/**
 * 与服务端 `GET /api/cases` 响应结构一致的合约回放夹具。
 * 用途与技能库同名用例一致：把服务端实际返回的字段形状钉住，字段漂移会在这里先暴露。
 */
const LIVE_PAGE: CaseCatalogPage = {
  items: [
    {
      id: 'huabu-case-snow-pine',
      name: '雪林独行｜冷调胶片概念短片',
      description: '大雪初霁的北方松林，旅人沿林间小径缓步前行。\n通过三段式镜头把冷暖光线对比做成 15 秒情绪短片。',
      cover_url: 'https://cdn.example/cases/snow-pine-cover.png',
      final_output: 'https://cdn.example/cases/snow-pine-final.mp4',
      author: '画布示例作者',
      like_count: 128,
      tags: ['短片剧集', '风格美学', '概念设计'],
      published_at: '2026年12月01日 10:00',
    },
    {
      id: 'huabu-case-rain-station',
      name: '雨夜站台｜悬疑三幕微电影',
      description: '末班列车进站前的三分钟对话，演示人物一致性与反打镜头衔接。',
      cover_url: 'https://cdn.example/cases/rain-station-cover.webp',
      final_output: 'https://cdn.example/cases/rain-station-final.mp4',
      author: '画布创作组',
      like_count: 96,
      tags: ['短片剧集', '分镜导演', '动画短片'],
      published_at: '2026年12月02日 14:30',
    },
  ],
  total: 14,
  page: 1,
  page_size: 2,
  tags: [
    { key: '短片剧集', label: '短片剧集', total: 5 },
    { key: '风格美学', label: '风格美学', total: 5 },
    { key: '分镜导演', label: '分镜导演', total: 3 },
    { key: '概念设计', label: '概念设计', total: 3 },
    { key: '产品展示', label: '产品展示', total: 2 },
    { key: '动画短片', label: '动画短片', total: 2 },
    { key: '声音设计', label: '声音设计', total: 2 },
    { key: '角色设计', label: '角色设计', total: 2 },
    { key: '官方流程', label: '官方流程', total: 2 },
  ],
}

function seed() {
  useCanvasStore.setState({
    nodes: [],
    edges: [],
    groups: [],
    canvasId: 'canvas-1',
    version: 2,
    viewport: { x: 0, y: 0, zoom: 1 },
    dirty: false,
    saveStatus: 'saved',
    saveError: '',
    saveAttempts: 0,
    conflict: null,
    conflictBackup: null,
    conflictResolution: null,
    draftStatus: 'idle',
    draftError: '',
    draftOffer: null,
    canUndo: false,
    canRedo: false,
    clipboard: null,
    models: [],
    modelsLoaded: false,
  })
  useCanvasStore.getState().beginSession()
}

let onClose: ReturnType<typeof vi.fn>
const button = (testId: string) => screen.getByTestId(testId)
const item = () => LIVE_PAGE.items[0]

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('huabu_token', 'live-payload-token')
  onClose = vi.fn()
  seed()
  vi.mocked(fetchCaseCatalog).mockReset().mockResolvedValue(LIVE_PAGE)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('案例库：用真实服务端响应回放', () => {
  it('真实案例卡片与标签栏按原样渲染', async () => {
    render(<CaseLibraryDialog onClose={onClose} />)
    await waitFor(() => expect(button('cl-grid')).toBeTruthy())

    const card = button(`cl-card-${item().id}`)
    expect(card.textContent).toContain(item().name)
    expect(card.textContent).toContain(item().author)
    expect(card.querySelector('img')?.getAttribute('src')).toBe(item().cover_url)

    for (const tag of LIVE_PAGE.tags.slice(0, 3)) {
      expect(screen.getByTestId(`cl-tag-${tag.key}`).textContent).toContain(tag.label)
    }
  })

  it('真实案例的成片链接与插入提示词都来自响应本身', async () => {
    render(<CaseLibraryDialog onClose={onClose} />)
    await waitFor(() => expect(button('cl-grid')).toBeTruthy())
    await act(async () => { fireEvent.click(button(`cl-card-${item().id}`)) })

    await waitFor(() => expect(button('cl-final-output')).toBeTruthy())
    const link = button('cl-final-output')
    expect(link.getAttribute('href')).toBe(item().final_output)
    expect(link.getAttribute('target')).toBe('_blank')

    await act(async () => { fireEvent.click(button('cl-insert')) })
    const nodes = useCanvasStore.getState().nodes
    expect(nodes).toHaveLength(1)
    expect(nodes[0].type).toBe('text')
    expect(nodes[0].data.title).toBe(item().name)
    expect(nodes[0].data.prompt).toContain(item().name)
    if (item().description) expect(nodes[0].data.prompt).toContain(item().description)
    for (const tag of item().tags) expect(nodes[0].data.prompt).toContain(tag)
  })
})
