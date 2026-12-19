import '@testing-library/jest-dom/vitest'
import { act, cleanup } from '@testing-library/react'
import { message } from 'antd'
import { afterEach } from 'vitest'

/**
 * antd 静态 message 的用量标记。
 *
 * `message.destroy()` 在**从来没有显示过 message** 的测试文件里会走
 * `flushMessageQueue()` 的惰性分支：`document.createDocumentFragment()` +
 * `createRoot().render()`。这个首帧是并发调度（antd 源码注释也写了
 * "Delay render to avoid sync issue"），而 `destroy` 本身还会再调一次
 * `setConfigList([])`。
 *
 * 如果这段渲染/更新落在 jsdom 环境销毁之后，React 仍会提交一次，
 * `getActiveElementDeep` 里读 `window.getSelection` 就抛
 * `ReferenceError: window is not defined`（栈：commitRootImpl → prepareForCommit）。
 * 失败常被归到当时正在收尾的另一个文件（如纯函数的 format/billing），因为它并不是
 * 在那个文件里渲染的，而是上一个环境迟到的提交。
 *
 * 因此这里只在“本文件确实显示过 message”时才 destroy：既保留原有的跨用例清理，
 * 又不会在 teardown 时凭空新建一个 React root。
 */
let messageTouched = false

for (const name of ['open', 'success', 'info', 'warning', 'error', 'loading'] as const) {
  const target = message as unknown as Record<string, (...args: unknown[]) => unknown>
  const original = target[name]
  target[name] = (...args: unknown[]) => {
    messageTouched = true
    return original.apply(message, args)
  }
}

// 没开 globals，RTL 不会自动注册清理；不手动 cleanup 的话
// 上一个用例的 DOM 会留在 document 里，下一页断言就"找到多个元素"。
afterEach(async () => {
  cleanup()
  // 没用过 message 的文件：什么都不做，避免 teardown 期间惰性建根
  if (!messageTouched) return
  messageTouched = false
  /*
   * antd 的 message 挂在一个长期存在的容器里，不销毁会跨用例串味。
   *
   * destroy 会无条件 `setConfigList([])`，是一次并发渲染更新。这里必须用 act 收敛：
   * 实测同一套 react-dom 18 + jsdom 下，`setTimeout(0)` 一个 tick 后提交数是 0，
   * 三个 tick 才落 2 次提交 —— 固定 tick 不能保证 flush 完，用 act 才能在
   * afterEach 内把这次更新（含级联的那一趟）走完，jsdom 销毁后就不会再有迟到提交。
   */
  await act(async () => {
    message.destroy()
  })
})

// jsdom 没有 matchMedia，antd 的响应式栅格/表格会在渲染时直接抛错。
Object.defineProperty(window, 'matchMedia', {
  configurable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  }),
})

// antd Table 用 ResizeObserver 做列宽观测，jsdom 里没有。
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub

// 「一键复制失败原因」依赖 Clipboard API；jsdom 不实现，这里给个可被 spy 的壳。
if (!navigator.clipboard) {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async () => {} },
  })
}
