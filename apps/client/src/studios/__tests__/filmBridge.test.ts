import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  FILM_CHANNEL,
  FILM_LIMITATIONS,
  FILM_PROTOCOL_VERSION,
  guessMime,
  installFilmBridge,
  pickNewest,
  planAudioPlacement,
  type FilmCraftApi,
} from '@/studios/filmcraft/filmBridge'

type WireMessage = {
  ch?: string
  kind?: string
  id?: string
  name?: string
  payload?: { capabilities?: string[]; level?: string; message?: string }
  result?: unknown
  ok?: boolean
  error?: { code?: string; message?: string }
}

interface Harness {
  messages: WireMessage[]
  apiCalls: string[]
  dispose: () => void
}

function makeHarness(
  api: FilmCraftApi,
  options: {
    readyPollMs?: number
    exportWatchMs?: number
    engineReadyTimeoutMs?: number
    engineReadyPollMs?: number
  } = {},
): Harness {
  const messages: WireMessage[] = []
  const apiCalls: string[] = []
  const handle = installFilmBridge({
    win: window as Window & typeof globalThis,
    target: window,
    post: (message) => messages.push(message as WireMessage),
    getApi: () => api,
    readyPollMs: options.readyPollMs ?? 10,
    exportWatchMs: options.exportWatchMs ?? 0,
    engineReadyTimeoutMs: options.engineReadyTimeoutMs,
    engineReadyPollMs: options.engineReadyPollMs,
  })
  return {
    messages,
    apiCalls,
    dispose: () => handle.dispose(),
  }
}

let seq = 0
function call(method: string, params?: unknown) {
  const id = `req-${++seq}`
  window.dispatchEvent(
    new MessageEvent('message', {
      data: { ch: FILM_CHANNEL, v: FILM_PROTOCOL_VERSION, kind: 'request', id, method, params },
      origin: window.location.origin,
      source: window as unknown as MessageEventSource,
    }),
  )
  return id
}

async function waitForResponse(messages: WireMessage[], id: string, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const found = messages.find(
      (message) => message.kind === 'response' && (message.id === id || (!message.id && message.ok !== undefined)),
    )
    if (found) return found
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`没有等到 ${id} 的响应：${JSON.stringify(messages)}`)
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('FilmCraft 桥接：能力探测', () => {
  it('只声明 window.filmcraft 上真实存在的方法与能力', async () => {
    const api: FilmCraftApi = {
      execute: async () => ({}),
      commands: async () => ['file.exportMedia', 'timeline.place'],
      files: async () => [],
      readFile: async () => new Uint8Array([1]),
      importFiles: async () => ({ items: [{}], errors: [] }),
      openProject: async () => ({}),
      inspect: async () => ({ title: 'demo' }),
    }
    const harness = makeHarness(api)
    const id = call('hello')
    const response = await waitForResponse(harness.messages, id)
    expect(response.ok).toBe(true)
    const result = response.result as { capabilities: string[]; methods: string[]; studio: string }
    expect(result.studio).toBe('film')
    expect(result.capabilities).toEqual(
      expect.arrayContaining(['import.files', 'export.render', 'export.capture', 'project.open', 'inspect']),
    )
    // 契约：暴露 RPC 名，不暴露上游 API 名
    expect(result.methods).toContain('import')
    expect(result.methods).toContain('export')
    expect(result.methods).not.toContain('importFiles')
    expect(result.methods).not.toContain('screenshot')
    harness.dispose()
  })

  it('上游只暴露部分 API 时不虚报能力', async () => {
    const harness = makeHarness({ importFiles: async () => ({ items: [] }) })
    const id = call('hello')
    const response = await waitForResponse(harness.messages, id)
    const result = response.result as { capabilities: string[]; methods: string[] }
    expect(result.capabilities).toEqual(['import.files'])
    // 只有 importFiles 时，仍然只暴露 RPC 名 import（+ hello）
    expect(result.methods).toEqual(['hello', 'import'])
    harness.dispose()
  })

  it('window.filmcraft 出现后主动推 ready 事件', async () => {
    const harness = makeHarness({ importFiles: async () => ({ items: [] }) }, { readyPollMs: 5 })
    await new Promise((resolve) => setTimeout(resolve, 40))
    const ready = harness.messages.find((message) => message.name === 'ready')
    expect(ready?.payload?.capabilities).toContain('import.files')
    harness.dispose()
  })
})

describe('FilmCraft 桥接：素材注入与导出', () => {
  it('import 把页面内 Blob 变成 File 数组交给 importFiles', async () => {
    let received: File[] = []
    const api: FilmCraftApi = {
      importFiles: async (files) => {
        received = files
        return { items: files.map((f) => ({ path: `/media/${f.name}` })), errors: [] }
      },
    }
    const harness = makeHarness(api)
    const blob = new Blob(['video-bytes'], { type: 'video/mp4' })
    const id = call('import', { files: [{ blob, name: '拍摄素材.mp4', type: 'video/mp4' }] })
    const response = await waitForResponse(harness.messages, id)
    expect(response.ok).toBe(true)
    expect(response.result).toMatchObject({ accepted: 1, method: 'importFiles' })
    expect(received).toHaveLength(1)
    expect(received[0]!.name).toBe('拍摄素材.mp4')
    expect(received[0]!.type).toBe('video/mp4')
    harness.dispose()
  })

  it('export 走后门：execute(file.exportMedia) → readFile 取字节 → 回传 mp4 Blob', async () => {
    const readPaths: string[] = []
    const api: FilmCraftApi = {
      commands: async () => [{ id: 'file.exportMedia' }],
      execute: async (command) => {
        expect(command).toBe('file.exportMedia')
        return { job: 1 }
      },
      readFile: async (path) => {
        readPaths.push(path)
        return new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112])
      },
    }
    const harness = makeHarness(api)
    const id = call('export', { format: 'h264' })
    const response = await waitForResponse(harness.messages, id)
    expect(response.ok).toBe(true)
    const file = (response.result as { file: { name: string; type: string; blob: Blob } }).file
    expect(file.type).toBe('video/mp4')
    expect(file.name.endsWith('.mp4')).toBe(true)
    expect(file.blob.size).toBe(8)
    expect(readPaths[0]).toMatch(/^\/exports\/huabu-.*\.mp4$/)
    harness.dispose()
  })

  it('watcher 与显式导出竞争时同一文件只交付一次', async () => {
    let exportedPath = ''
    let watcherSawExport = false
    const pendingReads: Array<() => void> = []
    const api: FilmCraftApi = {
      commands: async () => ['file.exportMedia'],
      execute: async (command, params) => {
        expect(command).toBe('file.exportMedia')
        exportedPath = (params as { path: string }).path
        return { job: 1 }
      },
      files: async () => {
        if (!exportedPath) return []
        watcherSawExport = true
        return [{ path: exportedPath, mtime: 1 }]
      },
      readFile: () =>
        new Promise<Uint8Array>((resolve) => {
          pendingReads.push(() => resolve(new Uint8Array([1, 2, 3])))
        }),
    }
    const harness = makeHarness(api, { readyPollMs: 0, exportWatchMs: 10 })
    const id = call('export', { format: 'h264' })
    const deadline = Date.now() + 1000
    while ((!watcherSawExport || pendingReads.length === 0) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(watcherSawExport).toBe(true)
    expect(pendingReads.length).toBeGreaterThan(0)

    await new Promise((resolve) => setTimeout(resolve, 0))
    for (const release of pendingReads.reverse()) release()
    const response = await waitForResponse(harness.messages, id)
    expect(response.ok).toBe(true)
    const fileName = (response.result as { file: { name: string } }).file.name

    await new Promise((resolve) => setTimeout(resolve, 40))
    const captured = harness.messages.filter(
      (message) =>
        message.name === 'export-captured' &&
        (message.payload as { file?: { name?: string } }).file?.name === fileName,
    )
    expect(captured).toHaveLength(0)
    harness.dispose()
  })

  it('上游没有 file.exportMedia 时明确失败，不假装导出成功', async () => {
    const api: FilmCraftApi = {
      commands: async () => ['file.open'],
      execute: async () => ({}),
      readFile: async () => new Uint8Array([1]),
    }
    const harness = makeHarness(api)
    const id = call('export', { format: 'h264' })
    const response = await waitForResponse(harness.messages, id)
    expect(response.ok).toBe(false)
    expect(response.error?.message).toContain('file.exportMedia')
    harness.dispose()
  })

  it('mode=latest 从虚拟文件表挑最新文件回存', async () => {
    const api: FilmCraftApi = {
      files: async () => [
        { path: '/exports/old.mp4', mtime: 1 },
        { path: '/exports/new.mp4', mtime: 9 },
      ],
      readFile: async () => new Uint8Array([1, 2, 3]),
    }
    const harness = makeHarness(api)
    const id = call('export', { mode: 'latest' })
    const response = await waitForResponse(harness.messages, id)
    expect(response.ok).toBe(true)
    const file = (response.result as { file: { name: string } }).file
    expect(file.name).toBe('new.mp4')
    harness.dispose()
  })

  it('readFile 只接受绝对虚拟路径', async () => {
    const harness = makeHarness({ readFile: async () => new Uint8Array([1]) })
    const id = call('readFile', { path: '../../etc/passwd' })
    const response = await waitForResponse(harness.messages, id)
    expect(response.ok).toBe(false)
    expect(response.error?.message).toContain('以 / 开头')
    harness.dispose()
  })

  it('execute 只允许白名单命名空间', async () => {
    const harness = makeHarness({ execute: async () => ({}) })
    const blocked = call('execute', { command: 'system.shell', params: {} })
    const blockedResponse = await waitForResponse(harness.messages, blocked)
    expect(blockedResponse.ok).toBe(false)
    expect(blockedResponse.error?.message).toContain('不在允许的命名空间内')

    const allowed = call('execute', { command: 'timeline.place', params: { track: 'V1' } })
    const allowedResponse = await waitForResponse(harness.messages, allowed)
    expect(allowedResponse.ok).toBe(true)
    harness.dispose()
  })

  it('来源不是宿主窗口的消息被丢弃', async () => {
    const harness = makeHarness({ importFiles: async () => ({ items: [] }) })
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { ch: FILM_CHANNEL, v: FILM_PROTOCOL_VERSION, kind: 'request', id: 'evil', method: 'hello' },
        source: {} as MessageEventSource,
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(harness.messages.filter((message) => message.kind === 'response')).toHaveLength(0)
    harness.dispose()
  })
})

