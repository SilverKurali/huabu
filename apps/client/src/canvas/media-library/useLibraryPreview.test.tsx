import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchAssetBlob } from '@/api/client'
import { useProjectStore } from '@/project/store'
import { useCanvasStore } from '@/store/canvas'

import { useLibraryPreview } from './useLibraryPreview'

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
  localStorage.clear()
  localStorage.setItem('huabu_token', 'token-a')
  identity = { server: 'http://test:8000', userId: 'user-a' }
  useCanvasStore.setState({ canvasId: 'canvas-1' })
  useProjectStore.setState({ canvasId: 'canvas-1', projectId: 'project' })
  vi.mocked(fetchAssetBlob).mockReset()
  URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('素材中心预览（按需一项 + 上下文绑定）', () => {
  it('没点预览时一个字节都不拉', () => {
    const { result } = renderHook(() => useLibraryPreview(undefined))
    expect(result.current.status).toBe('idle')
    expect(fetchAssetBlob).not.toHaveBeenCalled()
  })

  it('点开一项才拉取，并给出 blob URL', async () => {
    vi.mocked(fetchAssetBlob).mockResolvedValue('blob:a1')
    const { result } = renderHook(() => useLibraryPreview('a1'))
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.url).toBe('blob:a1')
    expect(fetchAssetBlob).toHaveBeenCalledTimes(1)
    expect(fetchAssetBlob).toHaveBeenCalledWith('a1')
  })

  it('换一项时当帧不给旧 URL，且旧的 blob URL 被释放', async () => {
    vi.mocked(fetchAssetBlob)
      .mockResolvedValueOnce('blob:a1')
      .mockReturnValueOnce(deferred<string>().promise)
    const { result, rerender } = renderHook(({ id }: { id: string }) => useLibraryPreview(id), {
      initialProps: { id: 'a1' },
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))

    rerender({ id: 'a2' })
    // 新素材还没回来：只能是 loading，绝不能还挂着 a1 的画面
    expect(result.current.status).toBe('loading')
    expect(result.current.url).toBeUndefined()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:a1')

    await act(async () => { await Promise.resolve() })
  })

  it('同一个素材不会被重复拉取（按需一次）', async () => {
    vi.mocked(fetchAssetBlob).mockResolvedValue('blob:a1')
    const { result, rerender } = renderHook(({ id }: { id: string }) => useLibraryPreview(id), {
      initialProps: { id: 'a1' },
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    rerender({ id: 'a1' })
    await act(async () => { await Promise.resolve() })
    expect(fetchAssetBlob).toHaveBeenCalledTimes(1)
  })

  it('卸载时释放已经拿到的 URL', async () => {
    vi.mocked(fetchAssetBlob).mockResolvedValue('blob:a1')
    const { result, unmount } = renderHook(() => useLibraryPreview('a1'))
    await waitFor(() => expect(result.current.status).toBe('ready'))
    unmount()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:a1')
  })

  it('晚到的响应在换账号后作废并释放，绝不写进新身份', async () => {
    const pending = deferred<string>()
    // 第一次请求挂住；换身份后 hook 会按新身份重来一次，第二次同样先挂住
    vi.mocked(fetchAssetBlob)
      .mockReturnValueOnce(pending.promise)
      .mockReturnValueOnce(new Promise<string>(() => {}))
    const { result } = renderHook(() => useLibraryPreview('a1'))
    expect(result.current.status).toBe('loading')

    // 请求在飞时换了账号（同 subject 重新登录也算：token 变了）
    localStorage.setItem('huabu_token', 'token-b')
    await act(async () => {
      pending.resolve('blob:late')
      await Promise.resolve()
    })

    // 旧身份取回的字节必须立刻释放，且一个像素都不许显示
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:late')
    expect(result.current.status).toBe('loading')
    expect(result.current.url).toBeUndefined()
  })

  it('切画布后（导航目标已变）旧预览立刻不可用', async () => {
    vi.mocked(fetchAssetBlob).mockResolvedValue('blob:a1')
    const { result } = renderHook(() => useLibraryPreview('a1'))
    await waitFor(() => expect(result.current.status).toBe('ready'))

    act(() => { useProjectStore.setState({ canvasId: 'canvas-2' }) })
    await waitFor(() => expect(result.current.status).not.toBe('ready'))
  })

  it('取不到字节时如实报错，重试会重新拉一次', async () => {
    vi.mocked(fetchAssetBlob)
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce('blob:a1-retry')
    const { result } = renderHook(() => useLibraryPreview('a1'))
    await waitFor(() => expect(result.current.status).toBe('error'))

    act(() => { result.current.retry() })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.url).toBe('blob:a1-retry')
    expect(fetchAssetBlob).toHaveBeenCalledTimes(2)
  })
})
