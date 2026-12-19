import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  MAX_MESSAGE_CHARS,
  MAX_TRANSCRIPT_MESSAGES,
  createMemoryKv,
  createTranscriptStore,
  openStore,
  type TranscriptKv,
  type TranscriptMessage,
} from './agentTranscripts'

/**
 * 假后端：用 Map 实现 `{ get, set, del }` 的同一份契约，替掉真的 IndexedDB。
 * 这样「写入 → 重建存储层 → 读回」这条链能在 jsdom 里被真实断言，
 * 而不是只验证「没 indexedDB 时的内存分支」。
 */
interface FakeKv extends TranscriptKv {
  readonly records: Map<string, string>
  writes: number
}

function fakeKv(seed: Record<string, string> = {}): FakeKv {
  const records = new Map<string, string>(Object.entries(seed))
  const kv: FakeKv = {
    mode: 'memory',
    records,
    writes: 0,
    async get(key) {
      return records.get(key)
    },
    async set(key, value) {
      kv.writes += 1
      records.set(key, value)
    },
    async del(key) {
      kv.writes += 1
      records.delete(key)
    },
  }
  return kv
}

const msg = (content: string, role: 'user' | 'assistant' = 'user'): TranscriptMessage => ({ role, content })

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('没有 IndexedDB 时降级成内存', () => {
  it('jsdom 里没有 indexedDB：openStore 直接返回内存实现，读写都留在内存', async () => {
    vi.stubGlobal('indexedDB', undefined)
    const kv = openStore()
    expect(kv.mode).toBe('memory')
    await kv.set('canvas-a', 'payload')
    expect(await kv.get('canvas-a')).toBe('payload')
    await kv.del('canvas-a')
    expect(await kv.get('canvas-a')).toBeUndefined()
  })

  it('IndexedDB 打开失败也只降级：get/set 不抛，且写进内存副本后还能读回来', async () => {
    // 只实现 open() 就失败：真实浏览器里对应「被策略拒绝 / 数据库损坏 / 被别的标签页卡住」
    const broken = {
      open: () => {
        const request: { onerror?: () => void } = {}
        queueMicrotask(() => request.onerror?.())
        return request
      },
    } as unknown as IDBFactory
    vi.stubGlobal('indexedDB', broken)

    const kv = openStore()
    await expect(kv.get('k')).resolves.toBeUndefined()
    await expect(kv.set('k', 'v')).resolves.toBeUndefined()
    expect(kv.mode).toBe('memory')
    // 降级之后写入仍然留在本次会话可读的位置
    await expect(kv.get('k')).resolves.toBe('v')
  })

  it('createMemoryKv 的单例互不影响', async () => {
    const left = createMemoryKv()
    const right = createMemoryKv()
    await left.set('k', 'v')
    expect(await right.get('k')).toBeUndefined()
  })
})

describe('按画布持久化（注入假后端）', () => {
  it('写入落盘后重建存储层还能读回', async () => {
    const kv = fakeKv()
    const first = createTranscriptStore<TranscriptMessage>({ backend: kv })
    first.write('canvas-a', [msg('你好'), msg('收到', 'assistant')])
    await first.flush()
    expect(kv.writes).toBe(1)

    // 模拟「刷新页面 / 重启客户端」：新实例、同一份底层记录
    const second = createTranscriptStore<TranscriptMessage>({ backend: kv })
    expect(second.read('canvas-a')).toEqual([])
    await second.hydrate('canvas-a')
    expect(second.read('canvas-a')).toEqual([msg('你好'), msg('收到', 'assistant')])
  })

  it('不同画布各存各的，清空只清当前画布并删掉它的记录', async () => {
    const kv = fakeKv()
    const store = createTranscriptStore<TranscriptMessage>({ backend: kv })
    store.write('canvas-a', [msg('A 的提问')])
    store.write('canvas-b', [msg('B 的提问')])
    await store.flush()

    store.clear('canvas-a')
    expect(store.read('canvas-a')).toEqual([])
    expect(store.read('canvas-b').map((m) => m.content)).toEqual(['B 的提问'])
    await store.flush()
    expect(kv.records.has('canvas-a')).toBe(false)
    expect(kv.records.has('canvas-b')).toBe(true)
  })

  it('函数式更新拿到上一条快照，落盘的是最终结果', async () => {
    const kv = fakeKv()
    const store = createTranscriptStore<TranscriptMessage>({ backend: kv })
    store.write('k', [msg('一')])
    store.write('k', (prev) => [...prev, msg('二', 'assistant')])
    await store.flush()

    const revived = createTranscriptStore<TranscriptMessage>({ backend: kv })
    await revived.hydrate('k')
    expect(revived.read('k').map((m) => m.content)).toEqual(['一', '二'])
  })

  it('清空后再恢复不会把旧记录捞回来', async () => {
    const kv = fakeKv({ k: JSON.stringify([msg('旧历史')]) })
    const store = createTranscriptStore<TranscriptMessage>({ backend: kv })
    store.write('k', [msg('新的一条')])
    store.clear('k')
    await store.flush()
    await store.hydrate('k')
    expect(store.read('k')).toEqual([])
  })
})

