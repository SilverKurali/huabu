import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  buildDropInit,
  injectFiles,
  installExportCapture,
  installPhotoBridge,
  isPhotoAppReady,
  PHOTO_CANVAS_ID,
  PHOTO_CHANNEL,
  PHOTO_PROTOCOL_VERSION,
} from '@/studios/photocraft/photoBridge'

/**
 * jsdom 没有 DataTransfer / DragEvent，也没有 createObjectURL。
 * 这里补最小可用实现，让「合成 drop 注入」「导出捕获」两条链路能被真实断言
 * —— 这是本集成的关键回归点，不能只测 mock。
 */
class FakeItemList {
  list: File[] = []
  add(file: File) {
    this.list.push(file)
  }
  get length() {
    return this.list.length
  }
}

class FakeDataTransfer {
  items = new FakeItemList()
  get files(): File[] {
    return this.items.list
  }
}

class FakeDragEvent extends Event {
  dataTransfer?: FakeDataTransfer
  clientX: number
  clientY: number
  constructor(type: string, init: Record<string, unknown> = {}) {
    super(type, { bubbles: Boolean(init.bubbles), cancelable: Boolean(init.cancelable) })
    this.dataTransfer = init.dataTransfer as FakeDataTransfer | undefined
    this.clientX = Number(init.clientX ?? 0)
    this.clientY = Number(init.clientY ?? 0)
  }
}

type WireMessage = {
  ch?: string
  kind?: string
  id?: string
  name?: string
  payload?: { file?: { name?: string; blob?: Blob } }
  result?: unknown
  ok?: boolean
  error?: { code?: string; message?: string }
}

let canvas: HTMLCanvasElement
const originalCreate = (blob: Blob) => `blob:original-${(blob as Blob & { __id?: string }).__id ?? 'x'}`

beforeEach(() => {
  ;(window as unknown as { DataTransfer: unknown }).DataTransfer = FakeDataTransfer
  ;(window as unknown as { DragEvent: unknown }).DragEvent = FakeDragEvent
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: originalCreate,
  })
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: () => {},
  })
  canvas = document.createElement('canvas')
  canvas.id = PHOTO_CANVAS_ID
  document.body.appendChild(canvas)
})

afterEach(() => {
  document.body.innerHTML = ''
})

function captureEvents() {
  const events: FakeDragEvent[] = []
  for (const type of ['dragenter', 'dragover', 'drop']) {
    canvas.addEventListener(type, (event) => events.push(event as FakeDragEvent))
  }
  return events
}

function makeBridge(options: { importReadyTimeoutMs?: number } = {}) {
  const messages: WireMessage[] = []
  const handle = installPhotoBridge({
    win: window as Window & typeof globalThis,
    doc: document,
    target: window,
    post: (message) => messages.push(message as WireMessage),
    importReadyTimeoutMs: options.importReadyTimeoutMs,
  })
  return { handle, messages }
}

function request(method: string, params?: unknown) {
  window.dispatchEvent(
    new MessageEvent('message', {
      data: { ch: PHOTO_CHANNEL, v: PHOTO_PROTOCOL_VERSION, kind: 'request', id: 'r-1', method, params },
      origin: window.location.origin,
      source: window as unknown as MessageEventSource,
    }),
  )
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 5))
}

describe('合成 drop 注入（PhotoCraft 没有控制 API，这是唯一可编程入口）', () => {
  it('按 dragenter → dragover → drop 顺序投递，坐标落在画布中心', () => {
    const events = captureEvents()
    const file = new File([new Blob(['x'])], 'a.png', { type: 'image/png' })
    const result = injectFiles(document, [file], window as Window & typeof globalThis)

    expect(events.map((event) => event.type)).toEqual(['dragenter', 'dragover', 'drop'])
    expect(result).toMatchObject({ accepted: 1, method: 'synthetic-drop', warnings: [] })
    // setup.ts 把 getBoundingClientRect 固定成 1200x800
    expect(events[2]!.clientX).toBe(600)
    expect(events[2]!.clientY).toBe(400)
    expect(events[2]!.dataTransfer?.files[0]?.name).toBe('a.png')
    expect(events[0]!.dataTransfer?.files.length).toBe(1)
  })

  it('画布不存在时明确报错（应用没起来），不伪造成功', () => {
    canvas.remove()
    expect(() =>
      injectFiles(document, [new File(['x'], 'a.png', { type: 'image/png' })], window as Window & typeof globalThis),
    ).toThrow(/找不到 PhotoCraft 画布/)
  })

  it('buildDropInit 在没有 rect 时退化为 0,0 且带文件数', () => {
    expect(buildDropInit([1, 2], null)).toMatchObject({ clientX: 0, clientY: 0, fileCount: 2 })
  })
})

