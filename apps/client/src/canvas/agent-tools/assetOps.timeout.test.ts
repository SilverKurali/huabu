/**
 * 素材删除/恢复的**超时**边界。
 *
 * 为什么单独测：这是 Agent 里唯一可能让用户永久"处理中…"的地方 —— 裸 `fetch`
 * 没有超时，请求发出去不回来就永远等。而且超时**不等于失败**：请求很可能已经
 * 到服务端并真删了，只是回执没回来，所以提示必须是"结果未知，请刷新确认"。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ASSET_TIMEOUT_MS, AssetOpTimeout, deleteAgentAsset, restoreAgentAsset } from './assetOps'

const realFetch = globalThis.fetch

/** 一直挂着、只在 abort 时 reject 的 fetch（复现"请求发出去没回来"） */
function hangingFetch() {
  const fn = vi.fn(
    (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal
        signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
        })
      }),
  )
  vi.stubGlobal('fetch', fn)
  return fn
}

beforeEach(() => {
  localStorage.setItem('huabu_token', 't')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  globalThis.fetch = realFetch
  localStorage.clear()
})

describe('删除/恢复请求超时', () => {
  it('删除超时抛 AssetOpTimeout，文案是「结果未知」而不是「失败」', async () => {
    vi.useFakeTimers()
    hangingFetch()
    const caught = deleteAgentAsset('asset-1').catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(ASSET_TIMEOUT_MS + 1)
    const timeout = (await caught) as AssetOpTimeout
    expect(timeout).toBeInstanceOf(AssetOpTimeout)
    expect(timeout.name).toBe('AssetOpTimeout')
    expect(timeout.action).toBe('删除')
    expect(timeout.timeoutMs).toBe(ASSET_TIMEOUT_MS)
    expect(timeout.message).toContain('结果未知')
    expect(timeout.message).toContain('刷新')
    // 绝不能对用户说"失败"：请求可能已经生效了
    expect(timeout.message).not.toContain('失败')
  })

  it('超时后会 abort 掉请求（signal 真的被触发，不是只丢个 Promise）', async () => {
    vi.useFakeTimers()
    const fn = hangingFetch()
    const pending = deleteAgentAsset('asset-1').catch((e: unknown) => e)
    const signal = (fn.mock.calls[0][1] as RequestInit).signal
    expect(signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(ASSET_TIMEOUT_MS + 1)
    await pending
    expect(signal?.aborted).toBe(true)
  })

  it('恢复超时同样是「未知」而不是失败', async () => {
    vi.useFakeTimers()
    hangingFetch()
    const caught = restoreAgentAsset('asset-1').catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(ASSET_TIMEOUT_MS + 1)
    const timeout = (await caught) as AssetOpTimeout
    expect(timeout).toBeInstanceOf(AssetOpTimeout)
    expect(timeout.action).toBe('恢复')
    expect(timeout.message).toContain('结果未知')
    expect(timeout.message).not.toContain('失败')
  })

  it('正常返回时不等满超时，且删除带 confirm:true（用户刚点了确认）', async () => {
    vi.useFakeTimers()
    const fn = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, id: 'asset-1', label: '图.png', file_trashed: true, restorable: true }),
    } as unknown as Response)
    vi.stubGlobal('fetch', fn)

    const receipt = await deleteAgentAsset('asset-1')
    expect(receipt.restorable).toBe(true)
    const init = fn.mock.calls[0][1] as RequestInit
    expect(JSON.parse(String(init.body))).toEqual({ asset_id: 'asset-1', confirm: true })
    // 定时器必须清掉，否则测试结束还有悬挂的 timeout
    expect(vi.getTimerCount()).toBe(0)
  })

  it('非超时的网络错误原样抛出（那是"没连上"，不是"结果未知"）', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    const caught = deleteAgentAsset('asset-1').catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(0)
    const error = (await caught) as Error
    expect(error).toBeInstanceOf(TypeError)
    expect(error).not.toBeInstanceOf(AssetOpTimeout)
  })

  it('服务端明确拒绝时仍然抛普通错误（这条才该说"失败"）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 409,
        json: async () => ({ code: 'asset_in_use', message: '这个素材正在被节点引用' }),
      } as unknown as Response),
    )
    await expect(deleteAgentAsset('asset-1')).rejects.toThrow('这个素材正在被节点引用')
  })
})
