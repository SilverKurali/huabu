export type ModelFormat = 'glb' | 'gltf' | 'obj' | 'fbx' | 'stl' | 'ply' | 'dae'

export interface StoredModelFile {
  name: string
  type: string
  lastModified: number
  relativePath?: string
  blob: Blob
}

export interface StoredModelRecord {
  modelId: string
  fileName: string
  format: ModelFormat
  files: StoredModelFile[]
  /** 写入时刻（毫秒）。淘汰按它从旧到新；早期记录没有这个字段，按最旧处理。 */
  savedAt?: number
}

export type ModelPersistenceCapability =
  | { mode: 'indexedDB'; persistent: true; reason: '' }
  | { mode: 'session'; persistent: false; reason: string }

export interface ModelStore {
  readonly capability: ModelPersistenceCapability
  save(record: StoredModelRecord): Promise<void>
  get(modelId: string): Promise<StoredModelRecord | undefined>
  close(): void
}

export interface IndexedDbModelStoreOptions {
  indexedDB?: IDBFactory | null
  dbName?: string
  /** 测试可调小上限 */
  maxRecords?: number
}

const DEFAULT_DB_NAME = 'huabu-director3d-models'
const STORE_NAME = 'sources'

/**
 * 最多保留多少个模型源文件。
 *
 * 每次导入都会生成新的 modelId 和新记录（同一个文件重复导入也一样），没有任何回收的话
 * 记录只增不减，最终把配额占满、让后面所有导入都写不进去。超过上限时淘汰**最早导入**的；
 * 被淘汰的模型如果还被某张画布引用，打开时会得到明确的「找不到已保存的模型」，重新导入即可。
 */
export const MAX_STORED_MODELS = 20

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sessionCapability(reason: string): ModelPersistenceCapability {
  return { mode: 'session', persistent: false, reason }
}

function unavailableReason(error?: unknown): string {
  const suffix = error === undefined ? '' : `：${describeError(error)}`
  return `IndexedDB 不可用，模型仅保留在当前会话${suffix}`
}

function cloneRecord(record: StoredModelRecord): StoredModelRecord {
  return {
    ...record,
    files: record.files.map((file) => ({ ...file })),
  }
}

function memoryStore(
  capability: ModelPersistenceCapability,
  maxRecords = MAX_STORED_MODELS,
): ModelStore {
  const records = new Map<string, StoredModelRecord>()
  return {
    capability,
    async save(record) {
      records.set(record.modelId, cloneRecord(record))
      const evicted = [...records.values()]
        .sort((left, right) => (left.savedAt ?? 0) - (right.savedAt ?? 0))
        .slice(0, Math.max(0, records.size - maxRecords))
      for (const record of evicted) records.delete(record.modelId)
    },
    async get(modelId) {
      const record = records.get(modelId)
      return record ? cloneRecord(record) : undefined
    },
    close() {},
  }
}

function openDatabase(indexedDB: IDBFactory, dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME, { keyPath: 'modelId' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 打开失败'))
  })
}

function settle(transaction: IDBTransaction, action: (store: IDBObjectStore) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB 写入失败'))
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB 写入已中止'))
    action(transaction.objectStore(STORE_NAME))
  })
}

function writeRecord(database: IDBDatabase, record: StoredModelRecord): Promise<void> {
  return settle(database.transaction(STORE_NAME, 'readwrite'), (store) => {
    store.put(record)
  })
}

/** 只保留最近导入的 `keep` 条记录，其余（最早的）删掉。同一个读写事务里完成。 */
function pruneRecords(database: IDBDatabase, keep: number): Promise<void> {
  return settle(database.transaction(STORE_NAME, 'readwrite'), (store) => {
    const request = store.getAll()
    request.onsuccess = () => {
      const records = (request.result as StoredModelRecord[])
        .sort((left, right) => (left.savedAt ?? 0) - (right.savedAt ?? 0))
      for (const record of records.slice(0, Math.max(0, records.length - keep))) {
        store.delete(record.modelId)
      }
    }
  })
}

function readRecord(database: IDBDatabase, modelId: string): Promise<StoredModelRecord | undefined> {
  return new Promise((resolve, reject) => {
    const request = database.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(modelId)
    request.onsuccess = () => resolve(request.result as StoredModelRecord | undefined)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 读取失败'))
  })
}

export async function openIndexedDbModelStore(
  options: IndexedDbModelStoreOptions = {},
): Promise<ModelStore> {
  const indexedDB = options.indexedDB === undefined ? globalThis.indexedDB : options.indexedDB
  if (!indexedDB) return memoryStore(sessionCapability(unavailableReason()))

  let database: IDBDatabase
  try {
    database = await openDatabase(indexedDB, options.dbName ?? DEFAULT_DB_NAME)
  } catch (error) {
    return memoryStore(sessionCapability(unavailableReason(error)))
  }
  const maxRecords = options.maxRecords ?? MAX_STORED_MODELS

  let capability: ModelPersistenceCapability = { mode: 'indexedDB', persistent: true, reason: '' }
  const fallback = memoryStore(sessionCapability(unavailableReason()), maxRecords)
  const degrade = (error: unknown): void => {
    capability = sessionCapability(unavailableReason(error))
  }
  return {
    get capability() {
      return capability
    },
    async save(record) {
      const stamped = { ...record, savedAt: Date.now() }
      try {
        await writeRecord(database, stamped)
        await pruneRecords(database, maxRecords)
      } catch (error) {
        // 写不进去（多半是配额满了）：降级为会话存储，但已经落库的旧记录不受影响
        degrade(error)
      }
      // 内存副本只用于读取失败时兜底，并按相同上限淘汰，避免把已删除记录误报为可持久恢复
      await fallback.save(stamped)
    },
    async get(modelId) {
      // 始终先查 IndexedDB：写入失败导致的降级只说明"现在写不进去"，
      // 不代表之前会话里已经落库的记录也读不到
      try {
        const record = await readRecord(database, modelId)
        if (record) return record
      } catch (error) {
        degrade(error)
      }
      return fallback.get(modelId)
    },
    close() {
      database.close()
    },
  }
}

let defaultStore: Promise<ModelStore> | undefined

export function getDefaultModelStore(): Promise<ModelStore> {
  // 工厂自身抛错（比如读取 indexedDB 属性被安全策略拒绝）也不能把 rejected Promise 永久缓存下来
  defaultStore ??= openIndexedDbModelStore().catch((error: unknown) => (
    memoryStore(sessionCapability(unavailableReason(error)))
  ))
  return defaultStore
}
