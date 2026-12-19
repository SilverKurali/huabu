/**
 * 灯光方向：面板上的方位角/仰角 ↔ 世界方向向量，只走这一处换算。
 *
 * 口径与上游 `getSceneLighting` 一致（也与机位同一套角度约定）：
 *   `azimuthDeg = 0` 灯在角色正前方（+Z），`90` 在角色左侧（+X），正值顺时针；
 *   `elevationDeg > 0` 灯在高处。
 * 两者互逆：`lightAngles(lightDirection(cfg))` 必须还原原角度，否则拖滑块时灯会跳。
 */
import type { LightCfg, Vec3 } from './types.js'

const DEG = Math.PI / 180
const RAD = 180 / Math.PI

/** 目标 → 灯 的单位向量（灯挂在哪个方向）。 */
export function lightVector(cfg: Pick<LightCfg, 'azimuthDeg' | 'elevationDeg'>): Vec3 {
  const az = cfg.azimuthDeg * DEG
  const el = cfg.elevationDeg * DEG
  return {
    x: Math.cos(el) * Math.sin(az),
    y: Math.sin(el),
    z: Math.cos(el) * Math.cos(az),
  }
}

/** 灯 → 目标 的单位向量（光实际照过来的方向），与上游 getLightingDirection 同口径。 */
export function lightDirection(cfg: Pick<LightCfg, 'azimuthDeg' | 'elevationDeg'>): Vec3 {
  const vector = lightVector(cfg)
  return { x: -vector.x, y: -vector.y, z: -vector.z }
}

/**
 * 反算：把「灯 → 目标」方向还原成方位角/仰角。
 *
 * 退化情况（方向朝正上或正下）方位角无意义，保留传入的 `fallbackAzimuthDeg`，
 * 免得滑块在极端位置自己跳到 0。
 */
export function lightAngles(
  direction: Vec3,
  fallbackAzimuthDeg = 0,
): { azimuthDeg: number; elevationDeg: number } {
  const length = Math.hypot(direction.x, direction.y, direction.z)
  if (!Number.isFinite(length) || length < 1e-9) {
    return { azimuthDeg: fallbackAzimuthDeg, elevationDeg: 0 }
  }
  const unit: Vec3 = { x: direction.x / length, y: direction.y / length, z: direction.z / length }
  const elevationDeg = Math.asin(clampUnit(-unit.y)) * RAD
  const horizontal = Math.hypot(unit.x, unit.z)
  if (horizontal < 1e-9) {
    return { azimuthDeg: fallbackAzimuthDeg, elevationDeg }
  }
  const azimuthDeg = Math.atan2(-unit.x, -unit.z) * RAD
  return { azimuthDeg, elevationDeg }
}

/** 面板上就这么宽：仰角别到正下方（会照到地板反面）。 */
export const KEY_LIGHT_AZIMUTH_RANGE: readonly [number, number] = [-180, 180]
export const KEY_LIGHT_ELEVATION_RANGE: readonly [number, number] = [-10, 85]

function clampUnit(value: number): number {
  return Math.min(1, Math.max(-1, value))
}
