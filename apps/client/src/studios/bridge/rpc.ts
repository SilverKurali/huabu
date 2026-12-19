/**
 * 宿主侧的桥接 RPC。
 *
 * 职责：发请求、等响应、超时、取消、事件路由、来源校验。
 * 所有来自 iframe 的消息都先过 protocol.parseStudioMessage + 来源校验 + id 匹配，
 * 任何一步不符即静默丢弃（不 reject 无关请求，避免被伪造消息打断正常流程）。
 */
import type { StudioHello } from '@/studios/types'

import {
  estimateMessageBytes,
  makeEvent as _makeEvent,
  MAX_MESSAGE_BYTES,
  originAllowed,
  parseStudioMessage,
  STUDIO_CHANNEL,
  STUDIO_PROTOCOL_MAX_VERSION,
  STUDIO_PROTOCOL_VERSION,
  type OriginPolicy,
  type StudioEventMessage,
  type StudioMessage,
  type StudioMethod,
  type StudioRequestMessage,
} from './protocol'

export interface StudioRpcOptions {
  /** 目标 iframe（取 contentWindow 做 source 校验） */
  frame: HTMLIFrameElement
  policy: OriginPolicy
  /** 单次调用超时，默认 30s；导入/导出可以按调用覆盖 */
  timeoutMs?: number
  /** 收到已校验事件时的回调 */
  onEvent?: (event: StudioEventMessage) => void
  /** 调试钩子：被丢弃的消息（只在测试里断言用） */
  onDropped?: (reason: string) => void
  /** 当前页面 window（测试可注入） */
  windowRef?: Window
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  method: StudioMethod
}

export class StudioRpcError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'StudioRpcError'
    this.code = code
  }
}

let seq = 0
function nextId(): string {
  seq += 1
  return `hs-${Date.now().toString(36)}-${seq.toString(36)}`
}

export class StudioRpc {
  private readonly frame: HTMLIFrameElement
  private readonly policy: OriginPolicy
  private readonly defaultTimeout: number
  private readonly onEvent?: (event: StudioEventMessage) => void
  private readonly onDropped?: (reason: string) => void
  private readonly win: Window
  private readonly pending = new Map<string, Pending>()
  private disposed = false
  /**
   * 协商出来的协议版本：默认 1（老页面只认 1），`hello` 里页面报 2 才切到 2。
   * 切之前绝不发 `scene.get` —— 老页面会把 v=2 的消息整条丢掉，看起来像"桥接卡住了"。
   */
  private version: number = STUDIO_PROTOCOL_VERSION

  constructor(options: StudioRpcOptions) {
    this.frame = options.frame
    this.policy = options.policy
    this.defaultTimeout = options.timeoutMs ?? 30000
    this.onEvent = options.onEvent
    this.onDropped = options.onDropped
    this.win = options.windowRef ?? window
    this.win.addEventListener('message', this.handleMessage)
  }

  get originPolicy(): OriginPolicy {
    return this.policy
  }

  /** 当前协商出的协议版本（1 或 2） */
  get protocolVersion(): number {
    return this.version
  }

  /** 发一条请求。targetOrigin 只用策略里算出的 origin，绝不用 '*'。 */
  call<T = unknown>(
    method: StudioMethod,
    params?: unknown,
    options?: { timeoutMs?: number; transfer?: Transferable[] },
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new StudioRpcError('disposed', '桥接已关闭'))
    }
    const target = this.frame.contentWindow
    if (!target) {
      return Promise.reject(new StudioRpcError('no-frame', '工作台还没加载完成'))
    }
    if (estimateMessageBytes(params) > MAX_MESSAGE_BYTES) {
      return Promise.reject(new StudioRpcError('too-large', '素材超过桥接体积上限'))
    }
    const id = nextId()
    const message: StudioRequestMessage = {
      ch: STUDIO_CHANNEL,
      v: this.version,
      kind: 'request',
      id,
      method,
      params,
    }
    const timeout = options?.timeoutMs ?? this.defaultTimeout
    try {
      target.postMessage(message, this.targetOrigin())
    } catch (error) {
      return Promise.reject(
        new StudioRpcError('post-failed', `无法向工作台发消息：${String(error)}`),
      )
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new StudioRpcError('timeout', `工作台在 ${Math.round(timeout / 1000)}s 内没有响应（${method}）`))
      }, timeout)
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        method,
      })
    })
  }

  /** 握手：重试直到子页面桥接就绪或超时。 */
  async hello(options?: { timeoutMs?: number; intervalMs?: number }): Promise<StudioHello> {
    const deadline = Date.now() + (options?.timeoutMs ?? 45000)
    const interval = options?.intervalMs ?? 500
    let lastError: unknown
    while (Date.now() < deadline) {
      if (this.disposed) throw new StudioRpcError('disposed', '桥接已关闭')
      try {
        const hello = await this.call<StudioHello>('hello', undefined, {
          timeoutMs: Math.min(4000, Math.max(1000, deadline - Date.now())),
        })
        if (hello && typeof hello.studio === 'string') {
          // 版本协商：页面自报版本，取两边都认的那一个（本机最高 2）
          const reported = (hello as { protocolVersion?: unknown }).protocolVersion
          const asNumber = typeof reported === 'number' ? reported : Number.NaN
          if (Number.isFinite(asNumber) && asNumber >= STUDIO_PROTOCOL_MAX_VERSION) {
            this.version = STUDIO_PROTOCOL_MAX_VERSION
          } else {
            this.version = STUDIO_PROTOCOL_VERSION
          }
          return hello
        }
        lastError = new StudioRpcError('bad-hello', '工作台握手返回格式不正确')
      } catch (error) {
        lastError = error
      }
      await new Promise((resolve) => setTimeout(resolve, interval))
    }
    throw lastError instanceof Error
      ? lastError
      : new StudioRpcError('hello-timeout', '工作台桥接没有就绪')
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.win.removeEventListener('message', this.handleMessage)
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(new StudioRpcError('disposed', '桥接已关闭'))
    }
    this.pending.clear()
  }

  private targetOrigin(): string {
    return this.policy.kind === 'same-origin' ? this.policy.origin : '*'
  }

  private readonly handleMessage = (event: MessageEvent) => {
    // 1) 来源必须是这个 iframe 自己的 window
    const source = this.frame.contentWindow
    if (!source || event.source !== source) {
      this.onDropped?.('source-mismatch')
      return
    }
    // 2) origin 必须符合策略
    if (!originAllowed(this.policy, event.origin)) {
      this.onDropped?.(`origin-mismatch:${event.origin}`)
      return
    }
    // 3) 结构必须是本频道消息
    const message: StudioMessage | null = parseStudioMessage(event.data)
    if (!message) {
      this.onDropped?.('malformed')
      return
    }
    if (message.kind === 'event') {
      this.onEvent?.(message)
      return
    }
    if (message.kind !== 'response') {
      // 子页面不该向宿主发 request
      this.onDropped?.(`unexpected:${message.kind}`)
      return
    }
    // 4) 只接受我们登记过的 id
    const pending = this.pending.get(message.id)
    if (!pending) {
      this.onDropped?.(`unknown-id:${message.id}`)
      return
    }
    this.pending.delete(message.id)
    clearTimeout(pending.timer)
    if (message.ok) {
      pending.resolve(message.result)
    } else {
      pending.reject(
        new StudioRpcError(
          message.error?.code ?? 'studio-error',
          message.error?.message || '工作台返回失败',
        ),
      )
    }
  }
}

// 保留给未来子页面侧复用（同名导出，避免两处协议实现分叉）
export const studioEvent = _makeEvent
