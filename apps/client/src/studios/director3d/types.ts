/**
 * 3D 导演台的数据模型（世界坐标 / 机位层 / 画面坐标三层）。
 *
 * 只有前两层落库：
 *   1. **世界坐标是唯一真源**：主体位置 + 朝向，以及人偶的关节姿势，单位米，
 *      右手系、+Y 向上、+Z 是「角色正面」。渲染、拖拽、导出全部只读这一层。
 *   2. **机位层**：机位用「方位角 / 仰角 / 距离 / 高度 / 视角 / 画幅」描述，
 *      不存相机世界坐标、不存矩阵——同一个机位可以在任何时候重算出相机。
 *   3. **画面坐标是派生的**：`u/v` 由 `shot.ts` 从上面两层算出来（贴参考图用），
 *      **绝不写回文档**。
 *
 * 为什么不放进 packages/shared：3D 场景文档只有一个界面消费（本工作台），
 * 画布侧只认产物 `{kind:'image', assetId, title, status}`。往共享包里加类型会牵动
 * Canvas.tsx / Dock.tsx / PlacementLayer.tsx / connection.ts 的 NodeKind 分支。
 */

/** 世界坐标点（米）。 */
/**
 * 页面内媒体文件：与宿主 `@/studios/types` 是同一份定义，这里只做再导出，
 * 让 iframe 侧模块只依赖一个 `./types.js`（`import type` 会被 tsc 完全擦除，运行时不产生依赖）。
 */
export type { StudioFile } from '../types.js'

export interface Vec3 {
  x: number
  y: number
  z: number
}

/** 人偶的 16 个关节；顺序与人偶渲染器一致（父关节在前）。 */
export const MANNEQUIN_JOINTS = [
  'hips',
  'spine',
  'neck',
  'head',
  'leftShoulder',
  'leftElbow',
  'leftWrist',
  'rightShoulder',
  'rightElbow',
  'rightWrist',
  'leftHip',
  'leftKnee',
  'leftAnkle',
  'rightHip',
  'rightKnee',
  'rightAnkle',
] as const

export type MannequinJoint = (typeof MANNEQUIN_JOINTS)[number]

/** 机位编号按「场-镜」写，如 `S01-01`。 */
export type ShotId = string
export type SubjectId = string
export type LandmarkId = string

export type ShotAspect = '16:9' | '9:16' | '4:3' | '1:1' | '2.39:1'

export const SHOT_ASPECTS = ['16:9', '9:16', '4:3', '1:1', '2.39:1'] as const

/** 画幅 → 宽高比。 */
export const SHOT_ASPECT_RATIO: Record<ShotAspect, number> = {
  '16:9': 16 / 9,
  '9:16': 9 / 16,
  '4:3': 4 / 3,
  '1:1': 1,
  '2.39:1': 2.39,
}

/** 人偶胸口高度（米）：默认机位的观察目标就落在这一点上。 */
export const SUBJECT_CHEST_HEIGHT = 1.2
/** 参数化人偶的实际 Box3 高度，也是静态人物归一化后的项目身高。 */
export const SUBJECT_HEIGHT = 1.805

export type SubjectKind = 'mannequin' | 'silverHairedGirl' | 'importedModel'
export type ImportedSubjectFormat = 'glb' | 'gltf' | 'obj' | 'fbx' | 'stl' | 'ply' | 'dae'

