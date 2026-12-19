import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  getDefaultModelStore,
  MAX_STORED_MODELS,
  openIndexedDbModelStore,
  type StoredModelRecord,
} from '../modelStore'

type FakeRequest = {
  result?: unknown
  error?: DOMException | null
  onsuccess?: () => void
  onerror?: () => void
  onupgradeneeded?: () => void
}

function record(): StoredModelRecord {
  return {
    modelId: 'model-1',
    fileName: 'triangle.obj',
    format: 'obj',
    files: [
      {
        name: 'triangle.obj',
        type: 'text/plain',
        lastModified: 7,
        blob: new Blob(['o triangle\n']),
      },
    ],
  }
}

function cloneRecord(value: StoredModelRecord): StoredModelRecord {
  return { ...value, files: value.files.map((file) => ({ ...file })) }
}

/** 落库的记录会带上写入时刻；其余字段必须原样。 */
function asStored(value: StoredModelRecord): StoredModelRecord {
  return { ...value, savedAt: expect.any(Number) as unknown as number }
}

class FakeIndexedDB {
  readonly records = new Map<string, StoredModelRecord>()
  /** 置为真时下一次 put 以 QuotaExceededError 失败（事务中止） */
  failNextPut = false

  open(): FakeRequest {
    const request: FakeRequest = {}
    queueMicrotask(() => {
      const database = {
        createObjectStore() {},
        transaction: () => {
          const transaction = {
            oncomplete: null as null | (() => void),
            onerror: null as null | (() => void),
            onabort: null as null | (() => void),
            error: null as DOMException | null,
            objectStore: () => ({
              put: (value: StoredModelRecord) => {
                if (this.failNextPut) {
                  this.failNextPut = false
                  queueMicrotask(() => {
                    transaction.error = new DOMException('quota', 'QuotaExceededError')
                    transaction.onabort?.()
                  })
                  return
                }
                this.records.set(value.modelId, cloneRecord(value))
                queueMicrotask(() => transaction.oncomplete?.())
              },
              getAll: () => {
                const getRequest: FakeRequest = {}
                queueMicrotask(() => {
                  getRequest.result = [...this.records.values()]
                  getRequest.onsuccess?.()
                  // 真 IndexedDB 在没有后续请求时会自动完成事务
                  queueMicrotask(() => transaction.oncomplete?.())
                })
                return getRequest
              },
              get: (modelId: string) => {
                const getRequest: FakeRequest = {}
                queueMicrotask(() => {
                  getRequest.result = this.records.get(modelId)
                  getRequest.onsuccess?.()
                })
                return getRequest
              },
              delete: (modelId: string) => {
                this.records.delete(modelId)
                queueMicrotask(() => transaction.oncomplete?.())
              },
            }),
          }
          return transaction
        },
        close() {},
      }
      request.result = database
      request.onupgradeneeded?.()
      request.onsuccess?.()
    })
    return request
  }
}

describe('IndexedDB 模型源文件存储', () => {
  it('通过 IndexedDB open/put/get 跨实例恢复完整源文件集合', async () => {
    const indexedDB = new FakeIndexedDB()
    const first = await openIndexedDbModelStore({ indexedDB: indexedDB as unknown as IDBFactory })
    await first.save(record())
    first.close()
    const reopened = await openIndexedDbModelStore({ indexedDB: indexedDB as unknown as IDBFactory })

    const restored = await reopened.get('model-1')
    expect(restored).toEqual(asStored(record()))
    expect(restored).not.toBe(record())
    expect(reopened.capability).toMatchObject({ mode: 'indexedDB', persistent: true })
    reopened.close()
  })

  it('IndexedDB 不存在时明确返回会话能力并支持当前会话往返', async () => {
    const store = await openIndexedDbModelStore({ indexedDB: null })
    expect(store.capability).toMatchObject({ mode: 'session', persistent: false })
    expect(store.capability.reason).toContain('IndexedDB')

    await store.save(record())
    expect(await store.get('model-1')).toEqual(record())
    expect(store.capability.persistent).toBe(false)
  })

  it('IndexedDB 打开被拒绝时保留真实原因并降级到会话', async () => {
    const indexedDB = {
      open() {
        const request: FakeRequest = {}
        queueMicrotask(() => {
          request.error = new DOMException('permission denied', 'SecurityError')
          request.onerror?.()
        })
        return request
      },
    }
    const store = await openIndexedDbModelStore({ indexedDB: indexedDB as unknown as IDBFactory })

    expect(store.capability).toMatchObject({ mode: 'session', persistent: false })
    expect(store.capability.reason).toContain('permission denied')
    await store.save(record())
    expect(await store.get('model-1')).toEqual(record())
  })
})

