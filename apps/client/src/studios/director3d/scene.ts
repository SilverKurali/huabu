/**
 * 场景文档的构造与纯函数改写（不 import three，可单独测）。
 *
 * 所有改写都返回**新文档**并把 `revision + 1`：
 *   - 界面每次拖动都产出新文档，旧文档仍是合法快照；
 *   - Agent（阶段 4）以后要按 revision 判断「我读到的文档还是不是当前文档」。
 */
import type { DirectorShotContext } from '../types.js'
import { findPosePreset, presetPose } from './pose.js'
import { motionForPreset, shotViewOf } from './motion.js'
import { parseDirectorShotContext } from './shotContext.js'
import type {
  Director3DSceneDoc,
  Landmark,
  LightSetup,
  MannequinJoint,
  Shot,
  ShotId,
  Subject,
  Vec3,
} from './types.js'
import { MANNEQUIN_JOINTS, SUBJECT_CHEST_HEIGHT, CURRENT_SCENE_VERSION } from './types.js'

export const DEFAULT_GRID_SIZE = 10
export const DEFAULT_AZIMUTH_DEG = 0
export const DEFAULT_ELEVATION_DEG = 6
export const DEFAULT_DISTANCE_M = 5
export const DEFAULT_CAMERA_HEIGHT_M = 1.4
export const DEFAULT_FOV_DEG = 50

/** 主光从左前上方打下来，轮廓光从右后方；这是最常见的三点布光起步位。 */
export function defaultLights(): LightSetup {
  return {
    key: { azimuthDeg: -35, elevationDeg: 45, color: '#fff4e6', intensity: 2.2 },
    rim: { azimuthDeg: 150, elevationDeg: 30, color: '#cfe4ff', intensity: 0.9, enabled: true },
    ambient: { color: '#8fa0b8', intensity: 0.55 },
  }
}

export function defaultSubject(id = 'A', name = '银发少女'): Subject {
  return {
    id,
    name,
    kind: 'silverHairedGirl',
    position: { x: 0, y: 0, z: 0 },
    yaw: 0,
    pose: {},
  }
}

/** 默认机位：机位在角色正前方 5 米、高 1.4 米、看胸口。未绑定分镜，所以没有 sourceGroupId。 */
export function defaultShot(id = 'S01-01', label = '正面中景'): Shot {
  return {
    id,
    label,
    height: DEFAULT_CAMERA_HEIGHT_M,
    azimuthDeg: DEFAULT_AZIMUTH_DEG,
    elevationDeg: DEFAULT_ELEVATION_DEG,
    distance: DEFAULT_DISTANCE_M,
    target: { x: 0, y: SUBJECT_CHEST_HEIGHT, z: 0 },
    fovDeg: DEFAULT_FOV_DEG,
    aspect: '16:9',
    intent: '',
    videoPrompt: '',
    referenceAssetIds: [],
  }
}

export function defaultLandmark(): Landmark {
  return { id: 'L1', label: '舞台中心', position: { x: 0, y: 0, z: 0 }, size: 1, color: '#3aa0ff' }
}

/** 空场景：一个静态人物、一个机位、一组灯、一块地面标记。sceneId 不是分镜身份。 */
export function createEmptyScene(sceneId = 'scene-1'): Director3DSceneDoc {
  return {
    version: CURRENT_SCENE_VERSION,
    revision: 0,
    sceneId,
    activeShotId: 'S01-01',
    stage: { gridSize: DEFAULT_GRID_SIZE, landmarks: [defaultLandmark()] },
    subjects: [defaultSubject()],
    shots: [defaultShot()],
    lights: defaultLights(),
    refs: [],
  }
}

function bump(doc: Director3DSceneDoc): Pick<Director3DSceneDoc, 'revision'> {
  return { revision: doc.revision + 1 }
}

export function patchSubject(
  doc: Director3DSceneDoc,
  subjectId: string,
  patch: Partial<Subject>,
): Director3DSceneDoc {
  let hit = false
  const subjects = doc.subjects.map((item) => {
    if (item.id !== subjectId) return item
    hit = true
    return { ...item, ...patch }
  })
  if (!hit) throw new Error(`场景里没有主体 ${subjectId}`)
  return { ...doc, ...bump(doc), subjects }
}

export function patchShot(
  doc: Director3DSceneDoc,
  shotId: string,
  patch: Partial<Shot>,
): Director3DSceneDoc {
  let hit = false
  const shots = doc.shots.map((item) => {
    if (item.id !== shotId) return item
    hit = true
    return { ...item, ...patch }
  })
  if (!hit) throw new Error(`场景里没有机位 ${shotId}`)
  return { ...doc, ...bump(doc), shots }
}

