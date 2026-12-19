/**
 * §1.6：`fetchAssetBlobData` 是裸 `fetch`，没有超时 —— 服务端不返回，界面就永远
 * 停在"正在加载视频画面…"，用户除了刷新整个应用没有别的出路。
 *
 * 这些用例锁三件事：
 * 1. 超时要**抛**出来（不是静默挂着），且文案是"结果未知，请刷新确认"，**不含"失败"**；
 * 2. 没超时**不许**误报成超时（正常响应、服务端 4xx 都得是原来的错误）；
 * 3. 调用方自己取消（切走/关窗）不能被说成"超时" —— 那是两件事。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, RequestTimeoutError, fetchAssetBlobData } from './client'

/**
 * 永不自己返回的 fetch：只有 signal 被 abort 时才 reject（模拟"请求发出去了，
 * 服务端一直没回"）。这是真实场景里唯一会导致永久 loading 的形状。
 */
function stubHangingFetch() {
  const seen: { url: string; signal: AbortSignal | undefined }[] = []
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const signal = init?.signal ?? undefined
    seen.push({ url: String(url), signal })
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        const error = new Error('The operation was aborted.')
        error.name = 'AbortError'
        reject(error)
      })
    })
  }))
  return seen
}

function stubOkFetch(blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'video/mp4' })) {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    status: 200,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'video/mp4' : null) },
    blob: async () => blob,
  }) as unknown as Response))
}

beforeEach(() => {
  localStorage.setItem('huabu_token', 'token-a')
  localStorage.setItem('huabu_server', 'http://test:8000')
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('fetchAssetBlobData 超时', () => {
  it('15 秒没回音就抛超时，且说的是"结果未知"而不是"失败"', async () => {
    stubHangingFetch()

    const pending = fetchAssetBlobData('asset-1')
    // 先挂上 catch，避免 fake timer 推进时出现 unhandled rejection
    const captured = pending.catch((error: unknown) => error)

    await vi.advanceTimersByTimeAsync(14_999)
    // 还没到点：不许提前抛
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(1)
    const error = await captured

    expect(error).toBeInstanceOf(RequestTimeoutError)
    expect((error as RequestTimeoutError).timeoutMs).toBe(15_000)
    const message = (error as RequestTimeoutError).message
    expect(message).toContain('素材下载')
    expect(message).toContain('操作结果未知')
    expect(message).toContain('刷新')
    // 关键口径：请求可能已经到服务端并生效了，说"失败"就是骗用户
    expect(message).not.toContain('失败')
  })

  it('超时后请求真的被 abort 掉了，不会留在后台继续占着连接', async () => {
    const seen = stubHangingFetch()

    const pending = fetchAssetBlobData('asset-2')
    const captured = pending.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(15_000)
    await captured

    expect(seen).toHaveLength(1)
    expect(seen[0].signal?.aborted).toBe(true)
  })

  it('可以按调用点覆盖超时时间（不是硬编码的 15 秒）', async () => {
    stubHangingFetch()

    const pending = fetchAssetBlobData('asset-3', { timeoutMs: 1_000 })
    const captured = pending.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(1_000)
    const error = await captured

    expect(error).toBeInstanceOf(RequestTimeoutError)
    expect((error as RequestTimeoutError).timeoutMs).toBe(1_000)
  })
})

describe('fetchAssetBlobData 没超时就不许误报', () => {
  it('正常返回：拿到 blob，且定时器被清干净', async () => {
    stubOkFetch()

    const result = await fetchAssetBlobData('asset-4')

    expect(result.mime).toBe('video/mp4')
    expect(result.blob.size).toBe(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('服务端 4xx：抛原来的 ApiError，不是超时', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 404,
      headers: { get: () => null },
    }) as unknown as Response))

    const error = await fetchAssetBlobData('asset-5').catch((caught: unknown) => caught)

    expect(error).not.toBeInstanceOf(RequestTimeoutError)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(404)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('调用方自己取消：抛 AbortError，不许伪装成"超时/结果未知"', async () => {
    stubHangingFetch()
    const controller = new AbortController()

    const pending = fetchAssetBlobData('asset-6', { signal: controller.signal })
    const captured = pending.catch((error: unknown) => error)

    controller.abort()
    const error = await captured

    expect(error).not.toBeInstanceOf(RequestTimeoutError)
    expect((error as Error).name).toBe('AbortError')
    // 取消之后定时器也要收掉
    expect(vi.getTimerCount()).toBe(0)
  })
})