/** 一个主体：静态银发少女或可关节摆姿的示意人偶。 */
export interface Subject {
  id: SubjectId
  name: string
  kind: SubjectKind
  /** 脚底位置（米），人偶自身原点在脚底中心 */
  position: Vec3
  /** 朝向（弧度），0 = 面向 +Z，正方向为从上方看逆时针 */
  yaw: number
  /**
   * 关节姿势：相对**父关节**的局部欧拉角（弧度，XYZ 顺序）。
   * 省略某个关节 = 自然站姿（0,0,0）。
   */
  pose: Partial<Record<MannequinJoint, Vec3>>
  /** 隐藏的关节段（人偶渲染器直接把对应 Group 设为不可见） */
  hiddenParts?: MannequinJoint[]
  /** 人偶材质颜色 */
  color?: string
  /**
   * 整体升降（米，负数把整个人往下压）。
   * 只为「坐姿」这类需要落胯的预设存在：关节只能转不能平移，脚要贴地就得动根节点。
   */
  bodyOffsetY?: number
  /** 自定义模型只保存稳定身份；源 File 集合在 IndexedDB/会话存储中恢复。 */
  modelId?: string
  fileName?: string
  format?: ImportedSubjectFormat
}

/** 一个机位。 */
/**
 * 机位视角参数（不含 id/label/画幅）。
 *
 * 运镜关键帧里存的就是这一组：**插值在参数空间做**（方位角/仰角/距离/高度），
 * 而不是对相机世界坐标做笛卡尔 lerp —— 参数空间插值天然沿弧线走，环绕不会走直线
 * 穿过人偶，而且「t 时刻的机位」是可断言的具体数字。
 */
export interface ShotView {
  height: number
  azimuthDeg: number
  elevationDeg: number
  distance: number
  target: Vec3
  fovDeg: number
}

/** 缓动：linear 匀速 / smooth 平滑起停 / cut 硬切（跳变，不插值）。 */
export type MotionEasing = 'linear' | 'smooth' | 'cut'

export const MOTION_EASINGS = ['linear', 'smooth', 'cut'] as const

export interface CameraFrame {
  /** 相对运镜开始的时间（秒） */
  time: number
  /** 从上一帧过渡到本帧用哪种缓动（与上游口径一致：由"到达帧"决定） */
  easing: MotionEasing
  view: ShotView
}

/** 一个机位的运镜：关键帧 + 用了哪个预设（预设只是生成关键帧的快捷方式）。 */
export interface CameraMotion {
  preset?: string
  frames: CameraFrame[]
}

/** 关键帧数量上限与时长上限（与上游一致：120 帧 / 300 秒）。 */
export const MOTION_MAX_FRAMES = 120
export const MOTION_MAX_DURATION_S = 300

/** 当前文档版本。v1 = 静态机位；v2 = 运镜；v3 = 镜头上下文、当前镜头与自定义模型身份。 */
export const CURRENT_SCENE_VERSION = 3
export const SHOT_REFERENCE_LIMIT = 3

export interface Shot {
  id: ShotId
  label: string
  /** 机位高度（米）：仰角为 0 时相机所在的 y */
  height: number
  /** 方位角（度）：0 = 机位在 +Z 侧、从角色正面看；顺时针为正 */
  azimuthDeg: number
  /** 仰角（度）：正值 = 相机抬高往下看（俯视），范围 -80..80 */
  elevationDeg: number
  /** 相机到 target 的真实距离（米）；仰角不为 0 时水平距离会缩短 */
  distance: number
  /** 观察目标点（米） */
  target: Vec3
  /** 垂直视角（度）；24 长焦 / 50 标准 / 75 广角 */
  fovDeg: number
  aspect: ShotAspect
  /** 运镜关键帧。缺省 = 静态机位（v1 存档就是这种）。 */
  motion?: CameraMotion
  intent: string
  /**
   * 绑定的真实分镜分组；**未绑定分镜的机位没有这个字段**。
   * 只有 `applyDirectorShotContext` 绑过的镜头才带身份 —— 不能拿 sceneId 冒充分组，
   * 否则导出标题会显示错误溯源。
   */
  sourceGroupId?: string
  videoPrompt: string
  imageAssetId?: string
  referenceAssetIds: string[]
}

export interface LightCfg {
  /** 光线方位角（度），0 = 从 +Z 侧打过来 */
  azimuthDeg: number
  /** 光线仰角（度），正值 = 从上方打下来 */
  elevationDeg: number
  color: string
  intensity: number
}

