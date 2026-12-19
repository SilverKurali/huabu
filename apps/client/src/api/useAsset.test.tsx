import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useCanvasStore } from '@/store/canvas'

import { useAsset } from './useAsset'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function mediaResponse(contentType = 'image/png') {
  return new Response(new Blob(['media'], { type: contentType }), {
    headers: { 'content-type': contentType },
  })
}

function textResponse(text: string) {
  return new Response(text, { headers: { 'content-type': 'text/plain' } })
}

function stubBlobUrls() {
  let sequence = 0
  const createObjectURL = vi.fn(() => `blob:url-${++sequence}`)
  const revokeObjectURL = vi.fn()
  vi.stubGlobal('URL', Object.assign(class extends URL {}, {
    createObjectURL,
    revokeObjectURL,
  }))
  return { createObjectURL, revokeObjectURL }
}

beforeEach(() => {
  useCanvasStore.setState({ reloadToken: 0 })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  localStorage.clear()
  useCanvasStore.setState({ reloadToken: 0 })
})

describe('useAsset', () => {
  it('使用用户配置的服务器拉取素材，而不是固定请求默认服务器', async () => {
    localStorage.setItem('huabu_server', 'http://127.0.0.1:8011')
    localStorage.setItem('huabu_token', 'mock-token')
    const fetcher = vi.fn().mockResolvedValue(textResponse('模拟文案'))
    vi.stubGlobal('fetch', fetcher)

    const { result } = renderHook(() => useAsset('asset-server'))

    await waitFor(() => expect(result.current?.text).toBe('模拟文案'))
    expect(fetcher.mock.calls[0][0]).toBe('http://127.0.0.1:8011/api/assets/asset-server')
    expect(fetcher.mock.calls[0][1].headers.Authorization).toBe('Bearer mock-token')
  })

  it('同服务器、会话、素材和 reloadToken 的并发订阅只发一次请求并共享 Blob URL', async () => {
    localStorage.setItem('huabu_server', 'http://shared:8000')
    localStorage.setItem('huabu_token', 'shared-token')
    const pending = deferred<Response>()
    const fetcher = vi.fn().mockReturnValue(pending.promise)
    const { createObjectURL } = stubBlobUrls()
    vi.stubGlobal('fetch', fetcher)

    const first = renderHook(() => useAsset('asset-shared'))
    const second = renderHook(() => useAsset('asset-shared'))
    expect(fetcher).toHaveBeenCalledTimes(1)

    pending.resolve(mediaResponse())
    await waitFor(() => {
      expect(first.result.current?.url).toBe('blob:url-1')
      expect(second.result.current?.url).toBe('blob:url-1')
    })
    expect(createObjectURL).toHaveBeenCalledTimes(1)
  })

  it('按订阅计数释放：一个卸载不影响另一个，最后订阅结束后短期保留再 revoke', async () => {
    const fetcher = vi.fn().mockResolvedValue(mediaResponse())
    const { revokeObjectURL } = stubBlobUrls()
    vi.stubGlobal('fetch', fetcher)
    const first = renderHook(() => useAsset('asset-refcount'))
    const second = renderHook(() => useAsset('asset-refcount'))
    await waitFor(() => expect(second.result.current?.url).toBe('blob:url-1'))

    vi.useFakeTimers()
    first.unmount()
    expect(revokeObjectURL).not.toHaveBeenCalled()
    expect(second.result.current?.url).toBe('blob:url-1')

    second.unmount()
    expect(revokeObjectURL).not.toHaveBeenCalled()
    vi.advanceTimersByTime(30_000)
    expect(revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:url-1')
  })

  it('V1 → V2 → V1 复用已完成内容，不重复下载或新建 Blob URL', async () => {
    const fetcher = vi.fn().mockImplementation(() => Promise.resolve(mediaResponse()))
    const { createObjectURL, revokeObjectURL } = stubBlobUrls()
    vi.stubGlobal('fetch', fetcher)
    const { result, rerender } = renderHook(
      ({ assetId }) => useAsset(assetId),
      { initialProps: { assetId: 'asset-v1' } },
    )
    await waitFor(() => expect(result.current?.url).toBe('blob:url-1'))

    rerender({ assetId: 'asset-v2' })
    await waitFor(() => expect(result.current?.url).toBe('blob:url-2'))
    rerender({ assetId: 'asset-v1' })
    await waitFor(() => expect(result.current?.url).toBe('blob:url-1'))

    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(createObjectURL).toHaveBeenCalledTimes(2)
    expect(revokeObjectURL).not.toHaveBeenCalled()
  })

  it('reloadToken 变化重新 GET 并使用新内容', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(textResponse('旧内容'))
      .mockResolvedValueOnce(textResponse('新内容'))
    vi.stubGlobal('fetch', fetcher)
    const { result } = renderHook(() => useAsset('asset-reload'))
    await waitFor(() => expect(result.current?.text).toBe('旧内容'))

    act(() => useCanvasStore.setState({ reloadToken: 1 }))

    await waitFor(() => expect(result.current?.text).toBe('新内容'))
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('切换服务器或 token 后不复用旧会话缓存', async () => {
    localStorage.setItem('huabu_server', 'http://server-a:8000')
    localStorage.setItem('huabu_token', 'account-a')
    const fetcher = vi.fn()
      .mockResolvedValueOnce(textResponse('服务器 A / 账号 A'))
      .mockResolvedValueOnce(textResponse('服务器 B / 账号 A'))
      .mockResolvedValueOnce(textResponse('服务器 B / 账号 B'))
    vi.stubGlobal('fetch', fetcher)
    const { result, rerender } = renderHook(() => useAsset('asset-session'))
    await waitFor(() => expect(result.current?.text).toBe('服务器 A / 账号 A'))

    localStorage.setItem('huabu_server', 'http://server-b:8000')
    rerender()
    await waitFor(() => expect(result.current?.text).toBe('服务器 B / 账号 A'))

    localStorage.setItem('huabu_token', 'account-b')
    rerender()
    await waitFor(() => expect(result.current?.text).toBe('服务器 B / 账号 B'))

    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual([
      'http://server-a:8000/api/assets/asset-session',
      'http://server-b:8000/api/assets/asset-session',
      'http://server-b:8000/api/assets/asset-session',
    ])
    expect(fetcher.mock.calls[2][1].headers.Authorization).toBe('Bearer account-b')
  })

  it('失败不进入完成缓存，相同键的后续订阅可以重试成功', async () => {
    const fetcher = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(textResponse('重试成功'))
    vi.stubGlobal('fetch', fetcher)
    const first = renderHook(() => useAsset('asset-retry'))
    await waitFor(() => expect(first.result.current?.error).toBe('素材加载失败，请刷新画布重试'))
    first.unmount()

    const second = renderHook(() => useAsset('asset-retry'))

    await waitFor(() => expect(second.result.current?.text).toBe('重试成功'))
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('旧 asset 的迟到响应不能覆盖新 asset', async () => {
    const oldResponse = deferred<Response>()
    const newResponse = deferred<Response>()
    const fetcher = vi.fn()
      .mockReturnValueOnce(oldResponse.promise)
      .mockReturnValueOnce(newResponse.promise)
    vi.stubGlobal('fetch', fetcher)
    const { result, rerender } = renderHook(
      ({ assetId }) => useAsset(assetId),
      { initialProps: { assetId: 'asset-old' } },
    )
    rerender({ assetId: 'asset-new' })

    newResponse.resolve(textResponse('新素材'))
    await waitFor(() => expect(result.current?.text).toBe('新素材'))
    await act(async () => {
      oldResponse.resolve(textResponse('旧素材'))
      await oldResponse.promise
      await Promise.resolve()
    })

    expect(result.current?.text).toBe('新素材')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['image/png', 'image'],
    ['video/mp4', 'video'],
    ['audio/mpeg', 'audio'],
  ] as const)('保持 %s 的媒体类型语义', async (contentType, type) => {
    stubBlobUrls()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(mediaResponse(contentType)))
    const { result } = renderHook(() => useAsset(`asset-${type}`))

    await waitFor(() => expect(result.current?.type).toBe(type))
    expect(result.current?.url).toBe('blob:url-1')
  })
})
