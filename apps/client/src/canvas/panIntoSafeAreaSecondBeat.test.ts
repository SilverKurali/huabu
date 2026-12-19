/**
 * 第二拍（450ms）在环境拆掉之后触发的行为。
 *
 * 背景：`panNodeIntoSafeArea` 排两拍 —— 立刻一拍（raf）+ 450ms 后一拍。
 * 组件卸载/测试环境拆除后第二拍照样会跑。此前它在
 * `document.querySelector(...)` 上抛 `ReferenceError: document is not defined`，
 * 变成 unhandled error：整批用例全 passed，vitest 退出码却是 1。
 *
 * 这条用例钉的就是"第二拍撞上空环境时不抛、也不再动视口"。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { panNodeIntoSafeArea } from './panIntoSafeArea'

/** 造一个"右侧越界"的节点矩形：right=1200 > 1023 - 12，第一拍必然要平移。 */
function stubOversizedNode() {
  const el = document.createElement('div')
  // jsdom 上 `el.getBoundingClientRect = ...` 是只读属性，必须 defineProperty 覆盖。
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () =>
      ({
        left: 900,
        top: 100,
        right: 1200,
        bottom: 300,
        width: 300,
        height: 200,
        x: 900,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect,
  })
  // 真环境里四个选择器各查一次；这里统一返回同一个矩形，只为让第一拍算出一个非零位移。
  return vi.spyOn(document, 'querySelector').mockReturnValue(el)
}

describe('panNodeIntoSafeArea 的第二拍', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('document 已不可用时不抛，也不再调 setViewport', async () => {
    expect(window.innerWidth).toBe(1024) // 钉住断言依赖的视口宽度
    vi.useFakeTimers()
    if (!globalThis.CSS?.escape) {
      vi.stubGlobal('CSS', { escape: (value: string) => value })
    }
    stubOversizedNode()

    const setViewport = vi.fn()
    panNodeIntoSafeArea('node-1', () => ({ x: 0, y: 0, zoom: 1 }), setViewport)

    // 第一拍：requestAnimationFrame 在 jsdom 里存在，但假定时器下同样受控。
    await vi.advanceTimersByTimeAsync(20)
    expect(setViewport).toHaveBeenCalledTimes(1)
    const afterFirstBeat = setViewport.mock.calls.length

    // 环境拆除：第二拍（450ms）此时再跑，`document` 已经没了。
    vi.stubGlobal('document', undefined)

    // 不包 try：第二拍一抛，这里就带着 ReferenceError 红（这正是本用例要钉的东西）。
    await vi.advanceTimersByTimeAsync(500)
    expect(setViewport).toHaveBeenCalledTimes(afterFirstBeat)
  })

  it('连续定位只保留最后一次请求的第二拍', async () => {
    vi.useFakeTimers()
    if (!globalThis.CSS?.escape) {
      vi.stubGlobal('CSS', { escape: (value: string) => value })
    }
    stubOversizedNode()
    const setViewport = vi.fn()
    const getViewport = () => ({ x: 0, y: 0, zoom: 1 })

    panNodeIntoSafeArea('node-a', getViewport, setViewport)
    await vi.advanceTimersByTimeAsync(20)
    panNodeIntoSafeArea('node-b', getViewport, setViewport)
    await vi.advanceTimersByTimeAsync(20)
    expect(setViewport).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(500)
    expect(setViewport).toHaveBeenCalledTimes(3)
  })
})
