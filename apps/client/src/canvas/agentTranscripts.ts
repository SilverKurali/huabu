/**
 * 按画布保存助手对话的存储层（C2「对话按画布保存」的内存版 → 持久化版）。
 *
 * 谁在用：`AgentPanel.tsx` 的对话读写只走这里，组件里不再有 Map 与订阅逻辑。
 * 为什么独立成文件：对话属于本机 UI 会话，不进画布文档 —— `store/canvas.ts` 的保存、
 * 导入导出、dirty 判定都不该被聊天记录牵动，所以既不塞 zustand，也不散在组件里。
 * 抽出来之后「渲染用的内存表」和「刷新后恢复用的磁盘副本」是同一份代码，只有一处真相。
 *
 * **存的是浏览器 IndexedDB**（库 `huabu-agent-transcripts`，一条画布一条记录，
 * 键是 `turnKeyOf(canvasId)`）：同一台机器 + 同一个浏览器 + 同一个 profile 才保留。
 * **换设备、清浏览器数据、Electron 换 profile 都会丢；服务端不知道这些消息，
 * 没有任何同步或云备份。** 这是刻意的：助手对话是本地工作草稿，不是账号数据。
 *
 * 三层容错，任一层挂掉都不许影响聊天：
 * 1. 环境里没有 `indexedDB`（jsdom、部分隐私模式）→ `openStore()` 直接给内存实现；
 * 2. IndexedDB 打开/读写抛错 → 吞掉并降级，本次会话继续用内存副本（`mode` 变 `memory`）；
 * 3. 测试可注入 `backend`（`{ get, set, del }`）验证「写入 → 重建存储层 → 读回」，
 *    不必真的起 IndexedDB。
 */

/** 存储层只关心「谁说的、说了什么」；其余字段（ops / receipts / questions…）由泛型原样保留。 */
export interface TranscriptMessage {
  role: 'user' | 'assistant'
  content: string
}

/**
 * 一条画布最多保留多少条消息（超出丢最旧的）。
 * 200：一次创作会话通常几十条，200 足够覆盖「忙一天再切回来」；再长的历史模型也不会看
 * （只传最近若干轮），留着只会把单画布记录推高到 MB 级，让每次写盘都变慢。
 */
export const MAX_TRANSCRIPT_MESSAGES = 200

/**
 * 单条 `content` 落盘前的截断长度。
 * 4000 字：模型单条回复普遍 < 2000 字，4000 留一倍余量；4000 中文字 ≈ 8KB，
 * 200 条封顶 ≈ 1.6MB/画布，远低于 IndexedDB 单值上限，也不会把一次事务拖成几十毫秒。
 * **只截断磁盘副本**：内存里保留全文照常渲染，刷新后恢复出来的那一条是短的。
 */
export const MAX_MESSAGE_CHARS = 4000

/** 底层键值口子：一个画布一条记录（JSON 字符串）。测试用假 Map 实现即可替换。 */
export interface TranscriptKv {
  /** 真的在写 IndexedDB 才是 `indexedDB`；降级过一次就变 `memory`（测试据此断言走了哪条路）。 */
  readonly mode: 'indexedDB' | 'memory'
  get(key: string): Promise<string | undefined>
  set(key: string, value: string): Promise<void>
  del(key: string): Promise<void>
}

/** 内存实现：没有 `indexedDB` 时的降级目标。 */
export function createMemoryKv(): TranscriptKv {
  const records = new Map<string, string>()
  return {
    mode: 'memory',
    async get(key) {
      return records.get(key)
    },
    async set(key, value) {
      records.set(key, value)
    },
    async del(key) {
      records.delete(key)
    },
  }
}

const DB_NAME = 'huabu-agent-transcripts'
const STORE_NAME = 'transcripts'
const DB_VERSION = 1

function openDatabase(factory: IDBFactory, dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(dbName, DB_VERSION)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 打开失败'))
    request.onblocked = () => reject(new Error('IndexedDB 被其它标签页阻塞'))
  })
}