export interface LightSetup {
  /** 主光 */
  key: LightCfg
  /** 轮廓光（可选） */
  rim: LightCfg & { enabled: boolean }
  /** 环境光 */
  ambient: { color: string; intensity: number }
}

/** 地面标记（1 米方块，用来给位置一个参照）。 */
export interface Landmark {
  id: LandmarkId
  label: string
  position: Vec3
  /** 边长（米） */
  size: number
  color: string
}

/** 参考图（只记名字与尺寸，真实字节留在宿主侧）。 */
export interface RefImage {
  id: string
  name: string
  assetId?: string
  width: number
  height: number
}

export interface StageConfig {
  /** 网格边长（米），网格落在 y=0 的地面上 */
  gridSize: number
  landmarks: Landmark[]
}

/** 场景文档（唯一落库的形态）。 */
export interface Director3DSceneDoc {
  version: typeof CURRENT_SCENE_VERSION
  /** 每次改动 +1；用于让 Agent/界面知道文档有没有变 */
  revision: number
  sceneId: string
  activeShotId: ShotId
  stage: StageConfig
  subjects: Subject[]
  shots: Shot[]
  lights: LightSetup
  refs: RefImage[]
}

/** 画面坐标：**派生**，不落库。 */
export interface ScreenPlacement {
  subjectId: SubjectId
  /** 0..1，左→右 */
  u: number
  /** 0..1，上→下 */
  v: number
  /** 该主体在画面里的相对大小（1 = 画面高度的三分之一） */
  scale: number
  /** 是否落在取景框内且不在相机背后 */
  visible: boolean
}

/** 校验失败：消息里带路径与中文原因，可直接展示给人看。 */
export class SceneDocError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SceneDocError'
  }
}

function fail(where: string, message: string): never {
  throw new SceneDocError(where ? `场景 ${where} ${message}` : `场景 ${message}`)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function record(value: unknown, where: string): Record<string, unknown> {
  if (!isRecord(value)) fail(where, '必须是对象')
  return value
}

function array(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) fail(where, '必须是数组')
  return value
}

function num(value: unknown, where: string, min?: number, max?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(where, '必须是有限数字')
  if (min !== undefined && value < min) fail(where, `不能小于 ${min}`)
  if (max !== undefined && value > max) fail(where, `不能大于 ${max}`)
  return value
}

function int(value: unknown, where: string, min: number, max: number): number {
  const parsed = num(value, where, min, max)
  if (!Number.isInteger(parsed)) fail(where, '必须是整数')
  return parsed
}

function text(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim() === '') fail(where, '必须是非空字符串')
  return value
}

function optionalText(value: unknown, where: string): string | undefined {
  if (value === undefined) return undefined
  return text(value, where)
}

function stringValue(value: unknown, where: string): string {
  if (typeof value !== 'string') fail(where, '必须是字符串')
  return value
}

function referenceIds(value: unknown, where: string): string[] {
  const values = array(value ?? [], where).map((item, index) => text(item, `${where}[${index}]`))
  if (values.length > SHOT_REFERENCE_LIMIT) fail(where, `最多 ${SHOT_REFERENCE_LIMIT} 个参考身份`)
  return values
}

function vec3(value: unknown, where: string): Vec3 {
  const node = record(value, where)
  return {
    x: num(node.x, `${where}.x`),
    y: num(node.y, `${where}.y`),
    z: num(node.z, `${where}.z`),
  }
}

const JOINTS: ReadonlySet<string> = new Set(MANNEQUIN_JOINTS)

function pose(value: unknown, where: string): Partial<Record<MannequinJoint, Vec3>> {
  const node = record(value, where)
  const out: Partial<Record<MannequinJoint, Vec3>> = {}
  for (const [joint, rotation] of Object.entries(node)) {
    if (!JOINTS.has(joint)) {
      fail(`${where}.${joint}`, `不是已知关节（可用：${MANNEQUIN_JOINTS.join('/')}）`)
    }
    out[joint as MannequinJoint] = vec3(rotation, `${where}.${joint}`)
  }
  return out
}

