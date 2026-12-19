import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchAssetBlobData } from '@/api/client'

import { loadSheet, SheetLoadError } from './sheetSource'

/**
 * 源图加载层：这层唯一的正确性标准是**资源不放不漏**。
 * 拼 9 张图漏一个 bitmap/objectURL 看不出问题；连开几次窗口就能吃掉几百兆，
 * 而且现象是"浏览器越来越卡"，没人会想到是拼图窗口。
 *
 * 解码这一侧用假 `createImageBitmap`：它返回的对象带 `close()`，正好能数释放次数。
 */

vi.mock('@/api/client', async (original) => ({
  ...await original<typeof import('@/api/client')>(),
  fetchAssetBlobData: vi.fn(),
}))

const bitmap = () => {
  const close = vi.fn()
  return { width: 800, height: 600, close, closed: close }
}

const decode = vi.fn()

beforeEach(() => {
  decode.mockReset()
  ;(globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = decode
  vi.mocked(fetchAssetBlobData).mockReset().mockResolvedValue({
    blob: new Blob(['x'], { type: 'image/png' }),
    mime: 'image/png',
    name: 'a.png',
  })
})

afterEach(() => {
  delete (globalThis as unknown as { createImageBitmap?: unknown }).createImageBitmap
  vi.restoreAllMocks()
})

const node = (id: string, assetId = `asset-${id}`) => ({ id, title: `图 ${id}`, assetId })

describe('loadSheet：成功路径', () => {
  it('按顺序返回源图与尺寸，release 一次性放掉全部', async () => {
    const first = bitmap()
    const second = bitmap()
    decode.mockResolvedValueOnce(first).mockResolvedValueOnce(second)

    const loaded = await loadSheet([node('a'), node('b')])
    expect(loaded.sources.map((source) => source.id)).toEqual(['a', 'b'])
    expect(loaded.sources[0]).toMatchObject({ width: 800, height: 600, title: '图 a' })
    expect(loaded.images).toHaveLength(2)

    loaded.release()
    expect(first.close).toHaveBeenCalledTimes(1)
    expect(second.close).toHaveBeenCalledTimes(1)
  })

  it('release 可以重复调用（调用方清理时不必记得自己调过几次）', async () => {
    const first = bitmap()
    decode.mockResolvedValueOnce(first)
    const loaded = await loadSheet([node('a')])
    loaded.release()
    loaded.release()
    // 幂等：第二次不该再关一遍，否则一旦有人对同一个 bitmap 关两次就是隐患
    expect(first.close).toHaveBeenCalledTimes(1)
  })
})

describe('loadSheet：失败路径都要释放已有的', () => {
  it('第二张取字节失败时，第一张的 bitmap 必须被关掉', async () => {
    const first = bitmap()
    decode.mockResolvedValueOnce(first)
    vi.mocked(fetchAssetBlobData)
      .mockResolvedValueOnce({ blob: new Blob(['x'], { type: 'image/png' }), mime: 'image/png', name: 'a' })
      .mockRejectedValueOnce(new Error('404'))

    await expect(loadSheet([node('a'), node('b')])).rejects.toBeInstanceOf(SheetLoadError)
    expect(first.close).toHaveBeenCalledTimes(1)
  })

  it('失败原因里带节点标题，用户知道是哪一张', async () => {
    decode.mockResolvedValueOnce(bitmap())
    vi.mocked(fetchAssetBlobData)
      .mockResolvedValueOnce({ blob: new Blob(['x'], { type: 'image/png' }), mime: 'image/png', name: 'a' })
      .mockRejectedValueOnce(new Error('404'))

    const error = await loadSheet([node('a'), node('b')]).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(SheetLoadError)
    expect((error as SheetLoadError).nodeTitle).toBe('图 b')
    expect((error as SheetLoadError).message).toContain('图 b')
  })

  it('解码抛错时也包成 SheetLoadError（DOMException 不会自己带上节点标题）', async () => {
    const first = bitmap()
    decode.mockResolvedValueOnce(first).mockRejectedValueOnce(new DOMException('bad image'))

    const error = await loadSheet([node('a'), node('b')]).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(SheetLoadError)
    expect((error as SheetLoadError).nodeTitle).toBe('图 b')
    expect((error as SheetLoadError).message).toContain('无法解码')
    // 已经解好的一张同样要释放
    expect(first.close).toHaveBeenCalledTimes(1)
  })

  it('解码出零尺寸时释放这一张并报错', async () => {
    const broken = { width: 0, height: 0, close: vi.fn() }
    decode.mockResolvedValueOnce(broken)

    await expect(loadSheet([node('a')])).rejects.toBeInstanceOf(SheetLoadError)
    expect(broken.close).toHaveBeenCalledTimes(1)
  })

  it('取消标记生效时立刻中止，且之前解好的要释放', async () => {
    const first = bitmap()
    decode.mockResolvedValueOnce(first)
    let calls = 0

    await expect(
      loadSheet([node('a'), node('b')], () => {
        calls += 1
        return calls > 1
      }),
    ).rejects.toBeInstanceOf(SheetLoadError)
    expect(first.close).toHaveBeenCalledTimes(1)
  })
})

describe('loadSheet：调用顺序', () => {
  it('按传入顺序取字节与解码（拼合顺序靠它保证）', async () => {
    decode.mockResolvedValue(bitmap())
    await loadSheet([node('c'), node('a'), node('b')])
    expect(vi.mocked(fetchAssetBlobData).mock.calls.map((call) => call[0])).toEqual([
      'asset-c',
      'asset-a',
      'asset-b',
    ])
  })

  it('空列表返回空结果，不报错', async () => {
    const loaded = await loadSheet([])
    expect(loaded.sources).toEqual([])
    expect(loaded.images).toEqual([])
    loaded.release()
  })
})