/**
 * 原生 IndexedDB 薄封装（~60 行，零依赖）：懒打开一次连接，每个画布一条记录。
 * 约定：**任何失败都不向调用方抛** —— 读失败当作没有历史副本，写失败落到内存副本。
 */
export function openStore(dbName = DB_NAME): TranscriptKv {
  const factory: IDBFactory | undefined = typeof indexedDB === 'undefined' ? undefined : indexedDB
  if (!factory) return createMemoryKv()
  const memory = createMemoryKv()
  let opening: Promise<IDBDatabase> | undefined
  let degraded = false
  const ready = () => (opening ??= openDatabase(factory, dbName))

  const read = <R>(key: string): Promise<R> =>
    ready().then((database) => new Promise<R>((resolve, reject) => {
      const request = database.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(key)
      request.onsuccess = () => resolve(request.result as R)
      request.onerror = () => reject(request.error ?? new Error('IndexedDB 读取失败'))
    }))

  const commit = (action: (store: IDBObjectStore) => void): Promise<void> =>
    ready().then((database) => new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readwrite')
      action(transaction.objectStore(STORE_NAME))
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB 写入失败'))
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB 写入已中止'))
    }))

  return {
    get mode() {
      return degraded ? 'memory' : 'indexedDB'
    },
    async get(key) {
      try {
        const value = await read<unknown>(key)
        return typeof value === 'string' ? value : undefined
      } catch {
        // 读不到（隐私模式 / 连接被关 / 记录损坏）当作没有历史副本：聊天照常从内存开始
        degraded = true
        return memory.get(key)
      }
    },
    async set(key, value) {
      try {
        await commit((store) => {
          store.put(value, key)
        })
      } catch {
        // 写不进去（配额满 / profile 换过）也只降级：对话已经渲染在内存里，落盘只是恢复副本
        degraded = true
        await memory.set(key, value)
      }
    },
    async del(key) {
      try {
        await commit((store) => {
          store.delete(key)
        })
      } catch {
        // 删不掉不影响用户：下次写入会覆盖同一条记录
        degraded = true
      }
      await memory.del(key)
    },
  }
}

export interface TranscriptStoreOptions {
  /** 注入底层键值口子（测试用假 Map）；省略时用 `openStore()`。 */
  backend?: TranscriptKv
  /** 换库名（隔离预览 / 测试并行用）；只有自建后端时生效。 */
  dbName?: string
  /** 覆盖条数上限（测试调小更省事）。 */
  maxMessages?: number
  /** 覆盖单条截断长度。 */
  maxChars?: number
}

export interface TranscriptStore<T extends TranscriptMessage> {
  readonly mode: 'indexedDB' | 'memory'
  /** 同步快照：`useSyncExternalStore` 的 getSnapshot；空槽位返回同一个常量引用。 */
  read(key: string): readonly T[]
  /** 任意画布变化都会通知（与原先「一个全局监听集合」等价）。 */
  subscribe(listener: () => void): () => void
  /** 追加/替换某画布的消息：就地截断条数与单条长度，然后排队落盘。 */
  write(key: string, next: T[] | ((prev: T[]) => T[])): void
  /** 清空某画布；不传 key 清本会话见过的全部槽位（测试用）。 */
  clear(key?: string): void
  /** 从磁盘副本恢复某画布；幂等，同一画布只读一次盘。 */
  hydrate(key: string): Promise<void>
  /** 等排队中的落盘全部结束（测试与卸载前收尾用）。 */
  flush(): Promise<void>
}

interface Slot<T> {
  messages: T[]
  /** 磁盘副本查过没有（成功或失败都算，避免每次订阅都重读） */
  loaded: boolean
  /** 本会话写过/清过：迟到的磁盘副本不得覆盖它 */
  touched: boolean
}

/**
 * 建一个「按画布」的对话存储。内存表是渲染的唯一事实源，IndexedDB 只是恢复副本：
 * 因此所有磁盘操作都是「尽力而为」，同步 API 永远不抛、永远先让 UI 拿到数据。
 */