describe('页内桥接：协议与能力', () => {
  it('hello 只声明真实能力：素材注入 + 导出捕获，不含不存在的命令 API', async () => {
    const { handle, messages } = makeBridge()
    request('hello')
    await flush()
    const response = messages.find((message) => message.kind === 'response')
    expect(response?.ok).toBe(true)
    const result = response?.result as { capabilities: string[]; methods: string[]; studio: string }
    expect(result.studio).toBe('photo')
    expect(result.capabilities).toEqual(['import.files', 'export.capture'])
    expect(result.methods).toEqual(['hello', 'import', 'language.get', 'language.set'])
    handle.dispose()
  })

  it('import 请求会把 File 投到画布并回 ok', async () => {
    const events = captureEvents()
    const { handle, messages } = makeBridge()
    const blob = new Blob(['pixels'], { type: 'image/png' })
    request('import', { files: [{ blob, name: '../素材.png', type: 'image/png' }] })
    await flush()
    const response = messages.find((message) => message.kind === 'response')
    expect(response?.ok).toBe(true)
    expect(response?.result).toMatchObject({ accepted: 1, method: 'synthetic-drop' })
    expect(events.filter((event) => event.type === 'drop')).toHaveLength(1)
    expect(events[2]!.dataTransfer?.files[0]?.name).toBe('../素材.png')
    handle.dispose()
  })

  it('未知方法返回结构化错误，而不是静默成功', async () => {
    const { handle, messages } = makeBridge()
    request('export')
    await flush()
    const response = messages.find((message) => message.kind === 'response')
    expect(response?.ok).toBe(false)
    expect(response?.error?.message).toContain('不支持的桥接方法')
    handle.dispose()
  })

  it('来源不是宿主窗口的请求被丢弃', async () => {
    const { handle, messages } = makeBridge()
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { ch: PHOTO_CHANNEL, v: PHOTO_PROTOCOL_VERSION, kind: 'request', id: 'evil', method: 'import', params: { files: [] } },
        origin: 'http://evil.example',
        source: {} as MessageEventSource,
      }),
    )
    await flush()
    expect(messages).toHaveLength(0)
    handle.dispose()
  })

  it('别的频道名/版本的消息被丢弃', async () => {
    const { handle, messages } = makeBridge()
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { ch: 'huabu-studio', v: 99, kind: 'request', id: 'x', method: 'hello' },
        origin: window.location.origin,
        source: window as unknown as MessageEventSource,
      }),
    )
    await flush()
    expect(messages).toHaveLength(0)
    handle.dispose()
  })
})

