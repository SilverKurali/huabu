/**
 * 桥接往返：宿主发 request，iframe 回 response，导出走 export-captured 事件。
 * 这里用假 window 走真实 instal 流程（不 mock 被测函数本身）。
 */
import { describe, expect, it, vi } from 'vitest'

import {
  DIRECTOR3D_CHANNEL,
  DIRECTOR3D_LIMITATIONS,
  DIRECTOR3D_METHODS,
  DIRECTOR3D_PROTOCOL_VERSION,
  DIRECTOR3D_STUDIO,
  installDirector3dBridge,
  type Director3DApp,
} from '../director3dBridge'

interface Wire {
  ch: string
  v: number
  kind: 'request' | 'response' | 'event'
  id?: string
  method?: string
  params?: unknown
  ok?: boolean
  result?: Record<string, unknown>
  error?: { code: string; message: string }
  name?: string
  payload?: Record<string, unknown>
}

function harness(origin = 'http://localhost:5173'): {
  win: Window
  sent: Array<{ message: Wire; targetOrigin: string }>
  parent: { postMessage: (message: unknown, targetOrigin: string) => void }
  deliver: (data: unknown) => void
  deliverFromElsewhere: (data: unknown) => void
} {
  const sent: Array<{ message: Wire; targetOrigin: string }> = []
  const parent = {
    postMessage(message: unknown, targetOrigin: string) {
      sent.push({ message: message as Wire, targetOrigin })
    },
  }
  const listeners: Array<(event: MessageEvent) => void> = []
  const win = {
    parent,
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
  const deliver = (data: unknown): void => {
    for (const listener of listeners) listener({ source: parent, data } as unknown as MessageEvent)
  }
  const deliverFromElsewhere = (data: unknown): void => {
    for (const listener of listeners) listener({ source: {}, data } as unknown as MessageEvent)
  }
  return { win, sent, parent, deliver, deliverFromElsewhere }
}

function request(id: string, method: string, params?: unknown): Wire {
  return { ch: DIRECTOR3D_CHANNEL, v: DIRECTOR3D_PROTOCOL_VERSION, kind: 'request', id, method, params }
}

function fakeApp(overrides: Partial<Director3DApp> = {}) {
  const importFiles = vi.fn(async () => ({ accepted: 1, warnings: [] as string[] }))
  const setLanguage = vi.fn()
  const app: Director3DApp = {
    importFiles,
    setLanguage,
    getLanguage: () => 'zh-CN',
    getScene: () => ({ version: 2, probe: true }),
    applyScene: () => ({ ok: true }),
    exportShot: async () => new File([new Blob(['png'], { type: 'image/png' })], '机位-S01-01-16x9-960x540.png', { type: 'image/png' }),
    ...overrides,
  }
  return { app, importFiles, setLanguage }
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('hello：如实报告能力', () => {
  it('回 studio/version/methods/limitations，methods 只含已实现的方法', async () => {
    const { win, sent, deliver } = harness()
    const { app } = fakeApp()
    installDirector3dBridge({ win, app })
    deliver(request('r1', 'hello'))
    await flush()

    const reply = sent[0]!.message
    expect(reply.kind).toBe('response')
    expect(reply.id).toBe('r1')
    expect(reply.ok).toBe(true)
    expect(reply.result?.studio).toBe(DIRECTOR3D_STUDIO)
    expect(reply.result?.methods).toEqual([...DIRECTOR3D_METHODS])
    expect(reply.result?.limitations).toEqual([...DIRECTOR3D_LIMITATIONS])
  })

  it('目标 origin 用页面自身，不撒 *', async () => {
    const { win, sent, deliver } = harness('http://localhost:5173')
    installDirector3dBridge({ win, app: fakeApp().app })
    deliver(request('r1', 'hello'))
    await flush()
    expect(sent[0]!.targetOrigin).toBe('http://localhost:5173')
  })
})

describe('import：参考图入站', () => {
  it('收下 blob-like 的文件，把不可读项变成警告', async () => {
    const { win, sent, deliver } = harness()
    const { app, importFiles } = fakeApp()
    installDirector3dBridge({ win, app })
    const blob = new Blob(['ref'], { type: 'image/png' })
    deliver(request('r2', 'import', { files: [{ blob, name: 'ref.png', type: 'image/png' }, { name: 'no-blob.png' }] }))
    await flush()

    expect(importFiles).toHaveBeenCalledTimes(1)
    const reply = sent[0]!.message
    expect(reply.ok).toBe(true)
    expect(reply.result?.accepted).toBe(1)
    expect(reply.result?.method).toBe('reference')
    expect(reply.result?.warnings).toContain('有一份素材不是可读的文件对象，已跳过')
  })
})

describe('language.get / language.set', () => {
  it('读回来的就是 app 当前语言', async () => {
    const { win, sent, deliver } = harness()
    installDirector3dBridge({ win, app: fakeApp().app })
    deliver(request('r3', 'language.get'))
    await flush()
    expect(sent[0]!.message.result).toEqual({ language: 'zh-CN' })
  })

  it('写入后调到 app.setLanguage，并如实回 ok', async () => {
    const { win, sent, deliver } = harness()
    const { app, setLanguage } = fakeApp()
    installDirector3dBridge({ win, app })
    deliver(request('r4', 'language.set', { language: 'en-US' }))
    await flush()
    expect(setLanguage).toHaveBeenCalledWith('en-US')
    expect(sent[0]!.message.result).toEqual({ ok: true })
  })
})

describe('未知方法与陌生人来源', () => {
  it('未实现的方法回 method_not_allowed，不静默丢弃', async () => {
    const { win, sent, deliver } = harness()
    installDirector3dBridge({ win, app: fakeApp().app })
    deliver(request('r5', 'execute', {}))
    await flush()
    const reply = sent[0]!.message
    expect(reply.ok).toBe(false)
    expect(reply.error?.code).toBe('method_not_allowed')
    expect(reply.error?.message).toBe('不支持的桥接方法 execute')
  })

  it('来源不是 window.parent 的消息被丢掉（v1 / v2 hello 都不回）', async () => {
    const { win, sent, deliverFromElsewhere } = harness()
    installDirector3dBridge({ win, app: fakeApp().app })
    deliverFromElsewhere({ ch: DIRECTOR3D_CHANNEL, v: 1, kind: 'request', id: 'r6-v1', method: 'hello' })
    deliverFromElsewhere(request('r6-v2', 'hello'))
    await flush()
    expect(sent).toHaveLength(0)
  })
})

describe('事件：ready / export-captured / notice', () => {
  it('export-captured 的载荷形状是 {file:{blob,name,type}}（宿主 toArtifact 只认这个）', () => {
    const { win, sent } = harness()
    const bridge = installDirector3dBridge({ win, app: fakeApp().app })
    const file = new File([new Blob(['png'], { type: 'image/png' })], '机位-S01-01-16x9-960x540.png', { type: 'image/png' })
    bridge.sendExport(file)

    const event = sent[0]!.message
    expect(event.kind).toBe('event')
    expect(event.name).toBe('export-captured')
    const payload = event.payload as { file: { blob: Blob; name: string; type: string } }
    expect(payload.file.blob).toBe(file)
    expect(payload.file.name).toBe('机位-S01-01-16x9-960x540.png')
    expect(payload.file.type).toBe('image/png')
  })

  it('announceReady 发 ready，notify 发 notice 且带 level', () => {
    const { win, sent } = harness()
    const bridge = installDirector3dBridge({ win, app: fakeApp().app })
    bridge.announceReady()
    bridge.notify('导出失败：WebGL 不可用', 'error')
    expect(sent[0]!.message.name).toBe('ready')
    expect(sent[1]!.message.name).toBe('notice')
    expect(sent[1]!.message.payload).toEqual({ level: 'error', message: '导出失败：WebGL 不可用' })
  })

  it('dispose 之后不再响应宿主', async () => {
    const { win, sent, deliver } = harness()
    const bridge = installDirector3dBridge({ win, app: fakeApp().app })
    bridge.dispose()
    deliver(request('r7', 'hello'))
    await flush()
    expect(sent).toHaveLength(0)
  })
})

describe('shot context 与导出元数据', () => {
  const context = {
    shotId: 'S01-01',
    groupId: 'group-1',
    title: '镜头 01',
    intent: '小满在雨夜收伞',
    videoPrompt: '缓慢推进',
    imageAssetId: 'asset-image-1',
    referenceAssetIds: ['asset-character-1'],
  }

  it('shot.apply / shot.get 往返同一份可序列化上下文，并只给已实现的页面做广告', async () => {
    const { win, sent, deliver } = harness()
    const applyShotContext = vi.fn(() => ({ ok: true }))
    const getShotContext = vi.fn(() => context)
    installDirector3dBridge({ win, app: fakeApp({ applyShotContext, getShotContext }).app })

    deliver(request('shot-hello', 'hello'))
    await flush()
    expect(sent[0]!.message.result?.methods).toContain('shot.apply')
    expect(sent[0]!.message.result?.methods).toContain('shot.get')

    deliver(request('shot-apply', 'shot.apply', { shot: context }))
    await flush()
    expect(applyShotContext).toHaveBeenCalledWith(context)
    expect(sent[1]!.message).toMatchObject({ id: 'shot-apply', ok: true })

    deliver(request('shot-get', 'shot.get'))
    await flush()
    expect(sent[2]!.message.result).toEqual({ shot: context })
    expect(() => JSON.stringify(sent[2]!.message.result)).not.toThrow()
  })

  it('应用拒绝 shot context 时回明确错误，不假装已接收', async () => {
    const { win, sent, deliver } = harness()
    const applyShotContext = vi.fn(() => ({ ok: false, message: '分镜组已经失效' }))
    installDirector3dBridge({ win, app: fakeApp({ applyShotContext, getShotContext: () => context }).app })
    deliver(request('shot-rejected', 'shot.apply', { shot: context }))
    await flush()

    expect(sent[0]!.message.ok).toBe(false)
    expect(sent[0]!.message.error?.code).toBe('shot_context_rejected')
    expect(sent[0]!.message.error?.message).toContain('分镜组已经失效')
  })

  it('export-captured 保留 shotId/sourceGroupId/intent/motionPreset/timeSec 与参考身份', () => {
    const { win, sent } = harness()
    const bridge = installDirector3dBridge({ win, app: fakeApp().app })
    const file = new File([new Blob(['png'], { type: 'image/png' })], 'shot.png', { type: 'image/png' })
    const shot = {
      shotId: 'S01-01',
      sourceGroupId: 'group-1',
      intent: '小满在雨夜收伞',
      motionPreset: 'orbit',
      timeSec: 2.5,
      referenceAssetIds: ['asset-character-1'],
    }
    bridge.sendExport(file, shot)

    expect(sent[0]!.message.payload).toMatchObject({ shot })
  })
})

describe('scene 通道（协议 2）', () => {
  it('hello 报协议 2，且 methods 里带 scene.get / scene.apply', async () => {
    const { win, sent, deliver } = harness()
    installDirector3dBridge({ win, app: fakeApp().app })
    deliver(request('r1', 'hello'))
    await flush()

    const result = sent[0]!.message.result
    expect(result?.protocolVersion).toBe(2)
    // 应用版本仍是字符串，别把两个概念混成一个字段
    expect(result?.version).toBe('0.1.0')
    expect(result?.methods).toContain('scene.get')
    expect(result?.methods).toContain('scene.apply')
  })

  it('scene.get 交出应用侧的场景文档', async () => {
    const { win, sent, deliver } = harness()
    const { app } = fakeApp({ getScene: () => ({ version: 2, shots: [{ id: 'S01-01' }] }) })
    installDirector3dBridge({ win, app })
    deliver(request('r2', 'scene.get'))
    await flush()
    expect(sent[0]!.message.ok).toBe(true)
    expect(sent[0]!.message.result).toEqual({
      scene: { version: 2, shots: [{ id: 'S01-01' }] },
      version: 2,
    })
  })

  it('scene.apply 把宿主给的场景交给应用侧，失败时回 scene_rejected 而不是装作成功', async () => {
    const { win, sent, deliver } = harness()
    const applyScene = vi.fn((scene: unknown) =>
      (scene as { ok?: boolean }).ok === false
        ? { ok: false, message: '场景版本 9 不认识' }
        : { ok: true })
    installDirector3dBridge({ win, app: fakeApp({ applyScene }).app })

    deliver(request('r3', 'scene.apply', { scene: { ok: true } }))
    await flush()
    expect(applyScene).toHaveBeenCalledWith({ ok: true })
    expect(sent[0]!.message.ok).toBe(true)

    deliver(request('r4', 'scene.apply', { scene: { ok: false } }))
    await flush()
    expect(sent[1]!.message.ok).toBe(false)
    expect(sent[1]!.message.error?.code).toBe('scene_rejected')
    expect(sent[1]!.message.error?.message).toContain('场景版本 9')
  })

  it('首包协议 1 只放行 hello，其他 v1 方法仍不响应', async () => {
    const { win, sent, deliver } = harness()
    installDirector3dBridge({ win, app: fakeApp().app })
    deliver({ ch: DIRECTOR3D_CHANNEL, v: 1, kind: 'request', id: 'r5-hello', method: 'hello' })
    await flush()

    expect(sent).toHaveLength(1)
    expect(sent[0]!.message).toMatchObject({ id: 'r5-hello', v: 2, ok: true })

    deliver({ ch: DIRECTOR3D_CHANNEL, v: 1, kind: 'request', id: 'r5-import', method: 'import' })
    deliver({ ch: DIRECTOR3D_CHANNEL, v: 1, kind: 'request', id: 'r5-scene', method: 'scene.get' })
    await flush()
    expect(sent).toHaveLength(1)
  })
})

describe('场景变化通知（协议 2）', () => {
  it('sceneChanged 只发一条不带载荷的 scene.changed：场景本体由宿主用 scene.get 来取', () => {
    const { win, sent } = harness()
    const bridge = installDirector3dBridge({ win, app: fakeApp().app })

    bridge.sceneChanged()

    expect(sent).toHaveLength(1)
    expect(sent[0]!.message).toMatchObject({ v: DIRECTOR3D_PROTOCOL_VERSION, kind: 'event', name: 'scene.changed' })
    expect(sent[0]!.message.payload).toBeUndefined()
  })

  it('当前机位没有绑定分镜时 shot.get 回 shot: null，不伪造分组身份', async () => {
    const { win, sent, deliver } = harness()
    installDirector3dBridge({ win, app: fakeApp({ applyShotContext: () => ({ ok: true }), getShotContext: () => null }).app })

    deliver(request('shot-unbound', 'shot.get'))
    await flush()

    expect(sent[0]!.message).toMatchObject({ id: 'shot-unbound', ok: true, result: { shot: null } })
  })
})