function named(modelId: string, fileName = `${modelId}.obj`): StoredModelRecord {
  return { ...record(), modelId, fileName }
}

describe('降级、淘汰与默认工厂（审查 I3 / I4 / M8）', () => {
  it('一次写入失败降级后，之前会话里已落库的模型仍然读得到', async () => {
    const indexedDB = new FakeIndexedDB()
    // 上一次会话：model-1 已落库
    const first = await openIndexedDbModelStore({ indexedDB: indexedDB as unknown as IDBFactory })
    await first.save(named('model-1'))
    first.close()

    // 这一次会话：再导入一个超出配额的模型，写入失败，存储降级为会话
    const store = await openIndexedDbModelStore({ indexedDB: indexedDB as unknown as IDBFactory })
    indexedDB.failNextPut = true
    await store.save(named('model-2'))
    expect(store.capability).toMatchObject({ mode: 'session', persistent: false })

    // 旧实现降级后只查内存兜底（里面只有这次的 model-2）：上次落库的 model-1 整个会话都"找不到"
    expect(await store.get('model-1')).toEqual(asStored(named('model-1')))
    expect((await store.get('model-2'))?.modelId).toBe('model-2')
    expect(await store.get('never-saved')).toBeUndefined()
    store.close()
  })

  it('记录数超过上限时淘汰最早导入的，最近的保留', async () => {
    const indexedDB = new FakeIndexedDB()
    const store = await openIndexedDbModelStore({ indexedDB: indexedDB as unknown as IDBFactory })
    let now = 1_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 1))
    try {
      for (let index = 0; index < MAX_STORED_MODELS + 5; index += 1) {
        await store.save(named(`model-${String(index).padStart(2, '0')}`))
      }
    } finally {
      clock.mockRestore()
    }

    expect(MAX_STORED_MODELS).toBeGreaterThanOrEqual(10)
    // 淘汰发生在 IndexedDB 上：最早导入的 5 个已删，其余保留
    expect(indexedDB.records.size).toBe(MAX_STORED_MODELS)
    expect(indexedDB.records.has('model-00')).toBe(false)
    expect(indexedDB.records.has('model-04')).toBe(false)
    const newestId = `model-${String(MAX_STORED_MODELS + 4).padStart(2, '0')}`
    expect(indexedDB.records.get(newestId)?.savedAt).toBeTypeOf('number')
    // 内存兜底也必须淘汰，否则恢复成功后仍会带着 persistent:true，误称刷新后可恢复
    expect(await store.get('model-00')).toBeUndefined()
    expect(await store.get(newestId)).toEqual(asStored(named(newestId)))
    store.close()
  })

  it('连续读取被淘汰与仍持久化模型时结果和能力不串扰', async () => {
    const indexedDB = new FakeIndexedDB()
    const store = await openIndexedDbModelStore({
      indexedDB: indexedDB as unknown as IDBFactory,
      maxRecords: 2,
    })
    let now = 1_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 1))
    try {
      await store.save(named('evicted'))
      await store.save(named('retained'))
      await store.save(named('newest'))
    } finally {
      clock.mockRestore()
    }

    expect(indexedDB.records.has('evicted')).toBe(false)
    expect(await store.get('evicted')).toBeUndefined()
    expect(store.capability).toMatchObject({ mode: 'indexedDB', persistent: true })
    expect(await store.get('newest')).toEqual(asStored(named('newest')))
    expect(store.capability).toMatchObject({ mode: 'indexedDB', persistent: true })
    expect(await store.get('evicted')).toBeUndefined()
    expect(await store.get('retained')).toEqual(asStored(named('retained')))
    expect(store.capability).toMatchObject({ mode: 'indexedDB', persistent: true })
    store.close()
  })

  it('默认存储工厂不会把一次失败永久缓存', async () => {
    vi.resetModules()
    const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
    let throws = true
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      get() {
        if (throws) {
          throws = false
          throw new Error('SecurityError: The operation is insecure.')
        }
        return undefined
      },
    })
    try {
      const fresh = await import('../modelStore')
      const store = await fresh.getDefaultModelStore()
      // 旧实现把 rejected Promise 缓存下来：这一次会话里再也拿不到可用的存储
      expect(store.capability).toMatchObject({ mode: 'session', persistent: false })
      expect(store.capability.reason).toContain('SecurityError')
      expect(await fresh.getDefaultModelStore()).toBe(store)
    } finally {
      if (original) Object.defineProperty(globalThis, 'indexedDB', original)
      else delete (globalThis as { indexedDB?: unknown }).indexedDB
    }
  })
})