describe('导出捕获（createObjectURL + <a download>）', () => {
  it('捕获导出的 Blob 与文件名，并只回传一次', async () => {
    const { handle, messages } = makeBridge()
    const blob = new Blob(['png-bytes'], { type: 'image/png' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.setAttribute('download', '编辑结果.png')
    anchor.setAttribute('href', url)
    document.body.appendChild(anchor)

    anchor.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flush()
    const captured = messages.filter((message) => message.name === 'export-captured')
    expect(captured).toHaveLength(1)
    expect(captured[0]!.payload?.file?.name).toBe('编辑结果.png')
    expect(captured[0]!.payload?.file?.blob?.size).toBe(9)

    // 同一个 href 再点一次不重复回传
    anchor.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flush()
    expect(messages.filter((message) => message.name === 'export-captured')).toHaveLength(1)
    handle.dispose()
  })

  it('没有登记过的 blob URL 不会被当成导出', async () => {
    const { handle, messages } = makeBridge()
    const anchor = document.createElement('a')
    anchor.setAttribute('download', 'x.png')
    anchor.setAttribute('href', 'blob:unknown-url')
    document.body.appendChild(anchor)
    anchor.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flush()
    expect(messages.filter((message) => message.name === 'export-captured')).toHaveLength(0)
    handle.dispose()
  })

  it('dispose 后还原 createObjectURL 并停止捕获', async () => {
    const { handle, messages } = makeBridge()
    const patched = URL.createObjectURL
    expect(patched).not.toBe(originalCreate)
    handle.dispose()
    expect(URL.createObjectURL).toBe(originalCreate)

    const blob = new Blob(['x'], { type: 'image/png' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.setAttribute('download', 'late.png')
    anchor.setAttribute('href', url)
    document.body.appendChild(anchor)
    anchor.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flush()
    expect(messages.filter((message) => message.name === 'export-captured')).toHaveLength(0)
  })

  it('浏览器没有 createObjectURL 时明确返回 unsupported，不假装能捕获', () => {
    delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL
    const notices: string[] = []
    const capture = installExportCapture({
      win: window as Window & typeof globalThis,
      doc: document,
      emit: () => {},
      onNotice: (message) => notices.push(message),
    })
    expect(capture.supported).toBe(false)
    expect(notices[0]).toContain('createObjectURL')
    capture.dispose()
  })
})

describe('启动就绪判定（上游移除 loading 才算真启动）', () => {
  function addLoading() {
    const loading = document.createElement('div')
    loading.id = 'photocraft_loading'
    document.body.appendChild(loading)
    return loading
  }

  it('只有 canvas、loading 还在 → 未就绪', () => {
    addLoading()
    expect(isPhotoAppReady(document)).toBe(false)
  })

  it('loading 被上游移除后 → 就绪', () => {
    const loading = addLoading()
    expect(isPhotoAppReady(document)).toBe(false)
    loading.remove()
    expect(isPhotoAppReady(document)).toBe(true)
  })

  it('未就绪时 import 明确报错，且一个 drop 都不投（不假报 accepted）', async () => {
    addLoading()
    const events = captureEvents()
    const { handle, messages } = makeBridge({ importReadyTimeoutMs: 200 })
    request('import', { files: [{ blob: new Blob(['p']), name: 'a.png', type: 'image/png' }] })
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const response = messages.find((m) => m.kind === 'response')
      if (response) break
      await new Promise((r) => setTimeout(r, 20))
    }
    const response = messages.find((m) => m.kind === 'response')
    expect(response?.ok).toBe(false)
    expect(response?.error?.message).toContain('还在启动')
    expect(events).toHaveLength(0)
    handle.dispose()
  }, 10000)

  it('hello 里带上 appReady 状态', async () => {
    addLoading()
    const { handle, messages } = makeBridge()
    request('hello')
    await flush()
    const response = messages.find((m) => m.kind === 'response')
    expect((response?.result as { appReady?: boolean }).appReady).toBe(false)
    handle.dispose()
  })
})

describe('导出捕获的时序（上游点完立刻 revoke + 移除 anchor）', () => {
  it('同步捕获：click 后立刻 revokeObjectURL 并移除 anchor，仍然只回传一次', async () => {
    const { handle, messages } = makeBridge()
    const blob = new Blob(['png-bytes'], { type: 'image/png' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.setAttribute('download', '成品.png')
    anchor.setAttribute('href', url)
    document.body.appendChild(anchor)
    // 模拟上游：点击后立刻撤销 blob URL 并移除锚点
    anchor.addEventListener('click', () => {
      URL.revokeObjectURL(url)
      anchor.remove()
    })

    anchor.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flush()
    const captured = messages.filter((m) => m.name === 'export-captured')
    expect(captured).toHaveLength(1)
    expect(captured[0]!.payload?.file?.name).toBe('成品.png')
    expect(captured[0]!.payload?.file?.blob?.size).toBe(9)
    handle.dispose()
  })
})

describe('来源校验：origin 必须匹配', () => {
  it('source 对但 origin 不对的请求被丢弃', async () => {
    const { handle, messages } = makeBridge()
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { ch: PHOTO_CHANNEL, v: PHOTO_PROTOCOL_VERSION, kind: 'request', id: 'evil-origin', method: 'hello' },
        origin: 'http://evil.example',
        source: window as unknown as MessageEventSource,
      }),
    )
    await flush()
    expect(messages).toHaveLength(0)
    handle.dispose()
  })

  it('同源环境下 postMessage 点名 origin，不使用通配符', () => {
    const spy = vi.spyOn(window, 'postMessage')
    const handle = installPhotoBridge({
      win: window as Window & typeof globalThis,
      doc: document,
      target: window,
    })
    handle.announceReady()
    expect(spy).toHaveBeenCalled()
    const [, targetOrigin] = spy.mock.calls[0]!
    expect(targetOrigin).toBe(window.location.origin)
    expect(targetOrigin).not.toBe('*')
    handle.dispose()
    spy.mockRestore()
  })
})

/**
 * 语言：桥接是宿主控制内核语言的唯一通道。
 * PhotoCraft 的 Web 版没有命令/控制 API，语言只能走它自己的偏好文档
 * （`photocraft.preferences`）+ 本派生构建新增的请求键 `photocraft.language.request`。
 */
describe('界面语言（真实内核偏好，不碰 DOM / canvas）', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('language.set 写请求键并把语言合并进内核偏好，其它设置保留', async () => {
    localStorage.setItem(
      'photocraft.preferences',
      JSON.stringify({ interface: { language: 'en', theme: 'solarizedDark' }, tools: { a: true } }),
    )
    const { handle, messages } = makeBridge()
    request('language.set', { language: 'zh-CN' })
    await flush()
    const response = messages.find((message) => message.kind === 'response')
    expect(response?.ok).toBe(true)
    expect(response?.result).toMatchObject({ language: 'zh-CN', kernel: 'zh-hans' })
    expect(localStorage.getItem('photocraft.language.request')).toBe('zh-hans')
    const prefs = JSON.parse(localStorage.getItem('photocraft.preferences') ?? '{}') as {
      interface: Record<string, unknown>
      tools: Record<string, unknown>
    }
    expect(prefs.interface.language).toBe('zh-hans')
    expect(prefs.interface.theme).toBe('solarizedDark')
    expect(prefs.tools.a).toBe(true)
    handle.dispose()
  })

  it('language.get 读内核当前语言；auto 视为未定（由宿主决定）', async () => {
    const { handle, messages } = makeBridge()
    localStorage.setItem('photocraft.preferences', JSON.stringify({ interface: { language: 'auto' } }))
    request('language.get')
    await flush()
    const response = messages.find((message) => message.kind === 'response')
    expect(response?.ok).toBe(true)
    expect(response?.result).toMatchObject({ language: null, kernel: 'auto' })
    handle.dispose()
  })

  it('language.set 走页内唤醒钩子：不需要点画布就请求一帧', async () => {
    const events = captureEvents()
    const seen: string[] = []
    ;(window as unknown as { photocraftLanguage?: { set: (code: string) => void } }).photocraftLanguage = {
      set: (code) => {
        seen.push(code)
      },
    }
    const { handle, messages } = makeBridge()
    request('language.set', { language: 'en' })
    await flush()
    // 唤醒钩子在请求处理时同步调用（内核据此 request_repaint），与 canvas 输入完全无关
    expect(seen).toEqual(['en'])
    expect(events).toHaveLength(0)
    const response = messages.find((message) => message.kind === 'response')
    expect(response?.ok).toBe(true)
    expect(response?.result).toMatchObject({ language: 'en', kernel: 'en', woken: true })
    delete (window as unknown as { photocraftLanguage?: unknown }).photocraftLanguage
    handle.dispose()
  })

  it('存储不可用时仍然能切换（只靠唤醒钩子，本次会话生效）', async () => {
    const seen: string[] = []
    ;(window as unknown as { photocraftLanguage?: { set: (code: string) => void } }).photocraftLanguage = {
      set: (code) => {
        seen.push(code)
      },
    }
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled')
    })
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage disabled')
    })
    try {
      const { handle, messages } = makeBridge()
      request('language.set', { language: 'en' })
      await flush()
      expect(seen).toEqual(['en'])
      const response = messages.find((message) => message.kind === 'response')
      expect(response?.ok).toBe(true)
      expect(response?.result).toMatchObject({ language: 'en', persisted: false, woken: true })
      handle.dispose()
    } finally {
      getItem.mockRestore()
      setItem.mockRestore()
      delete (window as unknown as { photocraftLanguage?: unknown }).photocraftLanguage
    }
  })

  it('既没有唤醒钩子也没有存储时明确报错，而不是假装切换', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled')
    })
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage disabled')
    })
    try {
      const { handle, messages } = makeBridge()
      request('language.set', { language: 'en' })
      await flush()
      const response = messages.find((message) => message.kind === 'response')
      expect(response?.ok).toBe(false)
      expect(response?.error?.message).toContain('语言')
      handle.dispose()
    } finally {
      getItem.mockRestore()
      setItem.mockRestore()
    }
  })

  it('非法语言值返回结构化错误，不假装成功', async () => {
    const { handle, messages } = makeBridge()
    request('language.set', { language: 'ja' })
    await flush()
    const response = messages.find((message) => message.kind === 'response')
    expect(response?.ok).toBe(false)
    expect(response?.error?.message).toContain('语言')
    handle.dispose()
  })
})
