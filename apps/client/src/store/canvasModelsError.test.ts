/**
 * §1.3：模型目录读取失败不许被吞成"后台没有模型"。
 *
 * 原来 `loadModels` 的 catch 里也把 `modelsLoaded` 置 true，于是"没读到目录"
 * 和"目录里确实一个模型都没有"在界面上长得一模一样：用户只看到"没有可用的模型"，
 * 无处知道其实是没网/服务端 5xx，也没有任何重试动作。
 *
 * 这些用例锁三件事：
 * 1. 失败时 `modelsError` 有话说，且 `modelsLoaded` **保持 false**（没读到就说没读到）；
 * 2. 失败不会把上一轮成功拿到的目录清空（模型下拉不该因为一次网络抖动变空）；
 * 3. `retryModels()` 真的重发请求，并且成功之后错误被清掉。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/api/client', async (original) => {
  const actual = await original<typeof import('@/api/client')>()
  return { ...actual, listModels: vi.fn() }
})

const { listModels } = await import('@/api/client')
const { ApiError, NetworkError } = await import('@/api/client')
const { useCanvasStore } = await import('@/store/canvas')

const IMAGE_MODEL = {
  id: 'img-1',
  provider: 'mock',
  display_name: '图片模型',
  kind: 'image',
  credit_rate: 1,
  supports_reference: true,
}

beforeEach(() => {
  vi.mocked(listModels).mockReset()
  useCanvasStore.setState({
    canvasId: 'canvas-1',
    nodes: [],
    edges: [],
    groups: [],
    models: [],
    modelsLoaded: false,
    modelsFetchedAt: 0,
    modelsError: '',
  })
})

describe('loadModels 失败必须与"没有模型"区分', () => {
  it('成功：目录落地、modelsLoaded 为 true、modelsError 为空', async () => {
    vi.mocked(listModels).mockResolvedValue([IMAGE_MODEL])

    await useCanvasStore.getState().loadModels()

    const state = useCanvasStore.getState()
    expect(state.models).toHaveLength(1)
    expect(state.models[0].id).toBe('img-1')
    expect(state.modelsLoaded).toBe(true)
    expect(state.modelsError).toBe('')
    expect(state.modelsFetchedAt).toBeGreaterThan(0)
  })

  it('服务端 5xx：modelsError 说清是服务端返回的，且 modelsLoaded 仍然是 false', async () => {
    vi.mocked(listModels).mockRejectedValue(new ApiError('server_error', '内部错误', 500))

    await useCanvasStore.getState().loadModels()

    const state = useCanvasStore.getState()
    // 期望值是字面量：状态码 500 必须出现在给用户看的句子里
    expect(state.modelsError).toContain('500')
    expect(state.modelsError).toContain('读不到模型目录')
    // 关键：失败**不许**冒充"已加载"（旧 bug 就是这里置了 true）
    expect(state.modelsLoaded).toBe(false)
    expect(state.models).toHaveLength(0)
  })

  it('连不上服务器：说法是网络问题，不是"没有模型"', async () => {
    vi.mocked(listModels).mockRejectedValue(new NetworkError())

    await useCanvasStore.getState().loadModels()

    const state = useCanvasStore.getState()
    expect(state.modelsError).toBe('读不到模型目录：连不上服务器（检查网络或服务地址）')
    expect(state.modelsLoaded).toBe(false)
  })

  it('其它未知错误也有一句可读的话，不会静默', async () => {
    vi.mocked(listModels).mockRejectedValue(new Error('boom'))

    await useCanvasStore.getState().loadModels()

    expect(useCanvasStore.getState().modelsError).toBe('读不到模型目录：请求失败，请重试')
  })

  it('失败不会把上一轮成功拿到的目录清空', async () => {
    useCanvasStore.setState({
      models: [IMAGE_MODEL],
      modelsLoaded: true,
      modelsFetchedAt: 123,
      modelsError: '',
    })
    vi.mocked(listModels).mockRejectedValue(new NetworkError())

    await useCanvasStore.getState().loadModels()

    const state = useCanvasStore.getState()
    expect(state.models).toHaveLength(1)
    expect(state.models[0].id).toBe('img-1')
    // 目录还在（下拉不会变空），但"这次没读到"这件事被记下来了
    expect(state.modelsError).not.toBe('')
    expect(state.modelsLoaded).toBe(true)
  })
})

describe('retryModels：给用户一个能重试的动作', () => {
  it('失败后重试成功：错误被清掉，目录到位', async () => {
    vi.mocked(listModels).mockRejectedValue(new NetworkError())
    await useCanvasStore.getState().loadModels()
    expect(useCanvasStore.getState().modelsError).not.toBe('')

    vi.mocked(listModels).mockResolvedValue([IMAGE_MODEL])
    await useCanvasStore.getState().retryModels()

    const state = useCanvasStore.getState()
    expect(state.modelsError).toBe('')
    expect(state.modelsLoaded).toBe(true)
    expect(state.models).toHaveLength(1)
    // 真的重发了请求，不是在本地"清错误假装成功"
    expect(vi.mocked(listModels)).toHaveBeenCalledTimes(2)
  })

  it('重试仍然失败：错误重新写回来，界面不会假装成功', async () => {
    vi.mocked(listModels).mockRejectedValue(new Error('boom'))
    await useCanvasStore.getState().loadModels()
    expect(useCanvasStore.getState().modelsError).toBe('读不到模型目录：请求失败，请重试')

    vi.mocked(listModels).mockRejectedValue(new ApiError('server_error', '内部错误', 503))
    await useCanvasStore.getState().retryModels()

    const state = useCanvasStore.getState()
    expect(state.modelsError).toContain('503')
    expect(state.modelsLoaded).toBe(false)
  })

  it('重试会无视新鲜度门闸：刚失败过也要真的发一次请求', async () => {
    vi.mocked(listModels).mockRejectedValue(new NetworkError())
    await useCanvasStore.getState().loadModels()
    // 失败已经把 modelsFetchedAt 留在 0；这里故意把它推到"很新鲜"
    useCanvasStore.setState({ modelsFetchedAt: Date.now() })

    vi.mocked(listModels).mockResolvedValue([IMAGE_MODEL])
    await useCanvasStore.getState().retryModels()

    expect(vi.mocked(listModels)).toHaveBeenCalledTimes(2)
    expect(useCanvasStore.getState().modelsLoaded).toBe(true)
  })
})
