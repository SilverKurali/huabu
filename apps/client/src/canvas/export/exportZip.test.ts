import type { CanvasNodeData } from '@huabu/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  MAX_EXPORT_ITEMS,
  buildExportItems,
  downloadBlob,
  exportFileName,
  exportableNodes,
  requestExport,
  type ExportItem,
} from './exportZip'

/**
 * R22 导出内核：纯函数 + 一次 fetch。边界换掉的东西只有全局 `fetch` 与
 * `URL.create/revokeObjectURL`（jsdom 没有后者），其它走真实实现。
 */

function node(
  id: string,
  kind: CanvasNodeData['kind'],
  title: string,
  extra: Partial<CanvasNodeData> = {},
): { id: string; data: CanvasNodeData } {
  return { id, data: { kind, title, status: 'succeeded', ...extra } }
}

interface FakeResponseInit {
  status?: number
  headers?: Record<string, string>
  json?: unknown
  blob?: Blob
}

/** 最小 Response 替身：只实现被测代码真正用到的 ok/status/headers/json/blob */
function fakeResponse(init: FakeResponseInit = {}): Response {
  const status = init.status ?? 200
  const headers = new Map(
    Object.entries(init.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
  )
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    json: async () => {
      if (init.json === undefined) throw new SyntaxError('no json body')
      return init.json
    },
    blob: async () => init.blob ?? new Blob(['PK\u0003\u0004zip'], { type: 'application/zip' }),
  } as unknown as Response
}

function fetchMock(result: () => Promise<Response>) {
  // 参数类型写出来而不是 `vi.fn(result)`：否则 `mock.calls` 定成 `[]`，读不到 url/init
  const mock = vi.fn((_url: string, _init?: RequestInit) => result())
  vi.stubGlobal('fetch', mock)
  return mock
}

const ITEMS: ExportItem[] = [
  { asset_id: 'asset-1', name: '镜头 01 图片' },
  { asset_id: 'asset-2', name: '镜头 02 视频' },
]

describe('exportableNodes：只留真的有文件可导的节点', () => {
  it('图片/视频/音频且有 assetId 的留下，顺序不变', () => {
    const picked = exportableNodes([
      node('n-img', 'image', '镜头 01 图片', { assetId: 'asset-1' }),
      node('n-txt', 'text', '旁白'),
      node('n-vid', 'video', '镜头 02 视频', { assetId: 'asset-2' }),
      node('n-aud', 'audio', '配音 01', { assetId: 'asset-3' }),
    ])

    expect(picked).toEqual([
      { id: 'n-img', assetId: 'asset-1', name: '镜头 01 图片' },
      { id: 'n-vid', assetId: 'asset-2', name: '镜头 02 视频' },
      { id: 'n-aud', assetId: 'asset-3', name: '配音 01' },
    ])
  })

  it('没有产物的图（生成中/失败）不算：assetId 为空就没有文件可打包', () => {
    const picked = exportableNodes([
      node('n-run', 'image', '跑着的图', { status: 'running' }),
      node('n-fail', 'video', '失败的视频', { status: 'failed', assetId: '' }),
      node('n-ok', 'image', '好的图', { assetId: 'asset-9' }),
    ])

    expect(picked.map((item) => item.id)).toEqual(['n-ok'])
  })

  it('文本/转文字/角色卡/剧本不参与，即使它们自己带了 assetId', () => {
    const picked = exportableNodes([
      node('n-text', 'text', '旁白', { assetId: 'asset-text' }),
      node('n-tr', 'transcribe', '转写', { assetId: 'asset-tr' }),
      node('n-char', 'character', '角色卡', { assetId: 'asset-char' }),
      node('n-script', 'script', '剧本', { assetId: 'asset-script' }),
      node('n-dir', 'director', '导演台', { assetId: 'asset-dir' }),
    ])

    expect(picked).toEqual([])
  })
})

describe('buildExportItems：请求体字段名与顺序', () => {
  it('用服务端的 snake_case（asset_id / name），且只有这两个字段', () => {
    const items = buildExportItems([
      node('n-a', 'image', '第一张', { assetId: 'asset-a' }),
      node('n-b', 'audio', '第二段', { assetId: 'asset-b' }),
    ])

    expect(items).toEqual([
      { asset_id: 'asset-a', name: '第一张' },
      { asset_id: 'asset-b', name: '第二段' },
    ])
    expect(Object.keys(items[0]).sort()).toEqual(['asset_id', 'name'])
  })

  it('顺序 = 传入顺序（服务端按这个顺序写 zip 条目）', () => {
    const items = buildExportItems([
      node('n-3', 'video', '第三', { assetId: 'asset-3' }),
      node('n-1', 'image', '第一', { assetId: 'asset-1' }),
      node('n-2', 'image', '第二', { assetId: 'asset-2' }),
    ])

    expect(items.map((item) => item.asset_id)).toEqual(['asset-3', 'asset-1', 'asset-2'])
  })

  it('夹着不可导出的节点也不影响结果', () => {
    const items = buildExportItems([
      node('n-t', 'text', '旁白'),
      node('n-i', 'image', '一张', { assetId: 'asset-i' }),
    ])

    expect(items).toEqual([{ asset_id: 'asset-i', name: '一张' }])
  })
})

