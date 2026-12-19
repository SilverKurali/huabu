/**
 * 3D 导演台的宿主桥接（跑在 iframe 里，`window.parent` 是画布工作台）。
 *
 * **协议 2**：在 v1 的 `hello` / `import` / `language.get` / `language.set` 之上加了
 * `scene.get` / `scene.apply`（场景跟着画布走：宿主保存时把场景取走，打开时送回来），
 * 以及可选的 `shot.apply` / `shot.get`（当前分镜上下文）。
 * 事件仍是 `ready` / `export-captured` / `notice` 三个，没加新的。
 *
 * 宿主能做的事全靠 `hello.methods` 探测：这里如实报告自己支持哪几个，
 * 宿主调之前必须 `methods.includes()`——不认识的方法一律回错误响应，不静默吞掉。
 * 反过来也一样：业务请求只认 `v === 2`，唯一例外是宿主首包的 v1 `hello`；
 * 回应里的 `protocolVersion: 2` 让宿主把后续调用切到 v2（见 `bridge/rpc.ts`）。
 *
 * 导出通道也不新开：产出的 PNG 直接以 `export-captured` 事件回传，
 * 载荷形状是 `{ file: { blob, name, type }, shot? }`；shot 由宿主按白名单校验。
 */
import type { DirectorShotContext, StudioFile, StudioShotExportMetadata } from '../types.js'

export const DIRECTOR3D_CHANNEL = 'huabu-studio'
export const DIRECTOR3D_PROTOCOL_VERSION = 2
export const DIRECTOR3D_STUDIO = 'director3d'

/** 本台支持的方法（顺序即 `hello.methods` 的顺序）。 */
export const DIRECTOR3D_METHODS = [
  'hello',
  'import',
  'language.get',
  'language.set',
  'scene.get',
  'scene.apply',
] as const

export const DIRECTOR3D_SHOT_METHODS = ['shot.apply', 'shot.get'] as const

/** 能力声明：能收参考图、能回传抓帧。 */
export const DIRECTOR3D_CAPABILITIES = ['import.files', 'export.capture'] as const

/** 如实写清楚现在做不到什么（宿主会把它显示在信息面板里）。 */
export const DIRECTOR3D_LIMITATIONS = [
  '一个主体：多主体对戏还没做；默认少女与自定义模型用于静态构图，只有显式关节示意人偶支持摆姿',
  '姿势是「预设 + 拖关节」：五个预设加两个自由度的关节拖动，没有四元数级精细摆姿',
  '运镜只能预演三帧：有十个预设与关键帧数据，但没有播放头、实时播放、时间轴编辑器与视频导出；人偶没有关节动画',
  '场景文档跟着画布保存；自定义源模型只缓存在当前浏览器，换浏览器需重新导入；本机另留应急副本，页内撤销不参与画布撤销/重做',
  '道具只有地面网格与方块地标，没有家具/布景模型',
  '拖动手感没有在真机校准过：嫌转太快把 `ORBIT_DEG_PER_PIXEL` 改小（0.25），嫌太慢改大（1）；拖关节嫌太灵把 `JOINT_DRAG_DEG_PER_PIXEL` 从 0.5 改小',
] as const

/** 应用侧回调（main.ts 实现；shot 通道在 scene v3 接线前可不提供）。 */
export interface Director3DApp {
  /** 收下宿主送进来的参考图，返回接受了几张与警告。 */
  importFiles(files: StudioFile[]): Promise<{ accepted: number; warnings: string[] }>
  /** 渲染当前机位 → PNG 文件。 */
  exportShot(): Promise<File>
  getLanguage(): string
  setLanguage(language: string): void
  /** 交出当前场景文档（宿主保存画布时来取）。 */
  getScene(): unknown
  /** 接纳宿主送来的场景（打开画布时把上次摆好的搬回来）。 */
  applyScene(scene: unknown): { ok: boolean; message?: string }
  /**
   * scene v3：接纳并回读当前分镜上下文；未实现时 hello 不声明这两个方法。
   * 回读在当前机位没有绑定分镜时是 null —— 宿主据此判"没有载入成功"，不伪造分组身份。
   */
  applyShotContext?(context: DirectorShotContext): { ok: boolean; message?: string }
  getShotContext?(): DirectorShotContext | null
}

