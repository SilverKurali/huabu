/**
 * 机位数学：方位角/仰角 → 相机世界坐标 → 画面 u/v。
 *
 * 这里**不 import three**：纯函数最好测，且 iframe 侧与宿主侧都能用。
 *
 * 约定（与 mannequin.ts 同一套坐标系）：
 *   - 右手系，+Y 向上，+Z 是角色正面，+X 是角色自身左侧；
 *   - 方位角 0° = 机位在 +Z 侧（正对角色脸）；从上方看顺时针为正，
 *     所以 90° 在 +X 侧，180° 在 -Z 侧（背面）；
 *   - 仰角 > 0 = 相机抬高往下看。
 */
import {
  SHOT_ASPECT_RATIO,
  SUBJECT_CHEST_HEIGHT,
  type Director3DSceneDoc,
  type ScreenPlacement,
  type Shot,
  type ShotView,
  type Subject,
  type Vec3,
} from './types.js'

const DEG = Math.PI / 180

/** 人偶默认身高（米），用来把屏幕尺寸换算成「占画面多少」。 */
export const MANNEQUIN_HEIGHT = 1.8

/**
 * 拖画面转机位的灵敏度：1 像素 = 多少度。
 *
 * 用户手感没法在这台机器上验（jsdom 无 WebGL、也没装 playwright），所以把它做成
 * 有名字的常量并写进 limitations：嫌太快改成 0.25，嫌太慢改成 1。
 */
export const ORBIT_DEG_PER_PIXEL = 0.4

/** 滚轮每格推拉多远（米）。同样写进 limitations，嫌慢可以调大。 */
export const ORBIT_ZOOM_STEP_M = 0.4

/**
 * 机位 → 相机世界坐标。
 *
 *   r = distance · cos(仰角)        —— 水平半径（仰角越大越靠近目标）
 *   x = target.x + r · sin(方位角)
 *   y = height   + distance · sin(仰角)
 *   z = target.z + r · cos(方位角)
 *
 * 仰角为 0 时 y 就等于 height、水平距离等于 distance，
 * 于是 azimuth 0/90/180 分别落在 (0,·,+d) / (+d,·,0) / (0,·,-d)。
 */
export function shotCameraPosition(shot: Shot): Vec3 {
  return cameraPositionFromView({
    height: shot.height,
    azimuthDeg: shot.azimuthDeg,
    elevationDeg: shot.elevationDeg,
    distance: shot.distance,
    target: shot.target,
    fovDeg: shot.fovDeg,
  })
}

/**
 * 视角参数 → 相机世界坐标（与 shotCameraPosition 同一套公式）。
 *
 * 单独拿出来是因为运镜采样出来的中间态只有视角参数、没有完整 Shot：
 * 参数空间插值的结果要能直接换算出坐标，才能断言「t 时刻机位在哪」。
 */
export function cameraPositionFromView(view: ShotView): Vec3 {
  const azimuth = view.azimuthDeg * DEG
  const elevation = view.elevationDeg * DEG
  const radius = view.distance * Math.cos(elevation)
  return {
    x: view.target.x + radius * Math.sin(azimuth),
    y: view.height + view.distance * Math.sin(elevation),
    z: view.target.z + radius * Math.cos(azimuth),
  }
}

/** 相机到目标的方向（单位向量）。目标与相机重合时退化为 -Z。 */
export function shotForward(shot: Shot): Vec3 {
  const eye = shotCameraPosition(shot)
  return normalize({
    x: shot.target.x - eye.x,
    y: shot.target.y - eye.y,
    z: shot.target.z - eye.z,
  })
}

