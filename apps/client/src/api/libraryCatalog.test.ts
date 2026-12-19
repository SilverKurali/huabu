import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LIBRARY_PAGE_SIZE, fetchLibraryCatalog } from './client'

/** 记录每次请求的 URL，方便断言查询串怎么拼的 */
function stubFetch(body: unknown = { items: [], total: 0, page: 1, page_size: LIBRARY_PAGE_SIZE }) {
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    calls.push(String(url))
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
      json: async () => body,
    } as unknown as Response
  }))
  return calls
}

describe('素材中心目录请求', () => {
  beforeEach(() => {
    localStorage.setItem('huabu_token', 'token-a')
    localStorage.setItem('huabu_server', 'http://test:8000')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('默认只带 page/page_size，不带 kind 与 q（全部类型、不搜索）', async () => {
    const calls = stubFetch()
    await fetchLibraryCatalog()
    expect(calls[0]).toBe(
      `http://test:8000/api/library/catalog?page=1&page_size=${LIBRARY_PAGE_SIZE}`,
    )
  })

  it('类型与页码原样带进查询串', async () => {
    const calls = stubFetch()
    await fetchLibraryCatalog({ kind: 'video', page: 3, page_size: 12 })
    expect(calls[0]).toContain('kind=video')
    expect(calls[0]).toContain('page=3')
    expect(calls[0]).toContain('page_size=12')
  })

  it('% 和 _ 作为字面搜索词交给服务端，不做通配转义', async () => {
    const calls = stubFetch()
    await fetchLibraryCatalog({ q: '50%_final' })
    const url = new URL(calls[0])
    // URLSearchParams 只做百分号编码；服务端负责把它当普通字符串匹配
    expect(url.searchParams.get('q')).toBe('50%_final')
    expect(url.search).not.toContain('\\')
  })

  it('搜索词首尾空白被裁掉；纯空白等于不搜索', async () => {
    const calls = stubFetch()
    await fetchLibraryCatalog({ q: '  封面  ' })
    expect(new URL(calls[0]).searchParams.get('q')).toBe('封面')

    await fetchLibraryCatalog({ q: '   ' })
    expect(new URL(calls[1]).searchParams.has('q')).toBe(false)
  })

  it('响应原样返回 items/total/page/page_size', async () => {
    stubFetch({
      items: [
        { id: 'a1', kind: 'image', mime: 'image/png', bytes: 10, created_at: '2026-11-01T00:00:00Z', label: '封面.png', tags: [] },
      ],
      total: 31,
      page: 2,
      page_size: 24,
    })
    const page = await fetchLibraryCatalog({ page: 2 })
    expect(page.total).toBe(31)
    expect(page.page).toBe(2)
    expect(page.page_size).toBe(24)
    expect(page.items.map((item) => item.label)).toEqual(['封面.png'])
  })
})