export interface Director3dBridge {
  /** 广播「页面已就绪」（宿主收到后才认为 iframe 起来了）。 */
  announceReady(): void
  /** 回传一张导出的 PNG 及可选镜头元数据。 */
  sendExport(file: File, shot?: StudioShotExportMetadata): void
  /**
   * 告诉宿主「场景变了」（去抖后调用）。不带载荷：场景本体由宿主经 `scene.get` 来取，
   * 画布始终是正本，外部导航（后退/切画布）时最新布置已经写在画布里。
   */
  sceneChanged(): void
  /** 给宿主一条提示（会显示在工作台侧边提示区）。 */
  notify(message: string, level?: 'info' | 'warn' | 'error'): void
  dispose(): void
}

interface BridgeOptions {
  win: Window
  app: Director3DApp
  version?: string
}

type RequestMessage = {
  ch: string
  v: number
  kind: 'request'
  id: string
  method: string
  params?: unknown
}

function isRequestMessage(value: unknown): value is RequestMessage {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    record.ch === DIRECTOR3D_CHANNEL &&
    (record.v === DIRECTOR3D_PROTOCOL_VERSION || (record.v === 1 && record.method === 'hello')) &&
    record.kind === 'request' &&
    typeof record.id === 'string' &&
    typeof record.method === 'string'
  )
}

/** 宿主送来的 blob 在网络层是 Blob/File 实例；这里只按「有 size 且能当 Blob 用」判。 */
function isBlobLike(value: unknown): value is Blob {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Blob).size === 'number' &&
    typeof (value as Blob).slice === 'function'
  )
}

function toStudioFile(value: unknown): StudioFile | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (!isBlobLike(record.blob)) return null
  const name = typeof record.name === 'string' && record.name ? record.name : 'reference.png'
  const type = typeof record.type === 'string' ? record.type : 'application/octet-stream'
  return { blob: record.blob, name, type }
}

/**
 * 装上桥接。返回控制句柄，由 main.ts 在导出处、就绪处调用。
 *
 * 目标 origin 不用 `'*'`：页面不是 `null` origin（`app://huabu` / dev server）时
 * 只发给自己的 origin，避免把 PNG 字节投给任意父窗口。
 */