describe('FilmCraft 桥接：纯函数', () => {
  it('pickNewest 取 mtime 最大，缺失时退到列表尾部', () => {
    expect(pickNewest([{ path: '/a', mtime: 1 }, { path: '/b', mtime: 5 }])?.path).toBe('/b')
    expect(pickNewest([{ path: '/a' }, { path: '/b' }])?.path).toBe('/b')
    expect(pickNewest([])).toBeNull()
  })

  it('guessMime 覆盖导出常见容器', () => {
    expect(guessMime('/exports/a.mp4')).toBe('video/mp4')
    expect(guessMime('/exports/a.MOV')).toBe('video/quicktime')
    expect(guessMime('/exports/a.png')).toBe('image/png')
    expect(guessMime('/exports/a.unknown')).toBe('application/octet-stream')
  })

  it('限制文案包含上游 Web 版的真实约束', () => {
    expect(FILM_LIMITATIONS.join('\n')).toContain('单线程')
    expect(FILM_LIMITATIONS.join('\n')).toContain('虚拟文件表')
  })
})

describe('FilmCraft 桥接：origin 严格校验', () => {
  it('source 对但 origin 不对的请求被丢弃', async () => {
    const harness = makeHarness({ importFiles: async () => ({ items: [] }) })
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { ch: FILM_CHANNEL, v: FILM_PROTOCOL_VERSION, kind: 'request', id: 'evil-origin', method: 'hello' },
        origin: 'http://evil.example',
        source: window as unknown as MessageEventSource,
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(harness.messages.filter((m) => m.kind === 'response')).toHaveLength(0)
    harness.dispose()
  })

  it('同源环境下 postMessage 点名 origin，不使用通配符', () => {
    const spy = vi.spyOn(window, 'postMessage')
    const handle = installFilmBridge({
      win: window as Window & typeof globalThis,
      target: window,
      getApi: () => ({ importFiles: async () => ({ items: [] }) }),
    })
    handle.announceReady()
    const call = spy.mock.calls.find((c) => (c[0] as { ch?: string }).ch === FILM_CHANNEL)
    expect(call).toBeTruthy()
    expect(call![1]).toBe(window.location.origin)
    handle.dispose()
    spy.mockRestore()
  })
})

describe('FilmCraft 桥接：RPC 方法名与导出目录筛选', () => {
  it('hello.methods 返回 RPC 方法名（import，而不是上游 importFiles），与能力一致', async () => {
    const api: FilmCraftApi = {
      importFiles: async () => ({ items: [{}] }),
      execute: async () => ({}),
      readFile: async () => new Uint8Array([1]),
      files: async () => [],
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('hello'))
    const result = response.result as { methods: string[]; capabilities: string[] }
    expect(result.methods).toContain('import')
    expect(result.methods).not.toContain('importFiles')
    expect(result.methods).toContain('export')
    expect(result.capabilities).toEqual(
      expect.arrayContaining(['import.files', 'export.render', 'export.capture']),
    )
    harness.dispose()
  })

  it('latest 只按 /exports/ 目录 + 导出格式挑，绝不把导入的原片当导出', async () => {
    const api: FilmCraftApi = {
      files: async () => [
        { path: '/media/testsrc-1s.mp4', mtime: 99 },   // 用户导入的原片，更新
        { path: '/exports/old.mp4', mtime: 50 },
        { path: '/exports/new.mov', mtime: 60 },
        { path: '/exports/notes.txt', mtime: 100 },     // 非导出格式
      ],
      readFile: async () => new Uint8Array([1, 2, 3]),
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('export', { mode: 'latest' }))
    expect(response.ok).toBe(true)
    const file = (response.result as { file: { name: string } }).file
    expect(file.name).toBe('new.mov')
    harness.dispose()
  })

  it('latest 在没有导出文件时明确报错，不拿原片顶上', async () => {
    const api: FilmCraftApi = {
      files: async () => [{ path: '/media/testsrc-1s.mp4', mtime: 10 }],
      readFile: async () => new Uint8Array([1]),
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('export', { mode: 'latest' }))
    expect(response.ok).toBe(false)
    expect(response.error?.message).toContain('还没有导出文件')
    harness.dispose()
  })

  it('应用内菜单导出后自动 emit export-captured；导入的原片不触发', async () => {
    let files: Array<{ path: string; mtime?: number }> = []
    const api: FilmCraftApi = {
      files: async () => files,
      readFile: async () => new Uint8Array([9, 9, 9, 9]),
    }
    const harness = makeHarness(api, { readyPollMs: 5, exportWatchMs: 10 })
    await new Promise((resolve) => setTimeout(resolve, 60))
    // 用户导入原片：出现在虚拟文件表，但不是导出
    files = [{ path: '/media/testsrc-1s.mp4', mtime: 1 }]
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(harness.messages.filter((m) => m.name === 'export-captured')).toHaveLength(0)
    // 用户在菜单里导出到 /exports/
    files = [
      { path: '/media/testsrc-1s.mp4', mtime: 1 },
      { path: '/exports/user-cut.mp4', mtime: 2 },
    ]
    await new Promise((resolve) => setTimeout(resolve, 80))
    const captured = harness.messages.filter((m) => m.name === 'export-captured')
    expect(captured).toHaveLength(1)
    expect((captured[0]!.payload as { file?: { name?: string } }).file?.name).toBe('user-cut.mp4')
    harness.dispose()
  })
})

describe('FilmCraft 桥接：用真实导入 item 建首条序列（不硬编码 48）', () => {
  it('import 成功后用 importFiles 返回的 item id 调 file.newSequence', async () => {
    const executed: Array<{ command: string; params: unknown }> = []
    const api: FilmCraftApi = {
      importFiles: async () => ({ items: [{ id: 4711, path: '/media/testsrc-1s.mp4' }], errors: [], paths: ['/media/testsrc-1s.mp4'] }),
      commands: async () => ['file.newSequence', 'file.exportMedia'],
      execute: async (command, params) => {
        executed.push({ command, params })
        return { sequence: 3 }
      },
      files: async () => [],
      readFile: async () => new Uint8Array([1]),
    }
    const harness = makeHarness(api)
    const id = call('import', { files: [{ blob: new Blob(['v']), name: 'testsrc-1s.mp4', type: 'video/mp4' }] })
    const response = await waitForResponse(harness.messages, id)
    expect(response.ok).toBe(true)
    expect(executed).toHaveLength(1)
    expect(executed[0]!.command).toBe('file.newSequence')
    expect(executed[0]!.params).toEqual({ fromItem: 4711 })
    const result = response.result as { sequenceCreated: boolean; accepted: number }
    expect(result.sequenceCreated).toBe(true)
    expect(result.accepted).toBe(1)
    harness.dispose()
  })

  it('importFiles 没返回可用 id 时不瞎猜，给出明确拖拽步骤', async () => {
    const executed: string[] = []
    const api: FilmCraftApi = {
      importFiles: async () => ({ items: [{ path: '/media/a.mp4' }], errors: [] }),
      commands: async () => ['file.newSequence'],
      execute: async (command) => {
        executed.push(command)
        return {}
      },
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('import', { files: [{ blob: new Blob(['v']), name: 'a.mp4', type: 'video/mp4' }] }))
    const result = response.result as { sequenceCreated: boolean; nextStep?: string }
    expect(executed).toEqual([])
    expect(result.sequenceCreated).toBe(false)
    expect(result.nextStep).toContain('拖到时间线')
    harness.dispose()
  })

  it('上游没有 file.newSequence 命令时同样给出手动步骤', async () => {
    const api: FilmCraftApi = {
      importFiles: async () => ({ items: [{ id: 5 }], errors: [] }),
      commands: async () => ['file.exportMedia'],
      execute: async () => ({}),
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('import', { files: [{ blob: new Blob(['v']), name: 'b.mp4', type: 'video/mp4' }] }))
    const result = response.result as { sequenceCreated: boolean; nextStep?: string }
    expect(result.sequenceCreated).toBe(false)
    expect(result.nextStep).toContain('newSequence')
    harness.dispose()
  })

  it('建序列失败不让整个导入失败，只是标记未建并给出下一步', async () => {
    const api: FilmCraftApi = {
      importFiles: async () => ({ items: [{ id: 9 }], errors: [] }),
      commands: async () => ['file.newSequence'],
      execute: async () => {
        throw new Error('no active project')
      },
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('import', { files: [{ blob: new Blob(['v']), name: 'c.mp4', type: 'video/mp4' }] }))
    expect(response.ok).toBe(true)
    const result = response.result as { sequenceCreated: boolean; warnings: string[]; nextStep?: string }
    expect(result.sequenceCreated).toBe(false)
    expect(result.warnings.join(' ')).toContain('新建序列失败')
    expect(result.nextStep).toContain('拖到时间线')
    harness.dispose()
  })
})

