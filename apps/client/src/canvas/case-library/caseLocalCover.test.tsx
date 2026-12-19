import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  fetchCaseCatalog,
  fetchCaseMediaBlob,
  type CaseCatalogPage,
  type CaseSummary,
} from '@/api/client'

import { CaseLibraryDialog } from './CaseLibraryDialog'

/**
 * 本地案例的封面/成片取图。
 *
 * 契约 §3.3 把两种地址混在同一个字段里：构建产物是 https 绝对地址（浏览器直连），
 * 本地案例是 `/api/cases/local:<id>/cover|final` 相对路径且**要求登录**。
 * 裸 `<img src>` 不带 Authorization，直接指过去只会拿到 401——线上表现就是
 * "本地案例卡片一片空白"，所以这里把两条路径都钉住：
 *   - 相对路径必须带鉴权拉成 blob URL；
 *   - https 绝对地址不得走鉴权请求（服务端不转存外部素材，也不该多发一次请求）。
 */
vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchCaseCatalog: vi.fn(),
  fetchCaseMediaBlob: vi.fn(),
}))

const TAGS = [{ key: '短片剧集', label: '短片剧集', total: 3 }]

const localCase = (id: string, patch: Partial<CaseSummary> = {}): CaseSummary => ({
  id,
  name: '演练：文生图再生视频',
  description: '三个节点两连线',
  cover_url: `/api/cases/${id}/cover`,
  final_output: `/api/cases/${id}/final`,
  author: 'trial-user',
  like_count: 0,
  tags: ['短片剧集'],
  published_at: '2026年12月2日 13:52',
  ...patch,
})

const pageOf = (items: CaseSummary[]): CaseCatalogPage => ({
  items,
  total: items.length,
  page: 1,
  page_size: 24,
  tags: TAGS,
})

beforeEach(() => {
  vi.mocked(fetchCaseCatalog).mockReset()
  vi.mocked(fetchCaseMediaBlob).mockReset()
  // jsdom 没有 createObjectURL
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:local-case')
  globalThis.URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('本地案例的封面与成片', () => {
  it('相对路径封面走带鉴权取图，<img> 用 blob URL', async () => {
    vi.mocked(fetchCaseCatalog).mockResolvedValue(pageOf([localCase('local:abc')]))
    vi.mocked(fetchCaseMediaBlob).mockResolvedValue('blob:local-case')

    render(<CaseLibraryDialog onClose={() => {}} />)

    await waitFor(() => {
      expect(fetchCaseMediaBlob).toHaveBeenCalledWith('/api/cases/local:abc/cover')
    })
    const card = await screen.findByTestId('cl-card-local:abc')
    const img = card.querySelector('img')
    await waitFor(() => expect(img).not.toBeNull())
    expect(img?.getAttribute('src')).toBe('blob:local-case')
  })

  it('https 绝对地址封面不请求鉴权取图，原样使用', async () => {
    vi.mocked(fetchCaseCatalog).mockResolvedValue(
      pageOf([
        localCase('remote-1', {
          cover_url: 'https://cdn.example/cover.jpg',
          final_output: 'https://cdn.example/final.mp4',
        }),
      ]),
    )

    render(<CaseLibraryDialog onClose={() => {}} />)

    const card = await screen.findByTestId('cl-card-remote-1')
    const img = card.querySelector('img')
    expect(img?.getAttribute('src')).toBe('https://cdn.example/cover.jpg')
    expect(fetchCaseMediaBlob).not.toHaveBeenCalled()
  })

  it('成片取不到时给出可读提示，不渲染坏链接', async () => {
    vi.mocked(fetchCaseCatalog).mockResolvedValue(pageOf([localCase('local:err')]))
    vi.mocked(fetchCaseMediaBlob).mockRejectedValue(new Error('401'))

    render(<CaseLibraryDialog onClose={() => {}} />)
    const card = await screen.findByTestId('cl-card-local:err')
    card.click()

    expect(await screen.findByText('成片暂时取不到，稍后再试。')).toBeTruthy()
    expect(screen.queryByTestId('cl-final-output')).toBeNull()
  })

  it('成片拿到时链接指向 blob URL 而不是需要登录的相对路径', async () => {
    vi.mocked(fetchCaseCatalog).mockResolvedValue(pageOf([localCase('local:ok')]))
    vi.mocked(fetchCaseMediaBlob).mockResolvedValue('blob:local-case')

    render(<CaseLibraryDialog onClose={() => {}} />)
    const card = await screen.findByTestId('cl-card-local:ok')
    card.click()

    const link = await screen.findByTestId('cl-final-output')
    expect(link.getAttribute('href')).toBe('blob:local-case')
    expect(fetchCaseMediaBlob).toHaveBeenCalledWith('/api/cases/local:ok/final')
  })
})