export function installDirector3dBridge(options: BridgeOptions): Director3dBridge {
  const { win, app } = options
  const version = options.version ?? '0.1.0'
  const parent = win.parent
  const targetOrigin = win.location.origin === 'null' ? '*' : win.location.origin

  const post = (message: unknown): void => {
    if (parent && parent !== win) parent.postMessage(message, targetOrigin)
  }

  const respond = (id: string, result: unknown): void => {
    post({ ch: DIRECTOR3D_CHANNEL, v: DIRECTOR3D_PROTOCOL_VERSION, kind: 'response', id, ok: true, result })
  }

  const fail = (id: string, code: string, message: string): void => {
    post({
      ch: DIRECTOR3D_CHANNEL,
      v: DIRECTOR3D_PROTOCOL_VERSION,
      kind: 'response',
      id,
      ok: false,
      error: { code, message },
    })
  }

  const event = (name: string, payload?: unknown): void => {
    post({ ch: DIRECTOR3D_CHANNEL, v: DIRECTOR3D_PROTOCOL_VERSION, kind: 'event', name, payload })
  }

  const onImport = async (params: unknown): Promise<{ accepted: number; warnings: string[] }> => {
    const record = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {}
    const raw = Array.isArray(record.files) ? record.files : []
    const files: StudioFile[] = []
    const warnings: string[] = []
    for (const item of raw) {
      const file = toStudioFile(item)
      if (file) files.push(file)
      else warnings.push('有一份素材不是可读的文件对象，已跳过')
    }
    if (files.length === 0) return { accepted: 0, warnings: warnings.length ? warnings : ['没有收到可用素材'] }
    const outcome = await app.importFiles(files)
    return { accepted: outcome.accepted, warnings: [...warnings, ...outcome.warnings] }
  }

  const handle = async (message: RequestMessage): Promise<void> => {
    switch (message.method) {
      case 'hello':
        respond(message.id, {
          studio: DIRECTOR3D_STUDIO,
          version,
          // 协议版本单独一个字段：`version` 是应用版本字符串（和 photo/film 一致），
          // 宿主协商场景通道时看的是这个数字
          protocolVersion: DIRECTOR3D_PROTOCOL_VERSION,
          appReady: true,
          capabilities: [...DIRECTOR3D_CAPABILITIES],
          methods: [
            ...DIRECTOR3D_METHODS,
            ...(app.applyShotContext && app.getShotContext ? DIRECTOR3D_SHOT_METHODS : []),
          ],
          limitations: [...DIRECTOR3D_LIMITATIONS],
        })
        return
      case 'import': {
        const result = await onImport(message.params)
        respond(message.id, { ...result, method: 'reference' })
        return
      }
      case 'language.get':
        respond(message.id, { language: app.getLanguage() })
        return
      case 'shot.apply': {
        if (!app.applyShotContext) {
          fail(message.id, 'shot_context_unavailable', '当前导演台没有实现 shot.apply')
          return
        }
        const record = typeof message.params === 'object' && message.params !== null
          ? (message.params as Record<string, unknown>)
          : {}
        const outcome = app.applyShotContext(record.shot as DirectorShotContext)
        if (outcome.ok) respond(message.id, { ok: true })
        else fail(message.id, 'shot_context_rejected', outcome.message ?? '镜头上下文无法载入')
        return
      }
      case 'shot.get':
        if (!app.getShotContext) {
          fail(message.id, 'shot_context_unavailable', '当前导演台没有实现 shot.get')
          return
        }
        respond(message.id, { shot: app.getShotContext() })
        return
      case 'scene.get':
        respond(message.id, { scene: app.getScene(), version: DIRECTOR3D_PROTOCOL_VERSION })
        return
      case 'scene.apply': {
        const record = typeof message.params === 'object' && message.params !== null
          ? (message.params as Record<string, unknown>)
          : {}
        const outcome = app.applyScene(record.scene)
        if (outcome.ok) respond(message.id, { ok: true })
        else fail(message.id, 'scene_rejected', outcome.message ?? '场景无法载入')
        return
      }
      case 'language.set': {
        const record = typeof message.params === 'object' && message.params !== null ? (message.params as Record<string, unknown>) : {}
        const language = typeof record.language === 'string' ? record.language : ''
        if (language) app.setLanguage(language)
        respond(message.id, { ok: Boolean(language) })
        return
      }
      default:
        fail(message.id, 'method_not_allowed', `不支持的桥接方法 ${message.method}`)
    }
  }

  const onMessage = (eventObject: MessageEvent): void => {
    if (!parent || eventObject.source !== parent) return
    if (!isRequestMessage(eventObject.data)) return
    void handle(eventObject.data).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error)
      fail((eventObject.data as RequestMessage).id, 'internal_error', reason)
    })
  }

  win.addEventListener('message', onMessage as EventListener)

  return {
    announceReady() {
      event('ready', { studio: DIRECTOR3D_STUDIO, version })
    },
    sendExport(file, shot) {
      event('export-captured', {
        file: { blob: file, name: file.name, type: file.type },
        ...(shot ? { shot } : {}),
      })
    },
    sceneChanged() {
      event('scene.changed')
    },
    notify(message, level = 'info') {
      event('notice', { level, message })
    },
    dispose() {
      win.removeEventListener('message', onMessage as EventListener)
    },
  }
}
