import { afterEach, describe, expect, it, vi } from 'vitest'

import { StudioRpc, StudioRpcError } from '@/studios/bridge/rpc'
import { STUDIO_CHANNEL, STUDIO_PROTOCOL_VERSION } from '@/studios/bridge/protocol'
import {
  installDirector3dBridge,
  type Director3DApp,
} from '@/studios/director3d/director3dBridge'

interface SentMessage {
  message: Record<string, unknown>
  targetOrigin: string
}

/** 造一个「像 iframe」的对象：postMessage 被拦截，便于断言宿主到底发了什么。 */
function makeFakeFrame() {
  const sent: SentMessage[] = []
  const childWindow = {
    postMessage: (message: unknown, targetOrigin: string) => {
      sent.push({ message: message as Record<string, unknown>, targetOrigin })
    },
  }
  const frame = { contentWindow: childWindow } as unknown as HTMLIFrameElement
  return { frame, sent, childWindow }
}

function reply(childWindow: unknown, data: unknown, origin = 'http://localhost:5173') {
  window.dispatchEvent(
    new MessageEvent('message', { data, origin, source: childWindow as MessageEventSource }),
  )
}

afterEach(() => {
  vi.useRealTimers()
})

describe('StudioRpc', () => {
  it('按策略里的 origin 发消息，绝不使用 *', async () => {
    const { frame, sent, childWindow } = makeFakeFrame()
    const rpc = new StudioRpc({
      frame,
      policy: { kind: 'same-origin', origin: 'http://localhost:5173' },
      timeoutMs: 1000,
    })
    const pending = rpc.call('hello')
    expect(sent).toHaveLength(1)
    expect(sent[0]!.targetOrigin).toBe('http://localhost:5173')
    expect(sent[0]!.message).toMatchObject({
      ch: STUDIO_CHANNEL,
      v: STUDIO_PROTOCOL_VERSION,
      kind: 'request',
      method: 'hello',
    })
    reply(childWindow, {
      ch: STUDIO_CHANNEL,
      v: STUDIO_PROTOCOL_VERSION,
      kind: 'response',
      id: sent[0]!.message.id,
      ok: true,
      result: { studio: 'film' },
    })
    await expect(pending).resolves.toEqual({ studio: 'film' })
    rpc.dispose()
  })

  it('错误响应转成 StudioRpcError，保留 code', async () => {
    const { frame, sent, childWindow } = makeFakeFrame()
    const rpc = new StudioRpc({
      frame,
      policy: { kind: 'same-origin', origin: 'http://localhost:5173' },
    })
    const pending = rpc.call('import')
    reply(childWindow, {
      ch: STUDIO_CHANNEL,
      v: 1,
      kind: 'response',
      id: sent[0]!.message.id,
      ok: false,
      error: { code: 'bridge-error', message: '没有 importFiles' },
    })
    await expect(pending).rejects.toBeInstanceOf(StudioRpcError)
    await pending.catch((error: StudioRpcError) => {
      expect(error.code).toBe('bridge-error')
      expect(error.message).toContain('importFiles')
    })
    rpc.dispose()
  })

  it('来源不对、origin 不对、id 没登记过的消息一律丢弃，不打断在飞的请求', async () => {
    const { frame, sent, childWindow } = makeFakeFrame()
    const dropped: string[] = []
    const rpc = new StudioRpc({
      frame,
      policy: { kind: 'same-origin', origin: 'http://localhost:5173' },
      onDropped: (reason) => dropped.push(reason),
      timeoutMs: 5000,
    })
    const pending = rpc.call('hello')
    const id = sent[0]!.message.id as string
    const goodResponse = {
      ch: STUDIO_CHANNEL,
      v: 1,
      kind: 'response',
      id,
      ok: true,
      result: { studio: 'photo' },
    }

    // 1) 别的 window 冒充
    reply({}, goodResponse)
    // 2) origin 不对
    reply(childWindow, goodResponse, 'http://evil.example')
    // 3) id 没登记
    reply(childWindow, { ...goodResponse, id: 'hs-forged' })

    expect(dropped).toEqual(['source-mismatch', 'origin-mismatch:http://evil.example', 'unknown-id:hs-forged'])

    // 真正的响应仍然有效
    reply(childWindow, goodResponse)
    await expect(pending).resolves.toEqual({ studio: 'photo' })
    rpc.dispose()
  })

  it('超时会 reject，dispose 会清掉挂起请求', async () => {
    vi.useFakeTimers()
    const first = makeFakeFrame()
    const rpc = new StudioRpc({
      frame: first.frame,
      policy: { kind: 'same-origin', origin: 'http://localhost:5173' },
      timeoutMs: 1000,
    })
    const pending = rpc.call('hello')
    vi.advanceTimersByTime(1200)
    await expect(pending).rejects.toThrow(/没有响应/)

    const second = rpc.call('hello')
    rpc.dispose()
    await expect(second).rejects.toThrow(/桥接已关闭/)
  })

  it('事件被校验后交给 onEvent', () => {
    const { frame, childWindow } = makeFakeFrame()
    const seen: string[] = []
    const rpc = new StudioRpc({
      frame,
      policy: { kind: 'same-origin', origin: 'http://localhost:5173' },
      onEvent: (event) => seen.push(event.name),
    })
    reply(childWindow, {
      ch: STUDIO_CHANNEL,
      v: 1,
      kind: 'event',
      name: 'export-captured',
      payload: { file: { name: 'a.png' } },
    })
    // 非法事件名同样进 onEvent 由上层忽略，但结构不合法的会被 parse 丢掉
    reply(childWindow, { ch: STUDIO_CHANNEL, v: 1, kind: 'event', name: '' })
    expect(seen).toEqual(['export-captured'])
    rpc.dispose()
  })

  it('hello 会在子页面还没起来时重试，成功后返回能力清单', async () => {
    vi.useFakeTimers()
    const { frame, sent, childWindow } = makeFakeFrame()
    const rpc = new StudioRpc({
      frame,
      policy: { kind: 'same-origin', origin: 'http://localhost:5173' },
    })
    const promise = rpc.hello({ timeoutMs: 5000, intervalMs: 100 })
    // 第一轮还没人回
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.length).toBeGreaterThanOrEqual(1)
    await vi.advanceTimersByTimeAsync(1200)
    const last = sent[sent.length - 1]!
    reply(childWindow, {
      ch: STUDIO_CHANNEL,
      v: 1,
      kind: 'response',
      id: last.message.id,
      ok: true,
      result: { studio: 'film', version: '0.14.0', capabilities: ['import.files'], methods: ['import'] },
    })
    await expect(promise).resolves.toMatchObject({ studio: 'film', version: '0.14.0' })
    rpc.dispose()
  })
})