const IMPORTED_FORMATS: readonly ImportedSubjectFormat[] = ['glb', 'gltf', 'obj', 'fbx', 'stl', 'ply', 'dae']

function subject(value: unknown, where: string): Subject {
  const node = record(value, where)
  const kind = node.kind ?? 'mannequin'
  if (kind !== 'mannequin' && kind !== 'silverHairedGirl' && kind !== 'importedModel') {
    fail(`${where}.kind`, '只支持 mannequin、silverHairedGirl 或 importedModel')
  }
  const hidden = node.hiddenParts
  const hiddenParts =
    hidden === undefined
      ? undefined
      : array(hidden, `${where}.hiddenParts`).map((item, index) => {
          const name = text(item, `${where}.hiddenParts[${index}]`)
          if (!JOINTS.has(name)) fail(`${where}.hiddenParts[${index}]`, `不是已知关节（${name}）`)
          return name as MannequinJoint
        })
  const color = optionalText(node.color, `${where}.color`)
  const bodyOffsetY =
    node.bodyOffsetY === undefined ? undefined : num(node.bodyOffsetY, `${where}.bodyOffsetY`, -2, 2)
  let imported: Pick<Subject, 'modelId' | 'fileName' | 'format'> = {}
  if (kind === 'importedModel') {
    const modelId = text(node.modelId, `${where}.modelId`)
    const fileName = text(node.fileName, `${where}.fileName`)
    const format = node.format
    if (!IMPORTED_FORMATS.includes(format as ImportedSubjectFormat)) {
      fail(`${where}.format`, `只支持 ${IMPORTED_FORMATS.join('/')}`)
    }
    imported = { modelId, fileName, format: format as ImportedSubjectFormat }
  }
  return {
    id: text(node.id, `${where}.id`),
    name: text(node.name, `${where}.name`),
    kind,
    position: vec3(node.position, `${where}.position`),
    yaw: num(node.yaw ?? 0, `${where}.yaw`),
    pose: node.pose === undefined ? {} : pose(node.pose, `${where}.pose`),
    ...(hiddenParts === undefined ? {} : { hiddenParts }),
    ...(color === undefined ? {} : { color }),
    ...(bodyOffsetY === undefined ? {} : { bodyOffsetY }),
    ...imported,
  }
}

function shot(value: unknown, where: string, defaultGroupId: string): Shot {
  const node = record(value, where)
  const aspect = node.aspect ?? '16:9'
  if (!isShotAspect(aspect)) fail(`${where}.aspect`, `只支持 ${SHOT_ASPECTS.join('/')}`)
  const sourceGroupId = optionalText(node.sourceGroupId, `${where}.sourceGroupId`)
  return {
    id: text(node.id, `${where}.id`),
    label: text(node.label, `${where}.label`),
    height: num(node.height, `${where}.height`, -5, 50),
    azimuthDeg: num(node.azimuthDeg, `${where}.azimuthDeg`, -360, 360),
    elevationDeg: num(node.elevationDeg, `${where}.elevationDeg`, -80, 80),
    distance: num(node.distance, `${where}.distance`, 0.3, 200),
    target: vec3(node.target, `${where}.target`),
    fovDeg: num(node.fovDeg, `${where}.fovDeg`, 5, 140),
    aspect,
    ...(node.motion === undefined ? {} : { motion: motionOf(node.motion, `${where}.motion`) }),
    intent: stringValue(node.intent ?? '', `${where}.intent`),
    // 早期构建给未绑定机位写过 `sourceGroupId = sceneId`（v1/v2 没有这个字段，解析时也这样补）。
    // 那不是真实分镜：按"未绑定"读取，导出才不会显示假溯源。真实分组 id 不会等于 sceneId。
    ...(sourceGroupId !== undefined && sourceGroupId !== defaultGroupId
      ? { sourceGroupId }
      : {}),
    videoPrompt: stringValue(node.videoPrompt ?? '', `${where}.videoPrompt`),
    ...(node.imageAssetId === undefined ? {} : { imageAssetId: optionalText(node.imageAssetId, `${where}.imageAssetId`) }),
    referenceAssetIds: referenceIds(node.referenceAssetIds, `${where}.referenceAssetIds`),
  }
}