describe('容量上限', () => {
  it(`超过 ${MAX_TRANSCRIPT_MESSAGES} 条按时间丢最旧，内存与磁盘副本都只留最新的`, async () => {
    const kv = fakeKv()
    const store = createTranscriptStore<TranscriptMessage>({ backend: kv })
    store.write('k', Array.from({ length: MAX_TRANSCRIPT_MESSAGES + 5 }, (_, i) => msg(`m${i}`)))

    const live = store.read('k')
    expect(live).toHaveLength(MAX_TRANSCRIPT_MESSAGES)
    expect(live[0].content).toBe('m5')
    expect(live[live.length - 1].content).toBe(`m${MAX_TRANSCRIPT_MESSAGES + 4}`)

    await store.flush()
    const revived = createTranscriptStore<TranscriptMessage>({ backend: kv })
    await revived.hydrate('k')
    const restored = revived.read('k')
    expect(restored).toHaveLength(MAX_TRANSCRIPT_MESSAGES)
    expect(restored[0].content).toBe('m5')
  })

  it('上限可注入（测试可调小，不用造 200 条）', () => {
    const store = createTranscriptStore<TranscriptMessage>({ backend: fakeKv(), maxMessages: 3 })
    store.write('k', [msg('1'), msg('2'), msg('3'), msg('4')])
    expect(store.read('k').map((m) => m.content)).toEqual(['2', '3', '4'])
  })

  it('单条超长：内存留全文，磁盘副本截断并注明被截断', async () => {
    const kv = fakeKv()
    const store = createTranscriptStore<TranscriptMessage>({ backend: kv })
    const long = 'x'.repeat(MAX_MESSAGE_CHARS + 500)
    store.write('k', [msg(long, 'assistant')])

    // 渲染用的那份一条不许变（截断只发生在恢复副本上）
    expect(store.read('k')[0].content).toHaveLength(long.length)

    await store.flush()
    const revived = createTranscriptStore<TranscriptMessage>({ backend: kv })
    await revived.hydrate('k')
    const restored = revived.read('k')[0].content
    expect(restored.length).toBeLessThan(long.length)
    expect(restored.startsWith('x'.repeat(MAX_MESSAGE_CHARS))).toBe(true)
    expect(restored).toContain(`前 ${MAX_MESSAGE_CHARS} 字`)
  })
})

describe('存储异常必须吞掉', () => {
  it('后端每个方法都抛错时：write 不抛、flush 正常 resolve、内存里的对话照常可用', async () => {
    const boom = (): never => {
      throw new Error('存储炸了')
    }
    const broken: TranscriptKv = {
      mode: 'memory',
      get: async () => boom(),
      set: async () => boom(),
      del: async () => boom(),
    }
    const store = createTranscriptStore<TranscriptMessage>({ backend: broken })

    expect(() => store.write('k', [msg('还在吗')])).not.toThrow()
    await expect(store.flush()).resolves.toBeUndefined()
    expect(store.read('k').map((m) => m.content)).toEqual(['还在吗'])

    // 读盘失败也只当没有历史副本
    await expect(store.hydrate('另一画布')).resolves.toBeUndefined()
    expect(store.read('另一画布')).toEqual([])

    // 之后的对话继续正常
    store.write('k', (prev) => [...prev, msg('还在', 'assistant')])
    expect(store.read('k')).toHaveLength(2)
    await expect(store.flush()).resolves.toBeUndefined()
  })

  it('磁盘上存的是坏 JSON 时按空历史处理，不抛也不清空内存', async () => {
    const kv = fakeKv({ k: '{不是数组' })
    const store = createTranscriptStore<TranscriptMessage>({ backend: kv })
    store.write('k', [msg('本地的一条')])
    await store.hydrate('k')
    expect(store.read('k').map((m) => m.content)).toEqual(['本地的一条'])
  })
})

describe('订阅与恢复时机', () => {
  it('write / clear / 真恢复出历史都会通知，快照没变时不通知，退订后不再通知', async () => {
    const kv = fakeKv({ restored: JSON.stringify([msg('历史的')]) })
    const store = createTranscriptStore<TranscriptMessage>({ backend: kv })
    let calls = 0
    const off = store.subscribe(() => {
      calls += 1
    })

    store.write('k', [msg('新的')])
    expect(calls).toBe(1)
    store.clear('k')
    expect(calls).toBe(2)
    // 真的从磁盘恢复出历史 → 订阅方要重渲染
    await store.hydrate('restored')
    expect(calls).toBe(3)
    // 没有历史副本 → 快照还是同一个空数组，不通知（否则每次挂载都白重渲染一次）
    await store.hydrate('empty')
    expect(calls).toBe(3)

    off()
    store.write('k', [msg('退订后')])
    expect(calls).toBe(3)
  })

  it('同一画布只读一次盘', async () => {
    const kv = fakeKv({ k: JSON.stringify([msg('历史的')]) })
    const store = createTranscriptStore<TranscriptMessage>({ backend: kv })
    await store.hydrate('k')
    await store.hydrate('k')
    expect(store.read('k').map((m) => m.content)).toEqual(['历史的'])
  })

  it('迟到的磁盘副本不会覆盖本会话已经写入的消息', async () => {
    let release: (value: string | undefined) => void = () => {}
    const slow: TranscriptKv = {
      mode: 'memory',
      get: () => new Promise<string | undefined>((resolve) => {
        release = resolve
      }),
      set: async () => {},
      del: async () => {},
    }
    const store = createTranscriptStore<TranscriptMessage>({ backend: slow })

    const hydrating = store.hydrate('canvas-a')
    // 恢复还没回来，用户已经发了一条
    store.write('canvas-a', [msg('刚发的')])
    release(JSON.stringify([msg('旧历史')]))
    await hydrating

    expect(store.read('canvas-a').map((m) => m.content)).toEqual(['刚发的'])
  })
})