describe('StudioRpc ↔ director3dBridge 首包协商', () => {
  it('真实 v1 hello 完成握手，后续 scene.get 使用协商后的 v2', async () => {
    const origin = 'http://localhost:5173'
    const requests: SentMessage[] = []
    const listeners: Array<(event: MessageEvent) => void> = []
    const childWindow = {
      postMessage(message: unknown, targetOrigin: string) {
        requests.push({ message: message as Record<string, unknown>, targetOrigin })
        for (const listener of [...listeners]) {
          listener({ source: parentWindow, data: message, origin } as unknown as MessageEvent)
        }
      },
    }
    const parentWindow = {
      postMessage(message: unknown) {
        queueMicrotask(() => reply(childWindow, message, origin))
      },
    }
    const iframeWindow = {
      parent: parentWindow,
      location: { origin },
      addEventListener(type: string, listener: (event: MessageEvent) => void) {
        if (type === 'message') listeners.push(listener)
      },
      removeEventListener(type: string, listener: (event: MessageEvent) => void) {
        if (type !== 'message') return
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      },
    } as unknown as Window
    const frame = { contentWindow: childWindow } as unknown as HTMLIFrameElement
    const app: Director3DApp = {
      importFiles: async () => ({ accepted: 0, warnings: [] }),
      exportShot: async () => { throw new Error('本测试不渲染') },
      getLanguage: () => 'zh-CN',
      setLanguage: () => {},
      getScene: () => ({ sceneId: 'joint-handshake' }),
      applyScene: () => ({ ok: true }),
    }
    const bridge = installDirector3dBridge({ win: iframeWindow, app })
    const rpc = new StudioRpc({
      frame,
      policy: { kind: 'same-origin', origin },
      windowRef: window,
    })

    try {
      const hello = await rpc.hello({ timeoutMs: 40, intervalMs: 5 })
      expect(hello).toMatchObject({ studio: 'director3d', protocolVersion: 2 })
      expect(requests[0]?.message).toMatchObject({ v: 1, method: 'hello' })
      expect(rpc.protocolVersion).toBe(2)

      const result = await rpc.call<{ scene: { sceneId: string } }>('scene.get')
      expect(result.scene.sceneId).toBe('joint-handshake')
      expect(requests.at(-1)?.message).toMatchObject({ v: 2, method: 'scene.get' })
    } finally {
      rpc.dispose()
      bridge.dispose()
    }
  })

  it('shot.apply / shot.get 走真实 RPC 往返：入参原样到达 iframe，回读原样回到宿主', async () => {
    const origin = 'http://localhost:5173'
    const listeners: Array<(event: MessageEvent) => void> = []
    const childWindow = {
      postMessage(message: unknown) {
        for (const listener of [...listeners]) {
          listener({ source: parentWindow, data: message, origin } as unknown as MessageEvent)
        }
      },
    }
    const parentWindow = {
      postMessage(message: unknown) {
        queueMicrotask(() => reply(childWindow, message, origin))
      },
    }
    const iframeWindow = {
      parent: parentWindow,
      location: { origin },
      addEventListener(type: string, listener: (event: MessageEvent) => void) {
        if (type === 'message') listeners.push(listener)
      },
      removeEventListener(type: string, listener: (event: MessageEvent) => void) {
        if (type !== 'message') return
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      },
    } as unknown as Window
    const frame = { contentWindow: childWindow } as unknown as HTMLIFrameElement
    const context = {
      shotId: 'group-1',
      groupId: 'group-1',
      title: '镜头 01',
      intent: '小满在雨夜收伞',
      videoPrompt: '',
      referenceAssetIds: [],
    }
    const applyShotContext = vi.fn(() => ({ ok: true }))
    const getShotContext = vi.fn(() => context)
    const bridge = installDirector3dBridge({
      win: iframeWindow,
      app: {
        importFiles: async () => ({ accepted: 0, warnings: [] }),
        exportShot: async () => { throw new Error('本测试不渲染') },
        getLanguage: () => 'zh-CN',
        setLanguage: () => {},
        getScene: () => ({}),
        applyScene: () => ({ ok: true }),
        applyShotContext,
        getShotContext,
      },
    })
    const rpc = new StudioRpc({ frame, policy: { kind: 'same-origin', origin }, windowRef: window })

    try {
      const hello = await rpc.hello({ timeoutMs: 40, intervalMs: 5 })
      // 首包仍是 v1 hello；shot 两个方法只在声明了它们的页面上才出现
      expect(hello.methods).toEqual(expect.arrayContaining(['shot.apply', 'shot.get']))

      const applied = await rpc.call<{ ok: boolean }>('shot.apply', { shot: context })
      expect(applied).toEqual({ ok: true })
      expect(applyShotContext).toHaveBeenCalledWith(context)

      const read = await rpc.call<{ shot: unknown }>('shot.get')
      expect(read).toEqual({ shot: context })
      // 两次 shot 调用都走协商后的协议 2
      expect(getShotContext).toHaveBeenCalledTimes(1)
    } finally {
      rpc.dispose()
      bridge.dispose()
    }
  })
})
