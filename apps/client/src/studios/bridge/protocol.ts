/**
 * 宿主页 ⇄ 工作台 iframe 的 postMessage 协议。
 *
 * 安全边界（全部在此文件强制，调用方绕不过去）：
 * - 只认本频道名 + 协议版本；
 * - 必须校验 event.source === iframe.contentWindow；
 * - 必须校验 event.origin（见 resolveOriginPolicy）；
 * - 响应 id 必须是我们发出去的 id（未知 id 一律丢弃，防止伪造响应篡改结果）；
 * - 载荷做结构校验 + 体积/类型白名单，不做任何 XML/HTML 解释。
 *
 * 注意：iframe 里运行的是我们 vendored 的静态上游应用 + 我们自己的桥接脚本，
 * 页面内不存在第三方脚本来源；但校验仍然按「不可信输入」处理。
 */

export const STUDIO_CHANNEL = 'huabu-studio' as const
/**
 * 宿主**默认**发出去的协议版本。
 *
 * 保持 1 是有意的：已经发布出去的 photocrft / filmcraft 页面只认 1，
 * 一上来就发 2 会让它们把请求当噪声丢掉（页面白屏或永远等不到 hello）。
 * 真正的协商在 `StudioRpc.hello()` 之后：页面在 hello 响应里报自己的版本，
 * 宿主据此把后续请求的版本号切过去（见 `STUDIO_PROTOCOL_MAX_VERSION`）。
 */
export const STUDIO_PROTOCOL_VERSION = 1 as const
/** 本客户端能处理的最高协议版本（v2 加了 scene.get / scene.apply） */
export const STUDIO_PROTOCOL_MAX_VERSION = 2
/** 解析入站消息时接受的版本集合：1（老页面）与 2（带场景通道的新页面） */
export const STUDIO_PROTOCOL_VERSIONS: readonly number[] = [1, STUDIO_PROTOCOL_MAX_VERSION]

/** 单条消息允许的最大结构化载荷（字节，粗估）。超过即拒绝，防止把宿主内存打爆。 */
export const MAX_MESSAGE_BYTES = 512 * 1024 * 1024

/** 子页面可以处理的桥接方法。宿主调用前还会用 hello.methods 二次过滤。 */
export const STUDIO_METHODS = [
  'hello',
  'import',
  'language.get',
  'language.set',
  // v2：画布级场景进出（只有声明了这两个方法的页面才会收到）
  'scene.get',
  'scene.apply',
  // v2：分镜上下文进出（只有声明了这两个方法的导演台页面才会收到）
  'shot.apply',
  'shot.get',
  'export',
  'files',
  'readFile',
  'execute',
  'inspect',
  'info',
  'commands',
  'openProject',
] as const

export type StudioMethod = (typeof STUDIO_METHODS)[number]

export function isStudioMethod(value: unknown): value is StudioMethod {
  return typeof value === 'string' && (STUDIO_METHODS as readonly string[]).includes(value)
}

export interface StudioRequestMessage {
  ch: typeof STUDIO_CHANNEL
  /** 协商后的协议版本（1 或 2） */
  v: number
  kind: 'request'
  id: string
  method: StudioMethod
  params?: unknown
}

export interface StudioResponseMessage {
  ch: typeof STUDIO_CHANNEL
  v: number
  kind: 'response'
  id: string
  ok: boolean
  result?: unknown
  error?: { code: string; message: string }
}

export interface StudioEventMessage {
  ch: typeof STUDIO_CHANNEL
  v: number
  kind: 'event'
  name: string
  payload?: unknown
}

export type StudioMessage = StudioRequestMessage | StudioResponseMessage | StudioEventMessage

/**
 * 子页面允许主动推给宿主的事件名。
 * `scene.changed`（协议 2）：导演台里的布置变了（去抖后），宿主据此用 `scene.get` 取回画布。
 */
export const STUDIO_EVENTS = ['ready', 'export-captured', 'notice', 'scene.changed'] as const
export type StudioEventName = (typeof STUDIO_EVENTS)[number]

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEnvelope(value: unknown): value is Record<string, unknown> {
  return (
    isPlainObject(value) &&
    value.ch === STUDIO_CHANNEL &&
    typeof value.v === 'number' &&
    STUDIO_PROTOCOL_VERSIONS.includes(value.v) &&
    typeof value.kind === 'string'
  )
}