export function createTranscriptStore<T extends TranscriptMessage>(
  options: TranscriptStoreOptions = {},
): TranscriptStore<T> {
  const backend = options.backend ?? openStore(options.dbName)
  const maxMessages = options.maxMessages ?? MAX_TRANSCRIPT_MESSAGES
  const maxChars = options.maxChars ?? MAX_MESSAGE_CHARS
  const slots = new Map<string, Slot<T>>()
  const listeners = new Set<() => void>()
  /** key → 排队中的落盘（串行，保证后写覆盖先写） */
  const writes = new Map<string, Promise<void>>()
  /** key → 进行中的恢复，防同一画布重复读盘 */
  const loads = new Map<string, Promise<void>>()
  /** 空槽位的常量引用，保证 `useSyncExternalStore` 快照稳定 */
  const empty: readonly T[] = []

  const slotOf = (key: string): Slot<T> => {
    let slot = slots.get(key)
    if (!slot) {
      slot = { messages: [], loaded: false, touched: false }
      slots.set(key, slot)
    }
    return slot
  }

  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }

  const clip = (message: T): T => (
    message.content.length <= maxChars
      ? message
      : { ...message, content: `${message.content.slice(0, maxChars)}\n…（内容过长，本地只保留前 ${maxChars} 字）` } as T
  )

  const persist = (key: string, messages: T[]): void => {
    let payload: string | undefined
    try {
      // 落盘副本按上限裁剪；内存里那份不裁（见 MAX_MESSAGE_CHARS 的说明）
      payload = messages.length === 0
        ? undefined
        : JSON.stringify(messages.slice(-maxMessages).map(clip))
    } catch {
      // 序列化失败（脏字段 / 循环引用）只跳过这一次落盘，内存里的对话照常
      return
    }
    const queued = (writes.get(key) ?? Promise.resolve()).then(async () => {
      try {
        if (payload === undefined) await backend.del(key)
        else await backend.set(key, payload)
      } catch {
        // 存储异常一律吞掉：聊天的成败只取决于上面那次内存写入
      }
    })
    writes.set(key, queued)
  }

  const write = (key: string, next: T[] | ((prev: T[]) => T[])): void => {
    const slot = slotOf(key)
    const prev = slot.messages
    const value = typeof next === 'function' ? (next as (prev: T[]) => T[])(prev) : next
    if (value === prev) return
    const capped = value.length > maxMessages ? value.slice(-maxMessages) : value
    slot.messages = capped
    slot.touched = true
    notify()
    persist(key, capped)
  }

  const clear = (key?: string): void => {
    const keys = key === undefined ? [...slots.keys()] : [key]
    let changed = false
    for (const each of keys) {
      const slot = slots.get(each)
      if (slot) {
        slot.messages = []
        slot.touched = true
        changed = true
      }
      loads.delete(each)
      persist(each, [])
    }
    if (changed) notify()
  }

  const hydrate = (key: string): Promise<void> => {
    if (slotOf(key).loaded) return Promise.resolve()
    const running = loads.get(key)
    if (running) return running
    const task = (async () => {
      let restored: T[] | undefined
      try {
        const raw = await backend.get(key)
        const parsed: unknown = raw === undefined ? undefined : JSON.parse(raw)
        if (Array.isArray(parsed)) restored = parsed as T[]
      } catch {
        // 读不到 / 记录损坏：当作没有历史副本，用户看到空白对话也比看到崩溃好
        restored = undefined
      }
      const current = slotOf(key)
      let applied = false
      if (restored && restored.length > 0 && !current.touched) {
        current.messages = restored.slice(-maxMessages)
        applied = true
      }
      current.loaded = true
      loads.delete(key)
      // 快照没变就不通知：没读到历史时通知只会白重渲染（订阅方拿到的还是同一个空数组）
      if (applied) notify()
    })()
    loads.set(key, task)
    return task
  }

  const flush = async (): Promise<void> => {
    for (const queued of [...writes.values()]) await queued
  }

  return {
    get mode() {
      return backend.mode
    },
    read(key) {
      const slot = slots.get(key)
      return slot && slot.messages.length > 0 ? slot.messages : empty
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    write,
    clear,
    hydrate,
    flush,
  }
}
