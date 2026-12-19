import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 新增的素材 API 回归：视频上传走 /api/upload/video；
 * 取素材 Blob 必须带 Authorization 头（工作台不允许把 token 拼进 URL）。
 */
const fetchMock = vi.fn()

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  localStorage.setItem('huabu_token', 'test-token')
})

const { fetchAssetBlobData, uploadVideo, listLibrary } = await import('@/api/client')

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response
}

describe('uploadVideo', () => {
  it('POST 到 /api/upload/video 并带 Bearer token', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ asset_id: 'a1', kind: 'video', mime: 'video/mp4', bytes: 10, filename: 'x.mp4' }),
    )
    const file = new File(['x'], 'x.mp4', { type: 'video/mp4' })
    const result = await uploadVideo(file)

    expect(result.asset_id).toBe('a1')
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toContain('/api/upload/video')
    expect(init.method).toBe('POST')
    expect(init.headers.Authorization).toBe('Bearer test-token')
    expect(init.body).toBeInstanceOf(FormData)
  })

  it('服务端拒绝时抛 ApiError 并带上后端消息', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ code: 'invalid_content', message: '文件内容不是可识别的 mp4/mov/webm 容器' }, 400),
    )
    await expect(uploadVideo(new File(['x'], 'x.mp4', { type: 'video/mp4' }))).rejects.toThrow(
      /mp4\/mov\/webm/,
    )
  })
})

describe('fetchAssetBlobData', () => {
  it('带 Authorization 取 Blob，返回 mime 而不是 URL', async () => {
    const blob = new Blob(['pixels'], { type: 'image/png' })
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png' }),
      blob: async () => blob,
    } as unknown as Response)

    const result = await fetchAssetBlobData('asset-9')
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toContain('/api/assets/asset-9')
    expect(init.headers.Authorization).toBe('Bearer test-token')
    expect(result.blob).toBe(blob)
    expect(result.mime).toBe('image/png')
    expect(result.name).toBe('asset-9')
  })

  it('401 时抛错（工作台会展示"素材加载失败"，不会拿空 Blob 硬开）', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 401,
      headers: new Headers(),
      blob: async () => new Blob([]),
    } as unknown as Response)
    await expect(fetchAssetBlobData('asset-9')).rejects.toThrow(/素材加载失败/)
  })
})

describe('listLibrary', () => {
  it('支持按 video 过滤', async () => {
    fetchMock.mockResolvedValue(jsonResponse([]))
    await listLibrary('video')
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/api/library?kind=video')
  })
})