describe('requestExport', () => {
  beforeEach(() => {
    localStorage.setItem('huabu_server', 'http://test:8000')
    localStorage.setItem('huabu_token', 'token-a')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('空数组：直接给中文原因，一个请求都不发', async () => {
    const fetch = fetchMock(async () => fakeResponse())

    await expect(requestExport([])).resolves.toEqual({
      ok: false,
      message: '先选中要导出的素材',
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('成功：带 Bearer 头 POST，解析两个响应头计数', async () => {
    const fetch = fetchMock(async () =>
      fakeResponse({
        headers: { 'X-Exported-Count': '2', 'X-Skipped-Count': '1' },
      }),
    )

    const outcome = await requestExport(ITEMS)

    expect(outcome.ok).toBe(true)
    expect(outcome.exported).toBe(2)
    expect(outcome.skipped).toBe(1)
    expect(outcome.blob?.size).toBeGreaterThan(0)

    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('http://test:8000/api/export/zip')
    expect(init?.method).toBe('POST')
    expect(init?.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer token-a',
    })
    expect(JSON.parse(String(init?.body))).toEqual({ items: ITEMS })
  })

  it('响应头缺失时用请求条数兜底，不把成功的导出报成 0 项', async () => {
    fetchMock(async () => fakeResponse())

    const outcome = await requestExport(ITEMS)

    expect(outcome.ok).toBe(true)
    expect(outcome.exported).toBe(ITEMS.length)
    expect(outcome.skipped).toBe(0)
  })

  it('未登录/登录过期（401）：提示重新登录', async () => {
    fetchMock(async () => fakeResponse({ status: 401 }))

    const outcome = await requestExport(ITEMS)

    expect(outcome).toEqual({ ok: false, message: '登录状态已失效，请重新登录' })
    expect(outcome.blob).toBeUndefined()
  })

  it('409：用服务端 message（全部被跳过 / 超总量上限都走这里）', async () => {
    fetchMock(async () =>
      fakeResponse({
        status: 409,
        json: { code: 'nothing_exported', message: '这些素材的文件都已丢失，无法打包' },
      }),
    )

    await expect(requestExport(ITEMS)).resolves.toEqual({
      ok: false,
      message: '这些素材的文件都已丢失，无法打包',
    })
  })

  it('409 但没有可读的 message 时回落到通用文案', async () => {
    fetchMock(async () => fakeResponse({ status: 409 }))

    await expect(requestExport(ITEMS)).resolves.toEqual({
      ok: false,
      message: '导出失败，请稍后重试',
    })
  })

  it('其它 HTTP 错误（500）：通用文案，不把服务端堆栈丢给用户', async () => {
    fetchMock(async () =>
      fakeResponse({ status: 500, json: { message: 'Traceback (most recent call last)...' } }),
    )

    await expect(requestExport(ITEMS)).resolves.toEqual({
      ok: false,
      message: '导出失败，请稍后重试',
    })
  })

  it('网络中断（fetch 抛）也算失败，不向上抛异常', async () => {
    fetchMock(async () => {
      throw new TypeError('Failed to fetch')
    })

    await expect(requestExport(ITEMS)).resolves.toEqual({
      ok: false,
      message: '导出失败，请稍后重试',
    })
  })

  it(`超过 ${MAX_EXPORT_ITEMS} 项在本地就拦下，说清"分批"，不发注定 422 的请求`, async () => {
    const fetch = fetchMock(async () => fakeResponse())
    const tooMany: ExportItem[] = Array.from({ length: MAX_EXPORT_ITEMS + 1 }, (_, index) => ({
      asset_id: `asset-${index}`,
      name: `第 ${index} 项`,
    }))

    const outcome = await requestExport(tooMany)

    expect(outcome.ok).toBe(false)
    expect(outcome.message).toContain(`最多导出 ${MAX_EXPORT_ITEMS} 项`)
    expect(outcome.message).toContain('分批')
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('downloadBlob：创建 → 点击 → 移除 → 释放', () => {
  const events: string[] = []
  let clicked: HTMLAnchorElement[] = []

  beforeEach(() => {
    events.length = 0
    clicked = []
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn((_blob: Blob) => {
        events.push('create')
        return 'blob:huabu-1'
      }),
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn((_href: string) => {
        events.push('revoke')
      }),
    })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      events.push('click')
      clicked.push(this)
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('建了带 download 的 <a>、点过、从 DOM 摘掉，并在延迟后释放 URL', () => {
    vi.useFakeTimers()
    const blob = new Blob(['zip'], { type: 'application/zip' })

    downloadBlob(blob, '华埠导出-20261102-1830.zip')

    expect(URL.createObjectURL).toHaveBeenCalledWith(blob)
    expect(clicked).toHaveLength(1)
    expect(clicked[0].download).toBe('华埠导出-20261102-1830.zip')
    expect(clicked[0].href).toBe('blob:huabu-1')
    // 移出文档：否则每导一次都往 body 里留一个死节点
    expect(clicked[0].isConnected).toBe(false)
    expect(document.querySelectorAll('a')).toHaveLength(0)
    expect(events).toEqual(['create', 'click'])

    // 释放放在 click 之后一拍：立刻 revoke 会把刚发起的下载掐断
    vi.advanceTimersByTime(1000)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:huabu-1')
    expect(events).toEqual(['create', 'click', 'revoke'])
  })

  it('释放失败不能吞掉下载：download 已经点过，revoke 抛错也不外溢', () => {
    vi.useFakeTimers()
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => {
        throw new TypeError('revokeObjectURL is not a function')
      }),
    })

    downloadBlob(new Blob(['zip']), 'a.zip')

    expect(events).toEqual(['create', 'click'])
    expect(() => vi.advanceTimersByTime(1000)).not.toThrow()
  })
})

describe('exportFileName', () => {
  it('按本地时间出 YYYYMMDD-HHmm，分钟补零', () => {
    expect(exportFileName(new Date(2026, 10, 2, 18, 30))).toBe('华埠导出-20261102-1830.zip')
    expect(exportFileName(new Date(2027, 0, 5, 9, 7))).toBe('华埠导出-20270105-0907.zip')
  })
})