function normalize(v: Vec3): Vec3 {
  const length = Math.hypot(v.x, v.y, v.z)
  if (length < 1e-9) return { x: 0, y: 0, z: -1 }
  return { x: v.x / length, y: v.y / length, z: v.z / length }
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

const WORLD_UP: Vec3 = { x: 0, y: 1, z: 0 }

/** 相机的右/上基向量（与 three 的 lookAt 同一套：right = forward × up）。 */
export function shotBasis(shot: Shot): { right: Vec3; up: Vec3; forward: Vec3 } {
  const forward = shotForward(shot)
  let right = cross(forward, WORLD_UP)
  // 正对上/正对下的退化情况：任选一个与世界坐标轴对齐的右向量
  if (Math.hypot(right.x, right.y, right.z) < 1e-6) right = { x: 1, y: 0, z: 0 }
  return { right: normalize(right), up: normalize(cross(right, forward)), forward }
}

export interface ProjectedPoint {
  /** 0..1，左→右 */
  u: number
  /** 0..1，上→下 */
  v: number
  /** 沿视线方向的深度（米）；<= 0 表示在相机背后 */
  depth: number
}

/** 世界坐标点 → 画面归一化坐标（不进画布的派生值）。 */
export function projectWorldToScreen(shot: Shot, point: Vec3): ProjectedPoint {
  const eye = shotCameraPosition(shot)
  const { right, up, forward } = shotBasis(shot)
  const rel: Vec3 = { x: point.x - eye.x, y: point.y - eye.y, z: point.z - eye.z }
  const depth = dot(rel, forward)
  if (depth <= 1e-6) return { u: 0.5, v: 0.5, depth }
  const halfFov = Math.tan((shot.fovDeg * DEG) / 2)
  const aspect = SHOT_ASPECT_RATIO[shot.aspect]
  const ndcX = dot(rel, right) / depth / (halfFov * aspect)
  const ndcY = dot(rel, up) / depth / halfFov
  return { u: (ndcX + 1) / 2, v: (1 - ndcY) / 2, depth }
}

/** 主体的胸口点（默认观察目标）。 */
export function subjectChest(subject: Subject): Vec3 {
  return {
    x: subject.position.x,
    y: subject.position.y + SUBJECT_CHEST_HEIGHT,
    z: subject.position.z,
  }
}

/** 主体在某个机位画面里的位置与大小（派生，不落库）。 */
export function subjectScreenPlacement(shot: Shot, subject: Subject): ScreenPlacement {
  const point = projectWorldToScreen(shot, subjectChest(subject))
  const halfFov = Math.tan((shot.fovDeg * DEG) / 2)
  // 身高占画面高度：1 / (2·depth·tan(fov/2))，再乘「画高的 1/3 记为 1」这个刻度
  const scale = point.depth > 0 ? MANNEQUIN_HEIGHT / (2 * point.depth * halfFov) / (1 / 3) : 0
  const inside = point.u >= 0 && point.u <= 1 && point.v >= 0 && point.v <= 1
  return {
    subjectId: subject.id,
    u: point.u,
    v: point.v,
    scale,
    visible: point.depth > 0 && inside,
  }
}

/** 整个场景里所有主体在某个机位画面里的位置（派生，不落库）。 */
export function sceneScreenPlacements(
  doc: Pick<Director3DSceneDoc, 'subjects'>,
  shot: Shot,
): ScreenPlacement[] {
  return doc.subjects.map((item) => subjectScreenPlacement(shot, item))
}

/** 找机位；找不到就抛中文错（调用方直接展示）。 */
export function requireShot(doc: Pick<Director3DSceneDoc, 'shots'>, shotId: string): Shot {
  const found = doc.shots.find((item) => item.id === shotId)
  if (!found) throw new Error(`场景里没有机位 ${shotId}`)
  return found
}

/** 找主体；找不到就抛中文错。 */
export function requireSubject(
  doc: Pick<Director3DSceneDoc, 'subjects'>,
  subjectId: string,
): Subject {
  const found = doc.subjects.find((item) => item.id === subjectId)
  if (!found) throw new Error(`场景里没有主体 ${subjectId}`)
  return found
}