function isMotionEasing(value: unknown): value is MotionEasing {
  return typeof value === 'string' && (MOTION_EASINGS as readonly string[]).includes(value)
}

/** 视角参数（关键帧内部）：范围比 Shot 略宽，因为采样后的中间值也在里面流转。 */
function shotView(value: unknown, where: string): ShotView {
  const node = record(value, where)
  return {
    height: num(node.height, `${where}.height`, -5, 50),
    azimuthDeg: num(node.azimuthDeg, `${where}.azimuthDeg`, -360, 360),
    elevationDeg: num(node.elevationDeg, `${where}.elevationDeg`, -80, 80),
    distance: num(node.distance, `${where}.distance`, 0.3, 200),
    target: vec3(node.target, `${where}.target`),
    fovDeg: num(node.fovDeg, `${where}.fovDeg`, 5, 140),
  }
}

/**
 * 运镜校验：**宁可拒绝，也不静默修正**。
 *
 * 三件事必须成立，否则采样时会出现「时间往回跳」或「同一时刻两个位置」这种
 * 说不清的状态：帧数 1..120、时间严格递增且从 0 开始、总时长不超过 300 秒。
 */
function motionOf(value: unknown, where: string): CameraMotion {
  const node = record(value, where)
  const rawFrames = array(node.frames, `${where}.frames`)
  if (rawFrames.length === 0) fail(`${where}.frames`, '至少要有一帧（单帧表示固定机位）')
  if (rawFrames.length > MOTION_MAX_FRAMES) {
    fail(`${where}.frames`, `最多 ${MOTION_MAX_FRAMES} 帧（收到 ${rawFrames.length} 帧）`)
  }
  const frames = rawFrames.map((item, index) => {
    const frameWhere = `${where}.frames[${index}]`
    const frame = record(item, frameWhere)
    const easing = frame.easing ?? 'linear'
    if (!isMotionEasing(easing)) fail(`${frameWhere}.easing`, `只支持 ${MOTION_EASINGS.join('/')}`)
    return {
      time: num(frame.time, `${frameWhere}.time`, 0, MOTION_MAX_DURATION_S),
      easing,
      view: shotView(frame.view, `${frameWhere}.view`),
    }
  })
  if (frames[0]!.time !== 0) fail(`${where}.frames[0].time`, '第一帧必须从 0 开始')
  for (let index = 1; index < frames.length; index += 1) {
    if (frames[index]!.time <= frames[index - 1]!.time) {
      fail(`${where}.frames[${index}].time`, '关键帧时间必须严格递增')
    }
  }
  const preset = node.preset === undefined ? undefined : text(node.preset, `${where}.preset`)
  return { ...(preset === undefined ? {} : { preset }), frames }
}

export function isShotAspect(value: unknown): value is ShotAspect {
  return typeof value === 'string' && (SHOT_ASPECTS as readonly string[]).includes(value)
}

function lightCfg(value: unknown, where: string): LightCfg {
  const node = record(value, where)
  return {
    azimuthDeg: num(node.azimuthDeg, `${where}.azimuthDeg`, -360, 360),
    elevationDeg: num(node.elevationDeg, `${where}.elevationDeg`, -90, 90),
    color: text(node.color, `${where}.color`),
    intensity: num(node.intensity, `${where}.intensity`, 0, 20),
  }
}