/** 请求/响应/事件的形状校验。任何不符都返回 null，由调用方静默丢弃。 */
export function parseStudioMessage(value: unknown): StudioMessage | null {
  if (!isEnvelope(value)) return null
  const kind = value.kind
  if (kind === 'request') {
    if (typeof value.id !== 'string' || value.id.length === 0 || value.id.length > 128) return null
    if (!isStudioMethod(value.method)) return null
    return {
      ch: STUDIO_CHANNEL,
      v: value.v as number,
      kind: 'request',
      id: value.id,
      method: value.method,
      params: value.params,
    }
  }
  if (kind === 'response') {
    if (typeof value.id !== 'string' || value.id.length === 0 || value.id.length > 128) return null
    if (typeof value.ok !== 'boolean') return null
    const error = isPlainObject(value.error)
      ? {
          code: typeof value.error.code === 'string' ? value.error.code : 'unknown',
          message: typeof value.error.message === 'string' ? value.error.message : '',
        }
      : undefined
    return {
      ch: STUDIO_CHANNEL,
      v: value.v as number,
      kind: 'response',
      id: value.id,
      ok: value.ok,
      result: value.result,
      error,
    }
  }
  if (kind === 'event') {
    if (typeof value.name !== 'string' || value.name.length === 0 || value.name.length > 64) return null
    return {
      ch: STUDIO_CHANNEL,
      v: value.v as number,
      kind: 'event',
      name: value.name,
      payload: value.payload,
    }
  }
  return null
}

export function isKnownEventName(name: string): name is StudioEventName {
  return (STUDIO_EVENTS as readonly string[]).includes(name)
}

/**
 * origin 策略。
 *
 * - same-origin：正常路径（vite dev / 生产 http 静态站点 / Electron 自定义协议）。
 * - source-only：Electron 生产包用 file:// 加载 dist 时，iframe 的 origin 是字面量 "null"，
 *   此时只保留 event.source === contentWindow 这一道校验，并在 UI 上明示能力受限。
 *   该策略必须显式构造，不能靠默认。
 */
export type OriginPolicy =
  | { kind: 'same-origin'; origin: string }
  | { kind: 'source-only'; reason: string }

export function resolveOriginPolicy(params: {
  pageOrigin: string
  frameUrl: string
}): OriginPolicy {
  const { pageOrigin, frameUrl } = params
  if (pageOrigin && pageOrigin !== 'null' && pageOrigin !== 'file://') {
    return { kind: 'same-origin', origin: pageOrigin }
  }
  let protocol = ''
  const base = pageOrigin && pageOrigin !== 'null' ? pageOrigin : 'file:///'
  try {
    protocol = new URL(frameUrl).protocol
  } catch {
    try {
      protocol = new URL(frameUrl, base).protocol
    } catch {
      protocol = ''
    }
  }
  if (protocol === 'file:') {
    return {
      kind: 'source-only',
      reason: 'file:// 页面下 iframe 的 origin 为 "null"，只能以 event.source 校验来源；回存能力走 Electron 主进程下载拦截（见集成说明）',
    }
  }
  return { kind: 'source-only', reason: '无法确定页面 origin，降级为仅校验 event.source' }
}

/** 返回 true 表示该 origin 通过策略校验。 */
export function originAllowed(policy: OriginPolicy, origin: string): boolean {
  if (policy.kind === 'same-origin') return origin === policy.origin
  // file:// 下 Chromium 给 "null"，部分环境给空串
  return origin === 'null' || origin === ''
}

/** 粗估一条消息的字节数，用于体积闸门。取不到就返回 0（不因估算失败而误杀）。 */
export function estimateMessageBytes(value: unknown): number {
  try {
    if (typeof Blob !== 'undefined' && value instanceof Blob) return value.size
    if (ArrayBuffer.isView(value)) return value.byteLength
    if (value instanceof ArrayBuffer) return value.byteLength
    if (isPlainObject(value)) {
      let total = 0
      for (const v of Object.values(value)) total += estimateMessageBytes(v)
      return total
    }
    if (Array.isArray(value)) {
      let total = 0
      for (const v of value) total += estimateMessageBytes(v)
      return total
    }
    return 0
  } catch {
    return 0
  }
}

/** 统一构造响应，避免子页面各自拼错字段。 */
export function makeResponse(id: string, result: unknown): StudioResponseMessage {
  return { ch: STUDIO_CHANNEL, v: STUDIO_PROTOCOL_VERSION, kind: 'response', id, ok: true, result }
}

export function makeErrorResponse(
  id: string,
  code: string,
  message: string,
): StudioResponseMessage {
  return {
    ch: STUDIO_CHANNEL,
    v: STUDIO_PROTOCOL_VERSION,
    kind: 'response',
    id,
    ok: false,
    error: { code, message },
  }
}

export function makeEvent(name: StudioEventName, payload?: unknown): StudioEventMessage {
  return { ch: STUDIO_CHANNEL, v: STUDIO_PROTOCOL_VERSION, kind: 'event', name, payload }
}