/** 拖人偶：只改地面上的 x/z，高度由「脚底贴地」这条规矩固定。 */
export function moveSubjectOnGround(
  doc: Director3DSceneDoc,
  subjectId: string,
  x: number,
  z: number,
): Director3DSceneDoc {
  const position: Vec3 = { x, y: 0, z }
  return patchSubject(doc, subjectId, { position })
}

/** 拖机位：改方位角/仰角（度），距离与高度保持不变。 */
export function orbitShot(
  doc: Director3DSceneDoc,
  shotId: string,
  azimuthDeg: number,
  elevationDeg: number,
): Director3DSceneDoc {
  return patchShot(doc, shotId, {
    azimuthDeg: clamp(azimuthDeg, -360, 360),
    elevationDeg: clamp(elevationDeg, -80, 80),
  })
}

export function patchLights(doc: Director3DSceneDoc, patch: Partial<LightSetup>): Director3DSceneDoc {
  return { ...doc, ...bump(doc), lights: { ...doc.lights, ...patch } }
}

function requireMannequin(doc: Director3DSceneDoc, subjectId: string): Subject {
  const subject = doc.subjects.find((item) => item.id === subjectId)
  if (!subject) throw new Error(`场景里没有主体 ${subjectId}`)
  if (subject.kind !== 'mannequin') {
    throw new Error('静态 GLB 没有骨骼或动画，不能设置关节姿势；请显式切换为关节示意人偶')
  }
  return subject
}

/** 换姿势预设：整套覆盖 pose，同时把「整体升降」一起设好（坐姿要落胯）。 */
export function setPosePreset(
  doc: Director3DSceneDoc,
  subjectId: string,
  presetId: string,
): Director3DSceneDoc {
  requireMannequin(doc, subjectId)
  const preset = findPosePreset(presetId)
  if (!preset) throw new Error(`没有姿势预设 ${presetId}`)
  return patchSubject(doc, subjectId, {
    pose: presetPose(preset),
    bodyOffsetY: preset.bodyOffsetY,
  })
}

/** 拖单个关节：只改那一个关节的局部欧拉角（弧度），其余关节原样保留。 */
export function setJointRotation(
  doc: Director3DSceneDoc,
  subjectId: string,
  joint: MannequinJoint,
  rotation: Vec3,
): Director3DSceneDoc {
  const subject = requireMannequin(doc, subjectId)
  if (!MANNEQUIN_JOINTS.includes(joint)) throw new Error(`未知关节 ${joint}`)
  const pose = { ...subject.pose, [joint]: rotation }
  return patchSubject(doc, subjectId, { pose })
}

/** 下一个机位号：S01-01 / S01-02 ……（跳号按实际占用算，不重复）。 */
export function nextShotId(doc: Pick<Director3DSceneDoc, 'shots'>): ShotId {
  const used = new Set(doc.shots.map((item) => item.id))
  let index = doc.shots.length + 1
  let id = `S01-${String(index).padStart(2, '0')}`
  while (used.has(id)) {
    index += 1
    id = `S01-${String(index).padStart(2, '0')}`
  }
  return id
}

/** 追加一个机位（默认沿用标准中景参数）。 */
export function addShot(doc: Director3DSceneDoc, shot?: Shot): Director3DSceneDoc {
  const id = shot ? shot.id : nextShotId(doc)
  if (doc.shots.some((item) => item.id === id)) throw new Error(`场景里已经有机位 ${id}`)
  const created = shot ?? defaultShot(id, `机位 ${doc.shots.length + 1}`)
  return { ...doc, ...bump(doc), activeShotId: created.id, shots: [...doc.shots, created] }
}

/**
 * 四个常用机位（同一场景、同一个人偶，只换机位）：
 * 正面中景 / 右侧 3/4 / 高位俯拍 / 背面全景。
 */
export function fourCameraShots(): Shot[] {
  return [
    { ...defaultShot('S01-01', '正面中景') },
    { ...defaultShot('S01-02', '右侧 3/4'), azimuthDeg: 45, distance: 4, height: 1.3 },
    {
      ...defaultShot('S01-03', '高位俯拍'),
      azimuthDeg: 20,
      elevationDeg: 35,
      distance: 6,
      height: 3.2,
      fovDeg: 40,
    },
    { ...defaultShot('S01-04', '背面全景'), azimuthDeg: 180, distance: 6, height: 1.5, fovDeg: 40 },
  ]
}