function lights(value: unknown, where: string): LightSetup {
  const node = record(value, where)
  const rim = record(node.rim, `${where}.rim`)
  const ambient = record(node.ambient, `${where}.ambient`)
  return {
    key: lightCfg(node.key, `${where}.key`),
    rim: { ...lightCfg(node.rim, `${where}.rim`), enabled: rim.enabled === true },
    ambient: {
      color: text(ambient.color, `${where}.ambient.color`),
      intensity: num(ambient.intensity, `${where}.ambient.intensity`, 0, 20),
    },
  }
}

function landmark(value: unknown, where: string): Landmark {
  const node = record(value, where)
  return {
    id: text(node.id, `${where}.id`),
    label: text(node.label, `${where}.label`),
    position: vec3(node.position, `${where}.position`),
    size: num(node.size, `${where}.size`, 0.05, 20),
    color: text(node.color, `${where}.color`),
  }
}

function ref(value: unknown, where: string): RefImage {
  const node = record(value, where)
  const assetId = optionalText(node.assetId, `${where}.assetId`)
  return {
    id: text(node.id, `${where}.id`),
    name: text(node.name, `${where}.name`),
    ...(assetId === undefined ? {} : { assetId }),
    width: num(node.width, `${where}.width`, 1, 20000),
    height: num(node.height, `${where}.height`, 1, 20000),
  }
}

function uniqueIds(items: readonly { id: string }[], where: string): void {
  const seen = new Set<string>()
  for (const item of items) {
    if (seen.has(item.id)) fail(where, `出现重复 id「${item.id}」（id 必须唯一）`)
    seen.add(item.id)
  }
}

/**
 * 手写校验器：不引 zod（那份依赖只存在于上游 Vue 编辑器里，本项目不装）。
 *
 * 原则：**宁可拒绝，也不静默修正**。任何一处不符就抛错并带上路径，
 * 上层把消息原样展示，绝不用「猜一个默认值」把坏文档洗成能跑的文档。
 */
export function parseSceneDoc(value: unknown): Director3DSceneDoc {
  const root = record(value, '')
  if (root.version !== 1 && root.version !== 2 && root.version !== CURRENT_SCENE_VERSION) {
    fail('version', `只支持 1、2 或 ${CURRENT_SCENE_VERSION}`)
  }
  const sceneId = text(root.sceneId, 'sceneId')
  const stage = record(root.stage, 'stage')
  const landmarks = array(stage.landmarks ?? [], 'stage.landmarks').map((item, index) =>
    landmark(item, `stage.landmarks[${index}]`),
  )
  uniqueIds(landmarks, 'stage.landmarks')
  const subjects = array(root.subjects, 'subjects').map((item, index) =>
    subject(item, `subjects[${index}]`),
  )
  uniqueIds(subjects, 'subjects')
  const shots = array(root.shots, 'shots').map((item, index) => shot(item, `shots[${index}]`, sceneId))
  uniqueIds(shots, 'shots')
  const activeShotId = root.activeShotId === undefined
    ? (shots[0]?.id ?? '')
    : text(root.activeShotId, 'activeShotId')
  if (shots.length > 0 && !shots.some((shot) => shot.id === activeShotId)) {
    fail('activeShotId', '必须指向已有镜头')
  }
  const refs =
    root.refs === undefined
      ? []
      : array(root.refs, 'refs').map((item, index) => ref(item, `refs[${index}]`))
  uniqueIds(refs, 'refs')
  return {
    version: CURRENT_SCENE_VERSION,
    revision: int(root.revision ?? 0, 'revision', 0, Number.MAX_SAFE_INTEGER),
    sceneId,
    activeShotId,
    stage: {
      gridSize: num(stage.gridSize, 'stage.gridSize', 1, 200),
      landmarks,
    },
    subjects,
    shots,
    lights: lights(root.lights, 'lights'),
    refs,
  }
}