describe('FilmCraft 桥接：import 的 accepted 只数真实成功项', () => {
  it('全部解码失败（items 为空、errors 有内容）→ accepted 0，且不建序列', async () => {
    let sequenceCalls = 0
    const api: FilmCraftApi = {
      importFiles: async () => ({ items: [], errors: ['解码失败：unsupported codec'] }),
      commands: async () => ['file.newSequence'],
      execute: async () => {
        sequenceCalls += 1
        return {}
      },
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(
      harness.messages,
      call('import', { files: [{ blob: new Blob(['bad']), name: 'bad.mp4', type: 'video/mp4' }] }),
    )
    expect(response.ok).toBe(true)
    const result = response.result as { accepted: number; warnings: string[]; sequenceCreated: boolean; nextStep?: string }
    expect(result.accepted).toBe(0)
    expect(result.warnings.join(' ')).toContain('解码失败')
    expect(result.sequenceCreated).toBe(false)
    expect(result.nextStep).toContain('拖到时间线')
    expect(sequenceCalls).toBe(0)
    harness.dispose()
  })

  it('部分失败只计成功数量（投 2 个、成功 1 个 → accepted 1）', async () => {
    const api: FilmCraftApi = {
      importFiles: async (files) => ({ items: [{ id: 21 }], errors: [`${files.length} 个里有 1 个失败`] }),
      commands: async () => ['file.newSequence'],
      execute: async () => ({ sequence: 1 }),
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(
      harness.messages,
      call('import', {
        files: [
          { blob: new Blob(['a']), name: 'a.mp4', type: 'video/mp4' },
          { blob: new Blob(['b']), name: 'b.mp4', type: 'video/mp4' },
        ],
      }),
    )
    const result = response.result as {
      accepted: number
      warnings: string[]
      sequenceCreated: boolean
      nextStep?: string
    }
    // accepted 只数真实成功项（这条断言是原测试的本意，保持不变）
    expect(result.accepted).toBe(1)
    expect(result.warnings.join(' ')).toContain('1 个失败')
    // R5 收紧：投两段只成功一段时**不许**宣称建好了时间线（旧行为会只拿第一段
    // 建序列并回报 sequenceCreated=true，等于谎报"两段都进去了"）。
    expect(result.sequenceCreated).toBe(false)
    expect(result.nextStep).toBeTruthy()
    harness.dispose()
  })

  it('上游没返回结果对象时按 0 计，并给出可操作提示', async () => {
    const api: FilmCraftApi = {
      importFiles: async () => undefined as unknown as { items?: unknown[] },
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(
      harness.messages,
      call('import', { files: [{ blob: new Blob(['a']), name: 'a.mp4', type: 'video/mp4' }] }),
    )
    const result = response.result as { accepted: number; warnings: string[] }
    expect(result.accepted).toBe(0)
    expect(result.warnings.join(' ')).toContain('没有返回导入结果')
    harness.dispose()
  })
})

describe('FilmCraft 桥接：菜单导出自动捕获的重试语义', () => {
  it('首轮读到空字节不标 seen，第二轮读到完整产物后只捕获一次', async () => {
    let reads = 0
    const api: FilmCraftApi = {
      files: async () => [{ path: '/exports/cut.mp4', mtime: 3 }],
      readFile: async () => {
        reads += 1
        // 第一轮：文件刚创建，还读不到内容；第二轮：读到完整字节
        return reads === 1 ? new Uint8Array(0) : new Uint8Array([1, 2, 3, 4])
      },
    }
    const harness = makeHarness(api, { readyPollMs: 0, exportWatchMs: 10 })
    await new Promise((resolve) => setTimeout(resolve, 160))
    const captured = harness.messages.filter((m) => m.name === 'export-captured')
    expect(reads).toBeGreaterThanOrEqual(2)
    expect(captured).toHaveLength(1)
    expect((captured[0]!.payload as { file?: { name?: string } }).file?.name).toBe('cut.mp4')
    harness.dispose()
  })

  it('首轮 readFile 抛错不标 seen，第二轮成功后只捕获一次', async () => {
    let reads = 0
    const api: FilmCraftApi = {
      files: async () => [{ path: '/exports/throw.mp4', mtime: 4 }],
      readFile: async () => {
        reads += 1
        if (reads === 1) throw new Error('read failed')
        return new Uint8Array([7, 7])
      },
    }
    const harness = makeHarness(api, { readyPollMs: 0, exportWatchMs: 10 })
    await new Promise((resolve) => setTimeout(resolve, 160))
    const captured = harness.messages.filter((m) => m.name === 'export-captured')
    expect(reads).toBeGreaterThanOrEqual(2)
    expect(captured).toHaveLength(1)
    harness.dispose()
  })
})

/**
 * 界面语言：FilmCraft 的 Web 版有真实控制通道（`window.filmcraft.request`），
 * 所以语言切换走内核自己的 `prefs.set` 命令，不重载页面、不丢工程。
 */
describe('界面语言（引擎命令 prefs.set / prefs.get，不碰 DOM）', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('language.set 走真实 execute("prefs.set")，与控制通道的 request 无关', async () => {
    const calls: Array<{ method: string; params?: unknown }> = []
    const api: FilmCraftApi = {
      execute: async (command, params) => {
        calls.push({ method: command, params })
        return null
      },
    }
    const harness = makeHarness(api, { readyPollMs: 1000 })
    call('language.set', { language: 'zh-CN' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toEqual([
      { method: 'prefs.set', params: { key: 'general.interfaceLanguage', value: 'zh-cn' } },
    ])
    const response = harness.messages.find((message) => message.kind === 'response')
    expect(response?.ok).toBe(true)
    expect(response?.result).toMatchObject({ language: 'zh-CN', kernel: 'zh-cn', applied: true })
    harness.dispose()
  })

  it('language.get 向内核要 prefs.get，而不是自己读缓存', async () => {
    const api: FilmCraftApi = {
      execute: async (command) => (command === 'prefs.get' ? 'en' : null),
    }
    const harness = makeHarness(api, { readyPollMs: 1000 })
    call('language.get')
    await new Promise((resolve) => setTimeout(resolve, 20))
    const response = harness.messages.find((message) => message.kind === 'response')
    expect(response?.ok).toBe(true)
    expect(response?.result).toMatchObject({ language: 'en', kernel: 'en', source: 'kernel' })
    harness.dispose()
  })

  it('没有 execute 通道时明确失败，并保留内核原状态', async () => {
    const harness = makeHarness({}, { readyPollMs: 1000 })
    localStorage.setItem(
      'filmcraft.preferences',
      JSON.stringify({ general: { interfaceLanguage: 'zh-cn' } }),
    )
    call('language.set', { language: 'en' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const response = harness.messages.find((message) => message.kind === 'response')
    expect(response?.ok).toBe(false)
    expect(response?.error?.message).toContain('引擎命令')
    expect(localStorage.getItem('filmcraft.preferences')).toContain('zh-cn')
    harness.dispose()
  })
})

type MultiImportResult = {
  accepted: number
  sequenceCreated?: boolean
  nextStep?: string
  warnings: string[]
}

function wireFiles(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    blob: new Blob([`v${index}`]),
    name: `${String(index + 1).padStart(2, '0')}_shot.mp4`,
    type: 'video/mp4',
  }))
}

describe('FilmCraft 桥接：多素材按顺序建一条完整时间线（file.newSequence fromItems）', () => {
  it('全部导入成功时用**有序真实 itemIds** 一次 fromItems，而不是只 fromItem 第一段', async () => {
    const executed: Array<{ command: string; params: unknown }> = []
    const api: FilmCraftApi = {
      importFiles: async () => ({
        items: [{ id: 4711 }, { id: 4712 }, { id: 4713 }],
        errors: [],
        paths: ['/media/01_shot.mp4', '/media/02_shot.mp4', '/media/03_shot.mp4'],
      }),
      commands: async () => ['file.newSequence', 'file.exportMedia'],
      execute: async (command, params) => {
        executed.push({ command, params })
        return { sequence: 7 }
      },
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(
      harness.messages,
      call('import', { files: wireFiles(3) }),
    )
    expect(response.ok).toBe(true)
    const result = response.result as MultiImportResult
    expect(result.accepted).toBe(3)
    expect(result.sequenceCreated).toBe(true)
    expect(result.nextStep).toBeUndefined()
    expect(executed).toHaveLength(1)
    expect(executed[0]!.command).toBe('file.newSequence')
    // 顺序与真实 id 一一对应，且不带 fromItem（不会退化成"只放第一段"）
    expect(executed[0]!.params).toEqual({ fromItems: [4711, 4712, 4713] })
    harness.dispose()
  })

  it('两段时同样走 fromItems（不是 fromItem）', async () => {
    const executed: Array<{ command: string; params: unknown }> = []
    const api: FilmCraftApi = {
      importFiles: async () => ({ items: [{ id: 11 }, { id: 12 }], errors: [] }),
      commands: async () => ['file.newSequence'],
      execute: async (command, params) => {
        executed.push({ command, params })
        return { sequence: 2 }
      },
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('import', { files: wireFiles(2) }))
    expect((response.result as MultiImportResult).sequenceCreated).toBe(true)
    expect(executed[0]!.params).toEqual({ fromItems: [11, 12] })
    harness.dispose()
  })

  it('只有一段时保持原来的 fromItem 路径', async () => {
    const executed: Array<{ command: string; params: unknown }> = []
    const api: FilmCraftApi = {
      importFiles: async () => ({ items: [{ id: 31 }], errors: [] }),
      commands: async () => ['file.newSequence'],
      execute: async (command, params) => {
        executed.push({ command, params })
        return { sequence: 1 }
      },
    }
    const harness = makeHarness(api)
    await waitForResponse(harness.messages, call('import', { files: wireFiles(1) }))
    expect(executed[0]!.params).toEqual({ fromItem: 31 })
    harness.dispose()
  })

  it('部分导入成功时绝不用剩下的素材建半条时间线，明确说清缺哪几段', async () => {
    const executed: Array<{ command: string; params: unknown }> = []
    const api: FilmCraftApi = {
      importFiles: async () => ({
        items: [{ id: 21 }, { id: 22 }],
        errors: ['03_shot.mp4: 解码失败'],
      }),
      commands: async () => ['file.newSequence'],
      execute: async (command, params) => {
        executed.push({ command, params })
        return {}
      },
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('import', { files: wireFiles(3) }))
    const result = response.result as MultiImportResult
    expect(result.accepted).toBe(2)
    expect(result.sequenceCreated).toBe(false)
    expect(executed).toEqual([])
    expect(result.warnings.join('\n')).toContain('解码失败')
    expect(result.nextStep).toContain('3')
    expect(result.nextStep).toContain('时间线')
    harness.dispose()
  })

  it('数量够但有素材拿不到真实 item id 时同样不建序列', async () => {
    const executed: Array<{ command: string; params: unknown }> = []
    const api: FilmCraftApi = {
      importFiles: async () => ({ items: [{ id: 41 }, { path: '/media/02_shot.mp4' }], errors: [] }),
      commands: async () => ['file.newSequence'],
      execute: async (command, params) => {
        executed.push({ command, params })
        return {}
      },
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('import', { files: wireFiles(2) }))
    const result = response.result as MultiImportResult
    expect(result.sequenceCreated).toBe(false)
    expect(executed).toEqual([])
    expect(result.nextStep).toContain('拖到时间线')
    harness.dispose()
  })

  it('上游没有 execute 通道时不给假的完整时间线', async () => {
    const api: FilmCraftApi = {
      importFiles: async () => ({ items: [{ id: 1 }, { id: 2 }], errors: [] }),
      commands: async () => ['file.newSequence'],
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('import', { files: wireFiles(2) }))
    const result = response.result as MultiImportResult
    expect(result.sequenceCreated).toBe(false)
    expect(result.nextStep).toBeTruthy()
    harness.dispose()
  })

  it('上游没有 file.newSequence 命令时给出可操作的手动下一步', async () => {
    const api: FilmCraftApi = {
      importFiles: async () => ({ items: [{ id: 1 }, { id: 2 }], errors: [] }),
      commands: async () => ['file.exportMedia'],
      execute: async () => ({}),
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('import', { files: wireFiles(2) }))
    const result = response.result as MultiImportResult
    expect(result.sequenceCreated).toBe(false)
    expect(result.nextStep).toContain('newSequence')
    harness.dispose()
  })

  it('fromItems 命令失败时保留真实 accepted 与错误，sequenceCreated 必须是 false', async () => {
    const api: FilmCraftApi = {
      importFiles: async () => ({ items: [{ id: 1 }, { id: 2 }, { id: 3 }], errors: [] }),
      commands: async () => ['file.newSequence'],
      execute: async () => {
        throw new Error('sequence too long')
      },
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('import', { files: wireFiles(3) }))
    const result = response.result as MultiImportResult
    expect(result.accepted).toBe(3)
    expect(result.sequenceCreated).toBe(false)
    expect(result.warnings.join('\n')).toContain('sequence too long')
    expect(result.nextStep).toContain('时间线')
    harness.dispose()
  })
})

describe('FilmCraft 桥接：完整导向的 fromItems 判定（不接受"数量够了"就宣称完整）', () => {
  it('accepted 与请求数相等但 errors 非空，不算完整时间线', async () => {
    const executed: unknown[] = []
    const api: FilmCraftApi = {
      importFiles: async () => ({
        items: [{ id: 1 }, { id: 2 }],
        errors: ['02_shot.mp4: 音频轨缺失（已降级）'],
      }),
      commands: async () => ['file.newSequence'],
      execute: async (command, params) => {
        executed.push({ command, params })
        return {}
      },
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('import', { files: wireFiles(2) }))
    const result = response.result as MultiImportResult
    expect(result.accepted).toBe(2)
    expect(result.sequenceCreated).toBe(false)
    expect(executed).toEqual([])
    expect(result.warnings.join('\n')).toContain('音频轨缺失')
    expect(result.nextStep).toBeTruthy()
    harness.dispose()
  })

  it('返回的 items 比请求多（数量对不上）时也不建序列', async () => {
    const executed: unknown[] = []
    const api: FilmCraftApi = {
      importFiles: async () => ({ items: [{ id: 1 }, { id: 2 }, { id: 3 }], errors: [] }),
      commands: async () => ['file.newSequence'],
      execute: async (command, params) => {
        executed.push({ command, params })
        return {}
      },
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('import', { files: wireFiles(2) }))
    const result = response.result as MultiImportResult
    expect(result.sequenceCreated).toBe(false)
    expect(executed).toEqual([])
    expect(result.nextStep).toBeTruthy()
    harness.dispose()
  })

  it('导入成功但 commands() 拒绝：保留真实 accepted 与告警，不把整条 RPC 拖失败', async () => {
    const api: FilmCraftApi = {
      importFiles: async () => ({ items: [{ id: 1 }, { id: 2 }], errors: [] }),
      commands: async () => {
        throw new Error('control channel closed')
      },
      execute: async () => ({}),
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('import', { files: wireFiles(2) }))
    expect(response.ok).toBe(true)
    const result = response.result as MultiImportResult
    expect(result.accepted).toBe(2)
    expect(result.sequenceCreated).toBe(false)
    expect(result.warnings.join('\n')).toContain('control channel closed')
    expect(result.nextStep).toBeTruthy()
    harness.dispose()
  })

  it('单素材导入成功但 commands() 拒绝时同样只标记未建序列', async () => {
    const api: FilmCraftApi = {
      importFiles: async () => ({ items: [{ id: 1 }], errors: [] }),
      commands: async () => {
        throw new Error('boom')
      },
      execute: async () => ({}),
    }
    const harness = makeHarness(api)
    const response = await waitForResponse(harness.messages, call('import', { files: wireFiles(1) }))
    expect(response.ok).toBe(true)
    const result = response.result as MultiImportResult
    expect(result.accepted).toBe(1)
    expect(result.sequenceCreated).toBe(false)
    expect(result.nextStep).toBeTruthy()
    harness.dispose()
  })
})

/**
 * R11：分镜成片带配音的桥接。
 *
 * 这里的假内核**严格照固定源码的契约**搭：
 *   - `file.newSequence({fromItems})` → `{sequence}`，fromItems 只放视频 item；
 *   - `sequence.inspect` → `{settings:{frame_rate:{num,den}}, video:[{id,items:[{clip,item,start,duration,...}]}], audio:[...]}`；
 *   - `project.inspect` → `{root:{children:[…]}}`，条目是 `{item,name,type,duration,label}`，
 *     纯音频媒体的 `type` 是 `"Audio"`（`crates/project/src/item.rs` 的 type_label）；
 *   - `sequence.addTracks({video:0,audio:1})` → `{video:[],audio:[id],submix:[]}`；
 *   - `timeline.place` → 落在帧网格上（commands.rs 954–962 的 snap_nearest），返回 `{clips:[clipId]}`。
 * 时间单位全部是 ticks（crates/time：TPS = 254 016 000 000）。
 */
const TPS = 254_016_000_000

type KernelClip = { clip: number; item: number; name: string; start: number; duration: number; sourceIn: number }
type KernelTrack = { id: number; name: string; items: KernelClip[] }

interface FakeKernelOptions {
  rate?: { num: number; den: number }
  /** 每个导入视频的真实时长（ticks，按文件顺序） */
  videoDurations?: number[]
  /** 每段配音的真实时长（ticks，按文件顺序） */
  audioDurations?: number[]
  commands?: string[]
  importMode?: 'ok' | 'short' | 'errors' | 'nonnumeric'
  /** 覆盖某些 item 的 type_label（默认按文件类型给 Movie / Audio） */
  typeOverrides?: Record<number, string>
  /** 覆盖某些 item 的 duration（模拟未知/0 时长） */
  durationOverrides?: Record<number, number>
  /** 引擎把放进去的配音 clip 丢掉（最终 inspect 对不上） */
  dropAudioPlacements?: boolean
  /** addTracks 返回的 audio 轨 id 列表（默认 [55]；[] = 引擎没给 id） */
  addTracksAudio?: number[]
  /** 把配音放到这条轨道上（默认用参数里的 audioTrack） */
  placeTargetTrack?: number
  /** 专用音轨上凭空多出一个 clip */
  extraClipOnDedicated?: boolean
  /** 放完第一段配音后，把已有的原声 clip 起点改掉（模拟原声被改动） */
  shiftExistingAudio?: boolean
  /** 放完第一段配音后，把第一个镜头拉长一帧 */
  growVideoAfterPlace?: boolean
  /** activeSequence 漂移：放完 addTracks 之后 / 放第二段之前切到别的序列 */
  activeSequenceDrift?: 'none' | 'afterTracks' | 'beforeSecondPlace'
  /** timeline.place 直接抛错（引擎拒绝） */
  placeThrows?: boolean
  /** 每次 execute 前回调（用来模拟用户中途关闭工作台） */
  onCommand?: (command: string, count: number) => void
  /** 序列画幅（字幕字号按它算；默认 1920×1080） */
  sequenceSize?: { width: number; height: number }
  /** captions.newTrack 返回的轨道 id（null = 引擎没给 id） */
  captionTrackId?: number | null
  /** captions.list 少返回最后一段（模拟写入与列表不一致） */
  captionListDrift?: boolean
  /** captions.add 说放好了但轨道里其实没有（最终 list 才会暴露） */
  captionAddDrops?: boolean
  /** captions.setStyle 直接抛错 */
  captionStyleThrows?: boolean
  /** activeSequence 漂移：放完第一段字幕后 / 读字幕列表时切走 */
  captionActiveDrift?: 'none' | 'afterFirstCaption' | 'duringList'
  /** 第 N 次 setTimes 直接抛错（模拟 add 成功但调时失败留下的孤儿段） */
  captionSetTimesFailsOn?: number
}

function fakeFilmKernel(options: FakeKernelOptions = {}) {
  const rate = options.rate ?? { num: 24, den: 1 }
  const commands = options.commands ?? [
    'file.newSequence',
    'sequence.inspect',
    'project.inspect',
    'sequence.addTracks',
    'timeline.place',
  ]
  const executed: Array<{ command: string; params: unknown }> = []
  const items = new Map<number, { type: string; duration: number; name: string }>()
  const videoTrack: KernelTrack = { id: 1, name: 'Video 1', items: [] }
  const audioTracks: KernelTrack[] = [{ id: 40, name: 'Audio 1', items: [] }]
  let nextClip = 9000
  let nextItem = 100
  let videoIndex = 0
  let audioIndex = 0
  const SEQUENCE_ID = 900
  let activeSequence = SEQUENCE_ID
  let placeCount = 0
  const commandCounts = new Map<string, number>()
  const frameOf = (ticks: number) => Number((BigInt(ticks) * BigInt(rate.num)) / (BigInt(TPS) * BigInt(rate.den)))
  const tickOfFrame = (frame: number) =>
    Number((BigInt(frame) * BigInt(TPS) * BigInt(rate.den) + BigInt(rate.num) - 1n) / BigInt(rate.num))
  const captionTracks: {
    id: number
    name: string
    language: string
    format: string
    style?: unknown
    captions: { id: number; start: number; duration: number; text: string }[]
  }[] = []
  let nextCaption = 500

  const view = () => ({
    id: SEQUENCE_ID,
    settings: {
      width: options.sequenceSize?.width ?? 1920,
      height: options.sequenceSize?.height ?? 1080,
      frame_rate: rate,
      par: [1, 1],
      sample_rate: 48000,
      preset: '1920x1080',
    },
    duration: videoTrack.items.reduce((sum, clip) => Math.max(sum, clip.start + clip.duration), 0),
    video: [
      {
        id: videoTrack.id,
        name: videoTrack.name,
        locked: false,
        items: videoTrack.items.map((clip) => ({
          ...clip,
          startFrame: frameOf(clip.start),
          endFrame: frameOf(clip.start + clip.duration),
          label: 'Iris',
        })),
      },
    ],
    audio: audioTracks.map((track) => ({
      id: track.id,
      name: track.name,
      locked: false,
      items: track.items.map((clip) => ({ ...clip, label: 'Iris' })),
    })),
  })

  const api: FilmCraftApi = {
    importFiles: async (files) => {
      const list = files.map((file) => {
        const isAudio = file.type.startsWith('audio/')
        const id = nextItem++
        const duration = isAudio
          ? (options.audioDurations?.[audioIndex++] ?? 4 * TPS)
          : (options.videoDurations?.[videoIndex++] ?? 5 * TPS)
        items.set(id, {
          type: options.typeOverrides?.[id] ?? (isAudio ? 'Audio' : 'Movie'),
          duration: options.durationOverrides?.[id] ?? duration,
          name: file.name,
        })
        return id
      })
      if (options.importMode === 'short') return { items: list.slice(0, -1), errors: [] }
      if (options.importMode === 'errors') return { items: list, errors: ['解码失败：坏帧'] }
      if (options.importMode === 'nonnumeric') return { items: list.map(() => ({})), errors: [] }
      return { items: list, errors: [] }
    },
    commands: async () => commands,
    execute: async (command, params) => {
      const count = (commandCounts.get(command) ?? 0) + 1
      commandCounts.set(command, count)
      options.onCommand?.(command, count)
      executed.push({ command, params })
      const p = (params ?? {}) as Record<string, unknown>
      switch (command) {
        case 'file.newSequence': {
          const fromItems = Array.isArray(p.fromItems) ? (p.fromItems as number[]) : []
          let start = 0
          for (const item of fromItems) {
            const meta = items.get(item)
            const duration = meta?.duration ?? 0
            videoTrack.items.push({ clip: nextClip++, item, name: meta?.name ?? '', start, duration, sourceIn: 0 })
            // 真实内核：视频 item 的画面进 V1，原声同时进 A1（linked），原声就是这么保留的
            audioTracks[0]!.items.push({
              clip: nextClip++,
              item,
              name: meta?.name ?? '',
              start,
              duration,
              sourceIn: 0,
            })
            start += duration
          }
          activeSequence = SEQUENCE_ID
          return { sequence: SEQUENCE_ID }
        }
        case 'sequence.inspect':
          return view()
        case 'project.inspect':
          return {
            name: 'demo',
            activeSequence,
            root: {
              id: 1,
              name: 'demo',
              children: [
                {
                  id: 2,
                  name: 'Bin',
                  children: [...items.entries()].map(([item, meta]) => ({
                    item,
                    name: meta.name,
                    type: meta.type,
                    duration: meta.duration,
                    label: 'Iris',
                  })),
                },
              ],
            },
          }
        case 'sequence.addTracks': {
          const ids = options.addTracksAudio ?? [55]
          for (const id of ids) audioTracks.push({ id, name: `Audio ${audioTracks.length + 1}`, items: [] })
          if (options.activeSequenceDrift === 'afterTracks') activeSequence = 1
          return { video: [], audio: ids, submix: [] }
        }
        case 'timeline.place': {
          const item = Number(p.item)
          const duration = Number(p.duration)
          const start = Number(p.time ?? 0)
          placeCount += 1
          // 引擎说"放好了"，但序列里其实没有这一段（最终 inspect 才会暴露）
          if (options.dropAudioPlacements) return { clips: [nextClip++] }
          if (options.placeThrows) throw new Error('引擎拒绝放置')
          const targetId = options.placeTargetTrack ?? Number(p.audioTrack)
          const target = audioTracks.find((track) => track.id === targetId)
          if (!target) throw new Error('audioTrack 不存在')
          const clip = nextClip++
          target.items.push({ clip, item, name: '', start, duration, sourceIn: Number(p.sourceIn ?? 0) })
          target.items.sort((a, b) => a.start - b.start)
          if (options.extraClipOnDedicated) {
            target.items.push({ clip: nextClip++, item, name: '', start: start + duration, duration: 100, sourceIn: 0 })
          }
          if (options.shiftExistingAudio && audioTracks[0]!.items[0]) audioTracks[0]!.items[0].start += 7919
          if (options.growVideoAfterPlace && videoTrack.items[0]) videoTrack.items[0].duration += 2_540_160_000_000
          // 用户在第一段配音放好之后切走了序列（下一次写之前必须被拦下）
          if (options.activeSequenceDrift === 'beforeSecondPlace' && placeCount === 1) activeSequence = 1
          return { clips: [clip] }
        }
        case 'captions.newTrack': {
          const id = options.captionTrackId === undefined ? 77 : options.captionTrackId
          if (id === null) return { track: null }
          const track = {
            id,
            name: String(p.name ?? 'Captions'),
            language: String(p.language ?? 'en'),
            format: 'Subtitle',
            captions: [] as { id: number; start: number; duration: number; text: string }[],
          }
          captionTracks.push(track)
          return { track: id }
        }
        case 'captions.setStyle': {
          if (options.captionStyleThrows) throw new Error('样式被拒绝')
          const track = captionTracks.find((candidate) => candidate.id === Number(p.track))
          if (!track) throw new Error('no such caption track')
          track.style = p
          return null
        }
        case 'captions.add': {
          const track = captionTracks.find((candidate) => candidate.id === Number(p.track))
          if (!track) throw new Error('no such caption track')
          const start = tickOfFrame(Number(p.frame ?? 0))
          const duration = Math.round(Number(p.durationSeconds ?? 3) * TPS)
          const id = nextCaption++
          if (options.captionAddDrops) return { caption: id }
          track.captions.push({ id, start, duration, text: String(p.text ?? '') })
          track.captions.sort((a, b) => a.start - b.start)
          if (options.captionActiveDrift === 'afterFirstCaption' && track.captions.length === 1) activeSequence = 1
          return { caption: id }
        }
        case 'captions.setTimes': {
          if (
            options.captionSetTimesFailsOn !== undefined
            && (commandCounts.get('captions.setTimes') ?? 0) === options.captionSetTimesFailsOn
          ) {
            throw new Error('调时被拒绝')
          }
          const id = Number(p.caption)
          const start = tickOfFrame(Number(p.startFrame ?? 0))
          const end = tickOfFrame(Number(p.endFrame ?? 0))
          let found = false
          for (const track of captionTracks) {
            const caption = track.captions.find((candidate) => candidate.id === id)
            if (!caption) continue
            caption.start = start
            caption.duration = end - start
            found = true
          }
          if (!found) throw new Error('no such caption')
          return { start, end }
        }
        case 'captions.list': {
          if (options.captionActiveDrift === 'duringList') activeSequence = 1
          return {
            tracks: captionTracks.map((track) => ({
              id: track.id,
              label: 'C1',
              name: track.name,
              format: track.format,
              language: track.language,
              enabled: true,
              locked: false,
              style: track.style ?? {},
              captions: (options.captionListDrift ? track.captions.slice(0, -1) : track.captions).map((caption) => ({
                id: caption.id,
                start: caption.start,
                end: caption.start + caption.duration,
                in: '',
                out: '',
                duration: '',
                text: caption.text,
                speaker: null,
                settings: '',
              })),
            })),
            selection: [],
          }
        }
        default:
          throw new Error(`假内核没有命令 ${command}`)
      }
    },
  }
  return { api, executed, view, items, videoTrack, audioTracks, captionTracks }
}

type DubbedResult = MultiImportResult & {
  dubbed?: {
    clips: number
    audio: number
    audioExpected: number
    stage?: string
    failures: string[]
  }
}

function dubbedFiles(videoCount: number, audioCount: number) {
  return [
    ...Array.from({ length: videoCount }, (_, index) => ({
      blob: new Blob([`v${index}`]),
      name: `${String(index + 1).padStart(2, '0')}_镜头.mp4`,
      type: 'video/mp4',
    })),
    ...Array.from({ length: audioCount }, (_, index) => ({
      blob: new Blob([`a${index}`]),
      name: `${String(index + 1).padStart(2, '0')}_台词.wav`,
      type: 'audio/wav',
    })),
  ]
}

async function runDubbed(
  kernel: ReturnType<typeof fakeFilmKernel>,
  plan: unknown,
  files = dubbedFiles(2, 2),
) {
  const harness = makeHarness(kernel.api)
  const response = await waitForResponse(harness.messages, call('import', { files, plan }))
  harness.dispose()
  return response
}

describe('分镜成片带配音：真实命令计划', () => {
  it('fromItems 只放视频；按 addTracks 返回的真实音轨放配音；最终 inspect 对上才报成功', async () => {
    const kernel = fakeFilmKernel({
      videoDurations: [10 * TPS, 20 * TPS],
      audioDurations: [4 * TPS, 30 * TPS],
    })
    const response = await runDubbed(kernel, {
      clips: [
        { video: 0, audio: 2, label: '镜头1' },
        { video: 1, audio: 3, label: '镜头2' },
      ],
    })
    expect(response.ok).toBe(true)
    const result = response.result as DubbedResult
    expect(result.accepted).toBe(4)
    expect(result.sequenceCreated).toBe(true)
    expect(result.dubbed).toEqual({ clips: 2, audio: 2, audioExpected: 2, failures: [] })

    const commands = kernel.executed.map((entry) => entry.command)
    expect(commands.filter((name) => name === 'file.newSequence')).toHaveLength(1)
    const sequenceCall = kernel.executed.find((entry) => entry.command === 'file.newSequence')!
    // 只有视频 item（100/101），音频 item（102/103）绝不进 fromItems
    expect(sequenceCall.params).toMatchObject({ fromItems: [100, 101] })

    const addTracks = kernel.executed.find((entry) => entry.command === 'sequence.addTracks')!
    expect(addTracks.params).toMatchObject({ video: 0, audio: 1 })

    // 配音按各自镜头的真实起点放，独立音轨用 addTracks 给的 id（不猜 A2）
    const places = kernel.executed.filter((entry) => entry.command === 'timeline.place')
    expect(places.map((entry) => entry.params)).toEqual([
      { item: 102, audioTrack: 55, time: 0, duration: 4 * TPS, video: false, audio: true, sourceIn: 0 },
      { item: 103, audioTrack: 55, time: 10 * TPS, duration: 20 * TPS, video: false, audio: true, sourceIn: 0 },
    ])
  })

  it('短于镜头的配音留空、长于镜头的裁到镜头结束（都按真实 ticks）', async () => {
    const kernel = fakeFilmKernel({
      videoDurations: [10 * TPS, 10 * TPS],
      audioDurations: [3 * TPS, 40 * TPS],
    })
    const response = await runDubbed(kernel, {
      clips: [
        { video: 0, audio: 2, label: '短' },
        { video: 1, audio: 3, label: '长' },
      ],
    })
    const result = response.result as DubbedResult
    expect(result.dubbed?.audio).toBe(2)
    const places = kernel.executed.filter((entry) => entry.command === 'timeline.place')
    // 短：3s 原样（帧对齐），后面 7s 留空 → 时长明显小于镜头
    expect((places[0]!.params as { duration: number }).duration).toBe(3 * TPS)
    // 长：裁到镜头结束（10s），不会串到下一镜
    expect((places[1]!.params as { duration: number }).duration).toBe(10 * TPS)
  })

  it('导入回执不完整（少一项 / 带 errors / 没有真实 item id）→ 不建序列，不假成功', async () => {
    for (const mode of ['short', 'errors', 'nonnumeric'] as const) {
      const kernel = fakeFilmKernel({ importMode: mode })
      const response = await runDubbed(kernel, {
        clips: [
          { video: 0, audio: 2, label: '镜头1' },
          { video: 1, audio: 3, label: '镜头2' },
        ],
      })
      expect(response.ok).toBe(true)
      const result = response.result as DubbedResult
      expect(result.sequenceCreated).toBe(false)
      expect(result.dubbed?.stage).toBe('import')
      expect(result.dubbed?.audio).toBe(0)
      expect(result.dubbed?.failures.length).toBeGreaterThan(0)
      expect(kernel.executed.some((entry) => entry.command === 'file.newSequence')).toBe(false)
    }
  })

  it('命令清单缺必要命令时先拦下，一个素材都不导入', async () => {
    const kernel = fakeFilmKernel({ commands: ['file.newSequence', 'sequence.inspect'] })
    const response = await runDubbed(kernel, { clips: [{ video: 0, audio: 2, label: '镜头1' }] })
    const result = response.result as DubbedResult
    expect(result.dubbed?.stage).toBe('commands')
    expect(result.sequenceCreated).toBe(false)
    expect(kernel.executed).toHaveLength(0)
    expect(result.dubbed?.failures.join('\n')).toContain('timeline.place')
  })

  it('project.inspect 说那一项不是音频（或时长为 0）→ 不放那一段，视频时间线如实报告', async () => {
    const kernel = fakeFilmKernel({ typeOverrides: { 102: 'Movie' }, durationOverrides: { 103: 0 } })
    const response = await runDubbed(kernel, {
      clips: [
        { video: 0, audio: 2, label: '镜头1' },
        { video: 1, audio: 3, label: '镜头2' },
      ],
    })
    const result = response.result as DubbedResult
    expect(result.sequenceCreated).toBe(true)
    expect(result.dubbed?.clips).toBe(2)
    expect(result.dubbed?.audio).toBe(0)
    expect(result.dubbed?.audioExpected).toBe(2)
    expect(result.dubbed?.stage).toBe('inspect')
    expect(kernel.executed.some((entry) => entry.command === 'timeline.place')).toBe(false)
  })

  it('addTracks 没给 audio 轨 id → 不猜 A2、不放置任何配音', async () => {
    const kernel = fakeFilmKernel({ addTracksAudio: [] })
    const response = await runDubbed(kernel, { clips: [{ video: 0, audio: 2, label: '镜头1' }] })
    const result = response.result as DubbedResult
    expect(result.dubbed?.stage).toBe('tracks')
    expect(result.dubbed?.audio).toBe(0)
    expect(kernel.executed.some((entry) => entry.command === 'timeline.place')).toBe(false)
  })

  it('最终 inspect 少了一段配音（引擎丢了 clip）→ 报 verify，不宣称已对齐', async () => {
    const kernel = fakeFilmKernel({ dropAudioPlacements: true })
    const response = await runDubbed(kernel, { clips: [{ video: 0, audio: 2, label: '镜头1' }] })
    const result = response.result as DubbedResult
    expect(result.dubbed?.stage).toBe('verify')
    expect(result.dubbed?.audio).toBe(0)
    expect(result.dubbed?.audioExpected).toBe(1)
    expect(result.dubbed?.failures.length).toBeGreaterThan(0)
  })

  it('伪造/越界的计划（索引越界、重复用同一段配音、视频位乱序）→ 拒绝执行且不导入', async () => {
    for (const plan of [
      { clips: [{ video: 0, audio: 9, label: 'x' }] },
      { clips: [{ video: 0, audio: 2, label: 'x' }, { video: 1, audio: 2, label: 'y' }] },
      { clips: [{ video: 1, audio: 3, label: 'x' }, { video: 0, audio: 2, label: 'y' }] },
      { clips: [{ video: 0, label: 'x' }, { video: 0, label: 'y' }] },
      { clips: [] },
      { clips: 'nope' },
    ]) {
      const kernel = fakeFilmKernel()
      const response = await runDubbed(kernel, plan)
      expect(response.ok).toBe(false)
      expect(kernel.executed).toHaveLength(0)
    }
  })

  it('会话销毁后不再执行后续命令（关闭工作台不继续放音）', async () => {
    const kernel = fakeFilmKernel()
    const messages: WireMessage[] = []
    let handle: ReturnType<typeof installFilmBridge> | null = null
    const originalImport = kernel.api.importFiles!
    kernel.api.importFiles = async (files) => {
      // 导入途中用户关掉了工作台
      handle?.dispose()
      return originalImport(files)
    }
    handle = installFilmBridge({
      win: window as Window & typeof globalThis,
      target: window,
      post: (message) => messages.push(message as WireMessage),
      getApi: () => kernel.api,
      readyPollMs: 10,
      exportWatchMs: 0,
    })
    call('import', {
      files: dubbedFiles(1, 1),
      plan: { clips: [{ video: 0, audio: 1, label: '镜头1' }] },
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(kernel.executed).toHaveLength(0)
    expect(messages.some((message) => message.kind === 'response')).toBe(false)
  })
})

describe('配音时长量化：按真实帧率向下量化，不足一帧明确失败', () => {
  it('24fps 整帧：绝对结束点先向下取整到帧，再换算回 ticks', () => {
    const frame = TPS / 24
    const placed = planAudioPlacement({
      start: 0,
      videoDuration: 10 * TPS,
      audioDuration: 3 * frame + 1,
      rate: { num: 24, den: 1 },
    })
    expect(placed).toEqual({ ok: true, start: 0, duration: 3 * frame })
    expect(placed.ok && placed.duration).toBe(31_752_000_000)
  })

  it('非整除帧率（30000/1001）：结束点落在帧边界，且不超过配音与镜头', () => {
    const rate = { num: 30000, den: 1001 }
    const start = 1_000_000_000
    const videoDuration = 5 * TPS
    const audioDuration = 3 * TPS + 12_345_678
    const placed = planAudioPlacement({ start, videoDuration, audioDuration, rate })
    expect(placed.ok).toBe(true)
    if (!placed.ok) return
    const limit = start + Math.min(videoDuration, audioDuration)
    const end = start + placed.duration
    // 1) 不越过配音/镜头
    expect(end).toBeLessThanOrEqual(limit)
    // 2) 结束点确实在帧网格上：end*num 能被 TPS*den 整除
    expect((BigInt(end) * 30000n) % (BigInt(TPS) * 1001n)).toBe(0n)
    // 3) 是"最大"的这样的结束点：再加一帧就超过了 limit
    const nextFrameEnd = end + Math.ceil((TPS * 1001) / 30000)
    expect(nextFrameEnd).toBeGreaterThan(limit)
  })

  it('不足一帧 → 明确失败，不冒充已放置', () => {
    const placed = planAudioPlacement({
      start: 0,
      videoDuration: 10 * TPS,
      audioDuration: 1,
      rate: { num: 24, den: 1 },
    })
    expect(placed.ok).toBe(false)
    if (placed.ok) return
    expect(placed.reason).toContain('帧')
  })

  it('时长不是整数 ticks / 帧率不合法 → 直接失败，不猜', () => {
    expect(
      planAudioPlacement({ start: 0, videoDuration: 10, audioDuration: 1.5, rate: { num: 24, den: 1 } }).ok,
    ).toBe(false)
    expect(
      planAudioPlacement({ start: 0, videoDuration: 10, audioDuration: 10, rate: { num: 0, den: 1 } }).ok,
    ).toBe(false)
    expect(
      planAudioPlacement({ start: 0, videoDuration: 10, audioDuration: 10, rate: { num: 24000, den: 0 } }).ok,
    ).toBe(false)
  })
})

describe('最终校验：任何漂移都不算成功（sequenceCreated 只在最终实际符合预期时为真）', () => {
  const plan = {
    clips: [
      { video: 0, audio: 2, label: '镜头1' },
      { video: 1, audio: 3, label: '镜头2' },
    ],
  }

  it('最终 inspect 里镜头时长变了（5s→6s）→ sequenceCreated=false、clips=0、stage=verify', async () => {
    const kernel = fakeFilmKernel({
      videoDurations: [10 * TPS, 20 * TPS],
      audioDurations: [4 * TPS, 30 * TPS],
      growVideoAfterPlace: true,
    })
    const response = await runDubbed(kernel, plan)
    const result = response.result as DubbedResult
    expect(result.dubbed?.stage).toBe('verify')
    expect(result.dubbed?.clips).toBe(0)
    expect(result.sequenceCreated).toBe(false)
    expect(result.dubbed?.failures.join('\n')).toContain('镜头')
  })

  it('配音被放到旧音轨（不是 addTracks 给的新轨）→ audio=0、stage=verify', async () => {
    const kernel = fakeFilmKernel({ placeTargetTrack: 40 })
    const response = await runDubbed(kernel, plan)
    const result = response.result as DubbedResult
    expect(result.dubbed?.stage).toBe('verify')
    expect(result.dubbed?.audio).toBe(0)
    expect(result.dubbed?.audioExpected).toBe(2)
  })

  it('专用音轨上多出一个 clip → audio=0（数量必须一一对应）', async () => {
    const kernel = fakeFilmKernel({ extraClipOnDedicated: true })
    const response = await runDubbed(kernel, plan)
    const result = response.result as DubbedResult
    expect(result.dubbed?.stage).toBe('verify')
    expect(result.dubbed?.audio).toBe(0)
    expect(result.dubbed?.failures.join('\n')).toContain('专用音轨')
  })

  it('已有的原声音轨被改动 → 整条时间线不算建立成功', async () => {
    const kernel = fakeFilmKernel({ shiftExistingAudio: true })
    const response = await runDubbed(kernel, plan)
    const result = response.result as DubbedResult
    expect(result.dubbed?.stage).toBe('verify')
    expect(result.dubbed?.clips).toBe(0)
    expect(result.sequenceCreated).toBe(false)
    expect(result.dubbed?.failures.join('\n')).toContain('原声')
  })

  it('写命令前 activeSequence 已经不是本次新建的序列 → 中止，一段配音都不放', async () => {
    const kernel = fakeFilmKernel({ activeSequenceDrift: 'afterTracks' })
    const response = await runDubbed(kernel, plan)
    const result = response.result as DubbedResult
    expect(result.dubbed?.stage).toBe('sequence')
    expect(result.dubbed?.audio).toBe(0)
    expect(kernel.executed.some((entry) => entry.command === 'timeline.place')).toBe(false)
  })

  it('放第二段前 activeSequence 被切走 → 中止剩余配音，不写别的序列', async () => {
    const kernel = fakeFilmKernel({ activeSequenceDrift: 'beforeSecondPlace' })
    const response = await runDubbed(kernel, plan)
    const result = response.result as DubbedResult
    expect(result.dubbed?.stage).toBe('sequence')
    expect(kernel.executed.filter((entry) => entry.command === 'timeline.place')).toHaveLength(1)
    // 放进去并最终校验到的那一段是真事实：算 1 段；剩下的明确中止
    expect(result.dubbed?.audio).toBe(1)
    expect(result.dubbed?.audioExpected).toBe(2)
    expect(result.dubbed?.failures.join('\n')).toContain('活动序列')
  })
})

describe('生命周期：关闭工作台后一条命令都不再发', () => {
  const plan = { clips: [{ video: 0, audio: 1, label: '镜头1' }] }

  function lifecycleHarness(options: FakeKernelOptions) {
    const kernel = fakeFilmKernel(options)
    const messages: WireMessage[] = []
    let handle: ReturnType<typeof installFilmBridge> | null = null
    handle = installFilmBridge({
      win: window as Window & typeof globalThis,
      target: window,
      post: (message) => messages.push(message as WireMessage),
      getApi: () => kernel.api,
      readyPollMs: 10,
      exportWatchMs: 0,
    })
    return {
      kernel,
      messages,
      dispose: () => handle?.dispose(),
      run: () => call('import', { files: dubbedFiles(1, 1), plan }),
    }
  }

  it('最后一段 place 成功返回后关闭：不再发最终 inspect', async () => {
    // place resolve 之后（下一个微任务）才 dispose，正好卡在"继续校验"之前
    const harness = lifecycleHarness({
      onCommand: (command) => {
        if (command === 'timeline.place') queueMicrotask(() => harness.dispose())
      },
    })
    harness.run()
    await new Promise((resolve) => setTimeout(resolve, 80))
    const commands = harness.kernel.executed.map((entry) => entry.command)
    expect(commands.filter((name) => name === 'sequence.inspect')).toHaveLength(1)
    expect(harness.messages.some((message) => message.kind === 'response')).toBe(false)
  })

  it('最后一段 place 抛错后关闭：不再发任何检查命令', async () => {
    const harness = lifecycleHarness({
      placeThrows: true,
      onCommand: (command) => {
        if (command === 'timeline.place') queueMicrotask(() => harness.dispose())
      },
    })
    harness.run()
    await new Promise((resolve) => setTimeout(resolve, 80))
    const commands = harness.kernel.executed.map((entry) => entry.command)
    // 最后一条命令就是那次失败的 place：不再有 project.inspect / sequence.inspect
    expect(commands[commands.length - 1]).toBe('timeline.place')
    expect(commands.filter((name) => name === 'sequence.inspect')).toHaveLength(1)
    expect(harness.messages.some((message) => message.kind === 'response')).toBe(false)
  })
})

/**
 * 真实启动竞态（浏览器验收暴露）。
 *
 * 证据（固定内核 apps/filmcraft-web/src/lib.rs:168 vs :225）：`api::install()` 让
 * `window.filmcraft.commands()` **先存在**，而 `api::set_sender(tx)`（让控制请求真正有
 * 去处）要等 eframe 应用构造时才调用。这段窗口里任何 `commands()`/`execute` 都会 reject
 * `Error: FilmCraft is not running yet`。
 *
 * 旧导入路径没暴露这个窗口，是因为 `importFiles` 内部用 `on_ui()`（5ms 轮询）等 UI 线程
 * 真的跑起来；R11 的"预查命令"是第一条控制通道调用，正好踩在窗口里。
 * 因此：只对这条**内核自己声明的"还没跑起来"**做有界等待，别的失败照旧立即如实报告。
 */
describe('启动竞态：window.filmcraft 已在但引擎还没跑起来', () => {
  const plan = { clips: [{ video: 0, audio: 1, label: '镜头1' }] }

  it('commands() 先报 not running yet，引擎起来后照常完成带配音组装', async () => {
    const kernel = fakeFilmKernel()
    const realCommands = kernel.api.commands!
    let calls = 0
    kernel.api.commands = async () => {
      calls += 1
      if (calls <= 3) throw new Error('FilmCraft is not running yet')
      return realCommands()
    }
    const harness = makeHarness(kernel.api, { engineReadyPollMs: 5, engineReadyTimeoutMs: 2000 })
    const response = await waitForResponse(
      harness.messages,
      call('import', { files: dubbedFiles(1, 1), plan }),
    )
    harness.dispose()
    expect(response.ok).toBe(true)
    const result = response.result as DubbedResult
    expect(calls).toBeGreaterThanOrEqual(4)
    expect(result.sequenceCreated).toBe(true)
    expect(result.dubbed).toEqual({ clips: 1, audio: 1, audioExpected: 1, failures: [] })
  })

  it('内核一直没跑起来：有界等待之后如实报"内核还没启动完成"，且一个素材都不导入', async () => {
    const kernel = fakeFilmKernel()
    let imported = false
    kernel.api.importFiles = async (files) => {
      imported = true
      return { items: files.map((_, index) => 100 + index), errors: [] }
    }
    kernel.api.commands = async () => {
      throw new Error('FilmCraft is not running yet')
    }
    const harness = makeHarness(kernel.api, { engineReadyPollMs: 5, engineReadyTimeoutMs: 60 })
    const response = await waitForResponse(
      harness.messages,
      call('import', { files: dubbedFiles(1, 1), plan }),
    )
    harness.dispose()
    const result = response.result as DubbedResult
    expect(imported).toBe(false)
    // 启动停滞是独立阶段（不是"命令清单读不出来"），界面据此给"重新加载/切 WebGL2"
    expect(result.dubbed?.stage).toBe('engine')
    expect(result.dubbed?.failures.join('\n')).toContain('内核还没有启动完成')
    expect(result.nextStep).toContain('WebGL2')
    expect(result.nextStep).toContain('重新加载')
    expect(kernel.executed).toHaveLength(0)
  })

  it('别的 commands() 失败不等待也不重试（不是"没跑起来"就立刻如实报告）', async () => {
    const kernel = fakeFilmKernel()
    let calls = 0
    kernel.api.commands = async () => {
      calls += 1
      throw new Error('control channel closed')
    }
    const harness = makeHarness(kernel.api, { engineReadyPollMs: 5, engineReadyTimeoutMs: 2000 })
    const response = await waitForResponse(
      harness.messages,
      call('import', { files: dubbedFiles(1, 1), plan }),
    )
    harness.dispose()
    const result = response.result as DubbedResult
    expect(calls).toBe(1)
    expect(result.dubbed?.stage).toBe('commands')
    expect(result.dubbed?.failures.join('\n')).toContain('control channel closed')
  })
})

/* ------------------------------------------------------------------------------------------
 * R15：分镜成片「同时带入字幕」
 * ---------------------------------------------------------------------------------------- */

const CAPTION_COMMANDS = [
  'file.newSequence',
  'sequence.inspect',
  'project.inspect',
  'captions.newTrack',
  'captions.add',
  'captions.setTimes',
  'captions.setStyle',
  'captions.list',
]

type CaptionResult = MultiImportResult & {
  captions?: {
    segments: number
    segmentsExpected: number
    trackId: number | null
    stage?: string
    failures: string[]
  }
  dubbed?: {
    clips: number
    audio: number
    audioExpected: number
    stage?: string
    failures: string[]
  }
}

function captionFiles(videoCount: number) {
  return Array.from({ length: videoCount }, (_, index) => ({
    blob: new Blob([`v${index}`]),
    name: `${String(index + 1).padStart(2, '0')}_镜头.mp4`,
    type: 'video/mp4',
  }))
}

function captionPlan(...shots: string[][]) {
  return { clips: shots.map((segments, index) => ({ video: index, segments })) }
}

async function runCaptions(
  kernel: ReturnType<typeof fakeFilmKernel>,
  captions: unknown,
  files = captionFiles(2),
  extra: Record<string, unknown> = {},
) {
  const harness = makeHarness(kernel.api)
  const response = await waitForResponse(harness.messages, call('import', { files, captions, ...extra }))
  harness.dispose()
  return response
}

describe('分镜成片带字幕：真实字幕轨与帧均分', () => {
  it('只带字幕：建真实字幕轨、按镜头帧数均分、setTimes 用整数帧，不动音频命令', async () => {
    const kernel = fakeFilmKernel({
      rate: { num: 24, den: 1 },
      videoDurations: [5 * TPS, 5 * TPS],
      commands: CAPTION_COMMANDS,
    })
    const response = await runCaptions(
      kernel,
      captionPlan(['第一段。', '第二段。'], ['第三段。']),
    )
    expect(response.ok).toBe(true)
    const result = response.result as CaptionResult
    expect(result.sequenceCreated).toBe(true)
    expect(result.captions).toEqual({ segments: 3, segmentsExpected: 3, trackId: 77, failures: [] })
    // 没有配音计划：不建音轨、不放时间线 clip、也不要求配音已经生成
    const commands = kernel.executed.map((entry) => entry.command)
    expect(commands).not.toContain('sequence.addTracks')
    expect(commands).not.toContain('timeline.place')

    const track = kernel.executed.find((entry) => entry.command === 'captions.newTrack')!
    expect(track.params).toMatchObject({ format: 'Subtitle', name: '分镜字幕', language: 'zh' })

    const style = kernel.executed.find((entry) => entry.command === 'captions.setStyle')!
    expect(style.params).toMatchObject({ size: 54, align: 'center', anchor: 'bottom', margin: 0.08 })

    // 120 帧 / 2 段 = 60+60；第二镜 120 帧 / 1 段
    const adds = kernel.executed.filter((entry) => entry.command === 'captions.add')
    expect(adds.map((entry) => (entry.params as { text: string }).text)).toEqual([
      '第一段。',
      '第二段。',
      '第三段。',
    ])
    const times = kernel.executed.filter((entry) => entry.command === 'captions.setTimes')
    expect(times.map((entry) => entry.params)).toEqual([
      { caption: expect.any(Number), startFrame: 0, endFrame: 60 },
      { caption: expect.any(Number), startFrame: 60, endFrame: 120 },
      { caption: expect.any(Number), startFrame: 120, endFrame: 240 },
    ])
    for (const entry of times) {
      const params = entry.params as { startFrame: number; endFrame: number }
      expect(Number.isSafeInteger(params.startFrame)).toBe(true)
      expect(Number.isSafeInteger(params.endFrame)).toBe(true)
    }
    // captions.add 也用帧号，绝不用字符串 tick
    for (const entry of adds) {
      const params = entry.params as { frame: number }
      expect(typeof params.frame).toBe('number')
      expect(Number.isSafeInteger(params.frame)).toBe(true)
    }
    expect(kernel.captionTracks[0]!.captions.map((caption) => caption.text)).toEqual([
      '第一段。',
      '第二段。',
      '第三段。',
    ])
  })

  it('字幕 + 配音：两个计划一起成立，各自按真实返回核对', async () => {
    const kernel = fakeFilmKernel({
      rate: { num: 24, den: 1 },
      videoDurations: [5 * TPS, 5 * TPS],
      audioDurations: [3 * TPS],
      commands: [...CAPTION_COMMANDS, 'sequence.addTracks', 'timeline.place'],
    })
    const harness = makeHarness(kernel.api)
    const response = await waitForResponse(
      harness.messages,
      call('import', {
        files: dubbedFiles(2, 1),
        plan: { clips: [{ video: 0, audio: 2, label: '镜头1' }, { video: 1, label: '镜头2' }] },
        captions: captionPlan(['一。'], ['二。']),
      }),
    )
    harness.dispose()
    const result = response.result as CaptionResult
    expect(result.sequenceCreated).toBe(true)
    expect(result.dubbed?.clips).toBe(2)
    expect(result.dubbed?.audio).toBe(1)
    expect(result.captions).toEqual({ segments: 2, segmentsExpected: 2, trackId: 77, failures: [] })
    const commands = kernel.executed.map((entry) => entry.command)
    expect(commands).toContain('timeline.place')
    expect(commands).toContain('captions.newTrack')
  })

  it('镜头帧数不足以每段一帧：明确失败，一段都不写（也不静默删段）', async () => {
    const oneFrame = TPS / 24
    const kernel = fakeFilmKernel({
      rate: { num: 24, den: 1 },
      videoDurations: [oneFrame, 5 * TPS],
      commands: CAPTION_COMMANDS,
    })
    const response = await runCaptions(kernel, captionPlan(['一。', '二。'], ['三。']))
    const result = response.result as CaptionResult
    expect(result.sequenceCreated).toBe(true)
    expect(result.captions?.stage).toBe('plan')
    expect(result.captions?.segments).toBe(0)
    expect(result.captions?.segmentsExpected).toBe(3)
    expect(result.captions?.failures.join('\n')).toContain('帧')
    expect(kernel.executed.some((entry) => entry.command === 'captions.newTrack')).toBe(false)
  })

  it('命令清单缺 captions.*：整批不导入，如实报缺哪条', async () => {
    const kernel = fakeFilmKernel({ commands: ['file.newSequence', 'sequence.inspect', 'project.inspect'] })
    const response = await runCaptions(kernel, captionPlan(['一。'], ['二。']))
    const result = response.result as CaptionResult
    expect(result.sequenceCreated).toBe(false)
    expect(result.captions?.stage).toBe('commands')
    expect(result.captions?.failures.join('\n')).toContain('captions.newTrack')
    expect(kernel.executed).toHaveLength(0)
  })

  it('captions.list 少一段：部分成功如实报（不报全部成功、也不固定报 0）', async () => {
    const kernel = fakeFilmKernel({
      rate: { num: 24, den: 1 },
      videoDurations: [5 * TPS, 5 * TPS],
      commands: CAPTION_COMMANDS,
      captionListDrift: true,
    })
    const response = await runCaptions(kernel, captionPlan(['一。', '二。'], ['三。']))
    const result = response.result as CaptionResult
    expect(result.sequenceCreated).toBe(true)
    expect(result.captions?.segmentsExpected).toBe(3)
    expect(result.captions?.segments).toBe(2)
    expect(result.captions?.stage).toBe('verify')
    expect(result.captions?.failures.length).toBeGreaterThan(0)
  })

  it('读字幕列表时活动序列被切走：不按这份列表宣告成功', async () => {
    const kernel = fakeFilmKernel({
      rate: { num: 24, den: 1 },
      videoDurations: [5 * TPS, 5 * TPS],
      commands: CAPTION_COMMANDS,
      captionActiveDrift: 'duringList',
    })
    const response = await runCaptions(kernel, captionPlan(['一。', '二。'], ['三。']))
    const result = response.result as CaptionResult
    expect(result.captions?.segments).toBe(0)
    expect(result.captions?.failures.join('\n')).toContain('活动序列')
  })

  it('首段 add 成功但 setTimes 失败：后面成功的段仍按真实 id 算数，孤儿段如实计入', async () => {
    const kernel = fakeFilmKernel({
      rate: { num: 24, den: 1 },
      videoDurations: [5 * TPS, 5 * TPS],
      commands: CAPTION_COMMANDS,
      captionSetTimesFailsOn: 1,
    })
    const response = await runCaptions(kernel, captionPlan(['一。', '二。'], ['三。']))
    const result = response.result as CaptionResult
    expect(result.captions?.segmentsExpected).toBe(3)
    // 第 1 段调时失败（留在轨上但没写进预期），后 2 段按真实 id 对上
    expect(result.captions?.segments).toBe(2)
    expect(result.captions?.stage).toBe('add')
    expect(result.captions?.failures.join('\n')).toContain('残留')
  })

  it('字幕写入途中活动序列被切走：下一条写命令不再发出', async () => {
    const kernel = fakeFilmKernel({
      rate: { num: 24, den: 1 },
      videoDurations: [5 * TPS, 5 * TPS],
      commands: CAPTION_COMMANDS,
      captionActiveDrift: 'afterFirstCaption',
    })
    const response = await runCaptions(kernel, captionPlan(['一。', '二。'], ['三。']))
    const result = response.result as CaptionResult
    expect(result.captions?.segments).toBe(0)
    expect(result.captions?.failures.join('\n')).toContain('活动序列')
    const adds = kernel.executed.filter((entry) => entry.command === 'captions.add')
    const times = kernel.executed.filter((entry) => entry.command === 'captions.setTimes')
    expect(adds).toHaveLength(1)
    // 放完第一段就切走了：调时间前必须被拦下，一条 setTimes 都不发
    expect(times).toHaveLength(0)
  })

  it('竖屏/方形：W/w 的保守宽度上界与中文都算进安全字号（不裁字）', async () => {
    for (const [size, expected] of [
      [{ width: 1080, height: 1920 }, 34],
      [{ width: 1080, height: 1080 }, 54],
    ] as const) {
      const kernel = fakeFilmKernel({
        rate: { num: 24, den: 1 },
        videoDurations: [5 * TPS],
        commands: CAPTION_COMMANDS,
        sequenceSize: size,
      })
      const response = await runCaptions(kernel, captionPlan(['W'.repeat(16)]), captionFiles(1))
      const result = response.result as CaptionResult
      expect(result.captions?.failures).toEqual([])
      const style = kernel.executed.find((entry) => entry.command === 'captions.setStyle')!
      expect((style.params as { size: number }).size).toBe(expected)
    }

    // 16 个小写 w（同样按 1.05em 上界）与 16 个汉字（1em）
    for (const [text, expected] of [
      ['w'.repeat(16), 34],
      ['字'.repeat(16), 36],
    ] as const) {
      const kernel = fakeFilmKernel({
        rate: { num: 24, den: 1 },
        videoDurations: [5 * TPS],
        commands: CAPTION_COMMANDS,
        sequenceSize: { width: 1080, height: 1920 },
      })
      await runCaptions(kernel, captionPlan([text]), captionFiles(1))
      const style = kernel.executed.find((entry) => entry.command === 'captions.setStyle')!
      expect((style.params as { size: number }).size).toBe(expected)
    }
  })

  it('极窄画幅无法给出 ≥12px 的安全字号：明确失败，不硬压字号', async () => {
    const kernel = fakeFilmKernel({
      rate: { num: 24, den: 1 },
      videoDurations: [5 * TPS],
      commands: CAPTION_COMMANDS,
      sequenceSize: { width: 120, height: 640 },
    })
    const response = await runCaptions(kernel, captionPlan(['字'.repeat(16)]), captionFiles(1))
    const result = response.result as CaptionResult
    expect(result.captions?.stage).toBe('plan')
    expect(result.captions?.segments).toBe(0)
    expect(result.captions?.failures.join('\n')).toContain('放不下')
    expect(kernel.executed.some((entry) => entry.command === 'captions.add')).toBe(false)
  })

  it('不合法的字幕计划（顺序/段长/行宽/镜头数）直接拒绝，不导入任何素材', async () => {
    const cases: Array<{ plan: unknown; needle: string }> = [
      {
        plan: { clips: [{ video: 1, segments: ['一。'] }, { video: 0, segments: ['二。'] }] },
        needle: '镜头顺序',
      },
      {
        plan: { clips: [{ video: 0, segments: ['字'.repeat(33)] }, { video: 1, segments: ['二。'] }] },
        needle: '码点',
      },
      {
        plan: { clips: [{ video: 0, segments: ['字'.repeat(17)] }, { video: 1, segments: ['二。'] }] },
        needle: '每行',
      },
      { plan: { clips: [{ video: 0, segments: [] }, { video: 1, segments: [] }] }, needle: '一段文本都没有' },
      { plan: { clips: [{ video: 0, segments: ['一。'] }] }, needle: '对不上' },
    ]
    for (const item of cases) {
      const kernel = fakeFilmKernel({ commands: CAPTION_COMMANDS })
      const harness = makeHarness(kernel.api)
      const response = await waitForResponse(
        harness.messages,
        call('import', { files: captionFiles(2), captions: item.plan }),
      )
      harness.dispose()
      expect(response.ok).toBe(false)
      expect(response.error?.message ?? '').toContain(item.needle)
      expect(kernel.executed).toHaveLength(0)
    }
  })

  it('只带字幕但素材里混了音频：整批拒绝，不导入', async () => {
    const kernel = fakeFilmKernel({ commands: CAPTION_COMMANDS })
    const response = await runCaptions(kernel, captionPlan(['一。']), dubbedFiles(1, 1))
    const result = response.result as CaptionResult
    expect(result.accepted).toBe(0)
    expect(result.captions?.failures.join('\n')).toContain('都是视频')
    expect(kernel.executed).toHaveLength(0)
  })

  it('导出：burnCaptions 是显式布尔，旧调用方不传就是 false', async () => {
    const kernel = fakeFilmKernel({ commands: ['file.exportMedia'] })
    kernel.api.execute = async (command, params) => {
      kernel.executed.push({ command, params })
      if (command === 'file.exportMedia') return { job: 1 }
      throw new Error(`unexpected ${command}`)
    }
    kernel.api.files = async () => [{ path: '/exports/a.mp4', size: 4 }]
    kernel.api.readFile = async () => new Uint8Array([1, 2, 3, 4])

    const legacy = makeHarness(kernel.api, { exportWatchMs: 0 })
    await waitForResponse(legacy.messages, call('export', { format: 'h264' }))
    legacy.dispose()
    const legacyCall = kernel.executed.find((entry) => entry.command === 'file.exportMedia')!
    expect(legacyCall.params).toMatchObject({ format: 'h264', burnCaptions: false })

    const burning = makeHarness(kernel.api, { exportWatchMs: 0 })
    await waitForResponse(burning.messages, call('export', { format: 'h264', burnCaptions: true }))
    burning.dispose()
    const burningCall = kernel.executed.filter((entry) => entry.command === 'file.exportMedia').at(-1)!
    expect(burningCall.params).toMatchObject({ format: 'h264', burnCaptions: true })
  })
})
