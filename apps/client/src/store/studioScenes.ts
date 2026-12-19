/**
 * 画布级的 3D 场景槽位。
 *
 * 借位说明（读这段代码的人往往不会想到场景藏在 viewport 里）：
 * 服务端 `CanvasStateIn` 只收 `viewport / version / nodes / edges / groups` 五个键，
 * 未知顶层字段会被 pydantic 丢掉，画布级附加信息**没有**自己的列；而
 * `viewport: dict[str, Any]` 是唯一一个自由对象通道（`models.py:103` 存成 Text、
 * `routers/canvas.py` 原样读回）。所以场景跟着画布走时借 `viewport.studios` 这条路，
 * 不是因为我们喜欢这个名字，而是因为它是唯一不需要改服务端 schema 的落脚点。
 *
 * 落到 store 里则必须**独立成片**（`studioScenes`），不能直接留在 `viewport` 里：
 * 用户拖一下画布，`setViewport` 就是整对象替换，场景会被一次平移抹掉。
 * 于是：视图坐标照旧走 `viewport`；场景走本片；保存时由 `mergeViewportStudios`
 * 合并回 payload，加载时由 `readViewportStudios` 拆出来。
 */

/**
 * 本客户端认识的画布级场景格式等级。
 *
 * 写成递增整数而不是版本字符串：将来任何一次不兼容改动都 +1，
 * 老客户端读到比自己大的等级必须**拒绝加载并禁止保存覆盖**，
 * 而不是把不认识的字段当噪声丢掉（那正是静默丢数据）。
 */
export const SUPPORTED_STUDIO_LEVEL = 3

export type StudioSceneKind = 'director3d'

/** 一种画布级场景：`scene` 是导演台自己的场景文档，这里只负责搬运，不解释内容 */
export interface StudioScenePayload {
  /** 写入方要求的最低客户端等级；大于 `SUPPORTED_STUDIO_LEVEL` 时本机必须拒绝 */
  minClient: number
  scene: unknown
}

/**
 * `null` = 用户明确清空了场景（保存时必须写成 `studios: null`，
 * 服务端据此真删）；`undefined`（键不存在）= 本画布没有场景，保存时**不带这个键**，
 * 服务端按「缺省即保留」处理，老客户端保存一次也不会把别人的场景抹掉。
 */
export type StudioSceneState = Partial<Record<StudioSceneKind, StudioScenePayload | null>>

export interface ViewportReadResult {
  /** 剔掉 `studios` 之后剩下的视图对象（其余未知键一律原样透传） */
  viewport: Record<string, unknown>
  scenes: StudioSceneState
  /** 非空表示这份画布的场景是更新的客户端写的：不许加载、不许保存覆盖 */
  blocked: string
}

const DEFAULT_VIEWPORT = { x: 0, y: 0, zoom: 1 }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function upgradeMessage(minClient: number): string {
  return `这份画布里的 3D 场景由更新的版本写入（需要客户端等级 ${minClient}，本机支持 ${SUPPORTED_STUDIO_LEVEL}）。`
    + '请升级客户端后重新打开；升级前这次修改不会被保存，画布里的场景也不会被覆盖。'
}

/**
 * 读一份服务端（或草稿）里的 viewport：拆出场景、校验等级、其余键原样保留。
 *
 * 未知等级 / 结构不认识时返回 `blocked` 而不是丢字段 —— 丢掉就等于用户下次保存时
 * 把别人的场景写没了，这是我们明确禁止的那种静默。
 */
export function readViewportStudios(raw: unknown): ViewportReadResult {
  if (!isPlainObject(raw)) return { viewport: { ...DEFAULT_VIEWPORT }, scenes: {}, blocked: '' }
  const { studios, ...rest } = raw
  const read = parseStudios(studios)
  return { viewport: rest, scenes: read.scenes, blocked: read.blocked }
}

/**
 * 校验一份 `studios` 对象（服务端 viewport 里那份、草稿里那份、流程文件里那份，同一套规则）。
 *
 * 出口不给 `viewport`：调用方各自决定把剩下的键放哪，规则只在这一处。
 */
export function parseStudios(studios: unknown): { scenes: StudioSceneState; blocked: string } {
  if (studios === undefined) return { scenes: {}, blocked: '' }
  // 显式 null：写入方主动清空过场景，解除即可
  if (studios === null) return { scenes: { director3d: null }, blocked: '' }
  if (!isPlainObject(studios)) {
    return { scenes: {}, blocked: '这份画布里的 3D 场景数据不是对象，本机不敢加载也不敢覆盖。' }
  }
  const scenes: StudioSceneState = {}
  let blocked = ''
  for (const kind of ['director3d'] as const) {
    const entry = studios[kind]
    if (entry === undefined || entry === null) continue
    if (!isPlainObject(entry) || typeof entry.minClient !== 'number' || !Number.isInteger(entry.minClient)) {
      blocked ||= '这份画布里的 3D 场景缺少格式等级，本机不敢加载也不敢覆盖。'
      continue
    }
    if (entry.minClient > SUPPORTED_STUDIO_LEVEL) {
      blocked ||= upgradeMessage(entry.minClient)
      continue
    }
    scenes[kind] = { minClient: entry.minClient, scene: entry.scene }
  }
  return { scenes, blocked }
}

/**
 * 把场景合并回要发出去的 viewport。
 *
 * 三种语义必须分清（服务端 `_keep_studios_if_absent` 与此对称）：
 * - 没有任何场景键 → **不带** `studios`，服务端缺省保留；
 * - 某个场景是 `null` → 写 `studios: { director3d: null }`，服务端真删；
 * - 有场景对象 → 原样写进去，服务端整份替换。
 */
export function mergeViewportStudios(viewport: unknown, scenes: StudioSceneState): Record<string, unknown> {
  const base = isPlainObject(viewport) ? { ...viewport } : { ...DEFAULT_VIEWPORT }
  const kinds = Object.keys(scenes) as StudioSceneKind[]
  if (kinds.length === 0) return base
  const studios: Record<string, unknown> = {}
  for (const kind of kinds) studios[kind] = scenes[kind] ?? null
  return { ...base, studios }
}

/** 校验一个场景等级是否可以安全写进画布（写之前用，防止自己造出本机都读不懂的文档） */
export function assertWritableLevel(minClient: number): void {
  if (!Number.isInteger(minClient) || minClient < 1 || minClient > SUPPORTED_STUDIO_LEVEL) {
    throw new Error(`场景格式等级 ${minClient} 超出本机支持范围（1..${SUPPORTED_STUDIO_LEVEL}）`)
  }
}