/** 补足到四机位（已有同号机位就跳过，不覆盖用户改过的参数）。 */
export function ensureFourShots(doc: Director3DSceneDoc): Director3DSceneDoc {
  if (doc.shots.length >= 4) return doc
  const shots = [...doc.shots]
  for (const shot of fourCameraShots()) {
    if (shots.length >= 4) break
    if (shots.some((item) => item.id === shot.id)) continue
    shots.push(shot)
  }
  return { ...doc, ...bump(doc), shots }
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

/** 弧度 → 度（界面显示用）。 */
export function toDeg(rad: number): number {
  return (rad * 180) / Math.PI
}

/** 度 → 弧度（文档 / three 之间转换）。 */
export function toRad(deg: number): number {
  return (deg * Math.PI) / 180
}

/** 去掉运镜（回到静态机位）：显式重建对象，不靠展开语法留一个 `motion: undefined` 的键。 */
function withoutMotion(shot: Shot): Shot {
  const { motion: _motion, ...rest } = shot
  return rest
}

/**
 * 给机位换运镜：`presetId` 为 null 表示回到静态机位。
 *
 * 预设只按**当前机位参数**生成关键帧（起点 = 现在的机位），所以"选了环绕"
 * 总是从用户当前看到的构图开始转，而不是跳到一个跟当前无关的位置。
 */
export function setShotMotion(
  doc: Director3DSceneDoc,
  shotId: ShotId,
  presetId: string | null,
): Director3DSceneDoc {
  const shot = doc.shots.find((item) => item.id === shotId)
  if (!shot) throw new Error(`场景里没有机位 ${shotId}`)
  const motion = presetId === null ? null : motionForPreset(shotViewOf(shot), presetId)
  if (presetId !== null && motion === null) throw new Error(`没有这个运镜预设 ${presetId}`)
  return {
    ...doc,
    ...bump(doc),
    shots: doc.shots.map((item) =>
      item.id !== shotId ? item : motion === null ? withoutMotion(item) : { ...item, motion },
    ),
  }
}

export type CreativeShotPreset =
  | 'close' | 'medium' | 'wide'
  | 'front' | 'side' | 'back'
  | 'level' | 'high'
  | 'fixed' | 'push' | 'orbit'

export function applyCreativePreset(
  doc: Director3DSceneDoc,
  shotId: ShotId,
  preset: CreativeShotPreset,
): Director3DSceneDoc {
  if (preset === 'fixed') return setShotMotion(doc, shotId, null)
  if (preset === 'push') return setShotMotion(doc, shotId, 'push-in')
  if (preset === 'orbit') return setShotMotion(doc, shotId, 'orbit')
  const patch: Partial<Shot> = preset === 'close'
    ? { distance: 2 }
    : preset === 'medium'
      ? { distance: 5 }
      : preset === 'wide'
        ? { distance: 8, fovDeg: 40 }
        : preset === 'front'
          ? { azimuthDeg: 0 }
          : preset === 'side'
            ? { azimuthDeg: 90 }
            : preset === 'back'
              ? { azimuthDeg: 180 }
              : preset === 'level'
                ? { elevationDeg: 0 }
                : { elevationDeg: 35 }
  return patchShot(doc, shotId, patch)
}

/**
 * 接纳分镜上下文并绑定到镜头。
 *
 * 校验走宿主与 iframe 共用的那一份口径（UUID 素材身份、去重、上限）；通过后用的是
 * **规整后的上下文**，这样 `shot.get` 回读与宿主送入的逐字段相同。
 */
export function applyDirectorShotContext(
  doc: Director3DSceneDoc,
  context: DirectorShotContext,
): Director3DSceneDoc {
  const reading = parseDirectorShotContext(context)
  if (!reading.ok) throw new Error(reading.message)
  const bound = reading.context
  const existingIndex = doc.shots.findIndex((shot) => shot.sourceGroupId === bound.groupId)
  if (doc.shots.some((shot, index) => index !== existingIndex && shot.id === bound.shotId)) {
    throw new Error(`镜头 ${bound.shotId} 已属于其它分镜组`)
  }
  const base = existingIndex >= 0 ? doc.shots[existingIndex]! : defaultShot(bound.shotId, bound.title)
  const updated: Shot = {
    ...base,
    id: bound.shotId,
    label: bound.title,
    intent: bound.intent,
    sourceGroupId: bound.groupId,
    videoPrompt: bound.videoPrompt,
    imageAssetId: bound.imageAssetId,
    referenceAssetIds: [...bound.referenceAssetIds],
  }
  if (existingIndex < 0) return addShot(doc, updated)
  return {
    ...doc,
    ...bump(doc),
    activeShotId: updated.id,
    shots: doc.shots.map((shot, index) => index === existingIndex ? updated : shot),
  }
}
