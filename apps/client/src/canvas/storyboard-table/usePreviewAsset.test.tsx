import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchAssetBlob } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'

import { usePreviewAsset } from './usePreviewAsset'

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchAssetBlob: vi.fn(),
}))

let identity = { server: 'http://test:8000', userId: 'user-a' }
vi.mock('@/store/identity', async (original) => ({
  ...await original<typeof import('@/store/identity')>(),
  currentIdentity: () => identity,
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

beforeEach(() => {
  identity = { server: 'http://test:8000', userId: 'user-a' }
  useCanvasStore.setState({ canvasId: 'canvas-1' })
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project' })
  vi.mocked(fetchAssetBlob).mockReset()
  URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('分镜表素材预览（鉴权 + 上下文绑定）', () => {
  it('没有素材时不发请求，状态是 idle', () => {
    const { result } = renderHook(() => usePreviewAsset(undefined))
    expect(result.current.status).toBe('idle')
    expect(fetchAssetBlob).not.toHaveBeenCalled()
  })

  it('拉取成功后给出 blob URL', async () => {
    vi.mocked(fetchAssetBlob).mockResolvedValue('blob:a1')
    const { result } = renderHook(() => usePreviewAsset('a1'))
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.url).toBe('blob:a1')
    expect(fetchAssetBlob).toHaveBeenCalledWith('a1')
  })

  it('换素材的当帧不显示上一张图（旧图不闪一下）', async () => {
    vi.mocked(fetchAssetBlob)
      .mockResolvedValueOnce('blob:a1')
      .mockReturnValueOnce(deferred<string>().promise)
    const { result, rerender } = renderHook(({ id }: { id: string }) => usePreviewAsset(id), {
      initialProps: { id: 'a1' },
    })
    await waitFor(() => expect(result.current.url).toBe('blob:a1'))

    rerender({ id: 'a2' })
    // 同步断言：新素材还没回来，绝不能还挂着 a1 的 url
    expect(result.current.url).toBeUndefined()
    expect(result.current.status).toBe('loading')
  })

  it('换素材后释放上一张的 blob URL', async () => {
    vi.mocked(fetchAssetBlob)
      .mockResolvedValueOnce('blob:a1')
      .mockResolvedValueOnce('blob:a2')
    const { result, rerender } = renderHook(({ id }: { id: string }) => usePreviewAsset(id), {
      initialProps: { id: 'a1' },
    })
    await waitFor(() => expect(result.current.url).toBe('blob:a1'))
    rerender({ id: 'a2' })
    await waitFor(() => expect(result.current.url).toBe('blob:a2'))
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:a1')
  })

  it('卸载后才到的响应立即释放，不写任何状态', async () => {
    const pending = deferred<string>()
    vi.mocked(fetchAssetBlob).mockReturnValue(pending.promise)
    const { unmount } = renderHook(() => usePreviewAsset('a1'))
    unmount()
    await act(async () => {
      pending.resolve('blob:late')
      await pending.promise
    })
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:late')
  })

  it('身份变了就丢弃旧身份下发出的响应并释放 URL', async () => {
    const old = deferred<string>()
    const fresh = deferred<string>()
    vi.mocked(fetchAssetBlob).mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
    const { result, rerender } = renderHook(() => usePreviewAsset('a1'))
    identity = { server: 'http://test:8000', userId: 'user-b' }
    rerender()
    await act(async () => {
      old.resolve('blob:old-user')
      await old.promise
    })
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:old-user')
    // 新身份自己的请求还没回来：绝不借用旧身份的结果
    expect(result.current.url).toBeUndefined()
    expect(result.current.status).toBe('loading')
  })

  it('导航目标换了画布（旧图还没卸载）时丢弃响应', async () => {
    const pending = deferred<string>()
    vi.mocked(fetchAssetBlob).mockReturnValue(pending.promise)
    const { result } = renderHook(() => usePreviewAsset('a1'))
    act(() => {
      useProjectStore.setState({ canvasId: 'canvas-2' })
    })
    await act(async () => {
      pending.resolve('blob:stale-canvas')
      await pending.promise
    })
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:stale-canvas')
    expect(result.current.status).toBe('error')
  })

  it('已经 ready 之后换身份：同一个 assetId 也必须立刻不显示旧 URL', async () => {
    vi.mocked(fetchAssetBlob).mockResolvedValue('blob:a1')
    const { result, rerender } = renderHook(() => usePreviewAsset('a1'))
    await waitFor(() => expect(result.current.url).toBe('blob:a1'))

    identity = { server: 'http://test:8000', userId: 'user-b' }
    rerender()
    // 关键：不是等下一次请求回来才换，而是这一帧就不能再挂着上一个人的图
    expect(result.current.url).toBeUndefined()
    expect(result.current.status).not.toBe('ready')
  })

  it('已经 ready 之后导航目标换画布：立刻不显示旧 URL', async () => {
    vi.mocked(fetchAssetBlob).mockResolvedValue('blob:a1')
    const { result } = renderHook(() => usePreviewAsset('a1'))
    await waitFor(() => expect(result.current.url).toBe('blob:a1'))

    act(() => { useProjectStore.setState({ canvasId: 'canvas-2' }) })
    expect(result.current.url).toBeUndefined()
    expect(result.current.status).not.toBe('ready')
  })

  it('同一画布 loadFromServer 刷新世代后，已 ready 的旧 URL 立即不再显示', async () => {
    vi.mocked(fetchAssetBlob).mockResolvedValue('blob:a1')
    const { result } = renderHook(() => usePreviewAsset('a1'))
    await waitFor(() => expect(result.current.url).toBe('blob:a1'))

    // 画布 id、token、asset 都没变，只是世代刷新了（重新拉取/重新登录）
    act(() => {
      useCanvasStore.getState().loadFromServer({
        canvas_id: 'canvas-1', name: '画布', version: 9,
        viewport: { x: 0, y: 0, zoom: 1 }, nodes: [], edges: [], groups: [],
      })
    })
    expect(result.current.url).toBeUndefined()
    expect(result.current.status).not.toBe('ready')
  })

  it('拉取失败有明确占位状态', async () => {
    vi.mocked(fetchAssetBlob).mockRejectedValue(new Error('boom'))
    const { result } = renderHook(() => usePreviewAsset('a1'))
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.url).toBeUndefined()
  })

  it('没有画布或身份时不发请求，直接给出失败占位', () => {
    useCanvasStore.setState({ canvasId: null })
    const { result } = renderHook(() => usePreviewAsset('a1'))
    expect(fetchAssetBlob).not.toHaveBeenCalled()
    expect(result.current.status).toBe('error')
  })
})
