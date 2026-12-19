/** 放置模式下的边缘自动平移计算（纯函数，便于测试对称性）。 */

export const PAN_SPEED = 10 // 每 60fps 帧的最大位移（屏幕像素）
const EDGE_RATIO = 0.09
const EDGE_MIN = 56
const EDGE_MAX = 120

export interface Rect {
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
}

export function edgeZones(rect: Rect): { zoneX: number; zoneY: number } {
  return {
    zoneX: Math.min(EDGE_MAX, Math.max(EDGE_MIN, rect.width * EDGE_RATIO)),
    zoneY: Math.min(EDGE_MAX, Math.max(EDGE_MIN, rect.height * EDGE_RATIO)),
  }
}

/** 返回本帧应施加的画布位移（屏幕像素）。四方向对称，对角线归一化。 */
export function computePan(
  cursor: { x: number; y: number },
  rect: Rect,
): { dx: number; dy: number } {
  const { zoneX, zoneY } = edgeZones(rect)
  let dx = 0
  let dy = 0

  if (cursor.x < rect.left + zoneX) {
    dx = PAN_SPEED * (1 - (cursor.x - rect.left) / zoneX)
  } else if (cursor.x > rect.right - zoneX) {
    dx = -PAN_SPEED * (1 - (rect.right - cursor.x) / zoneX)
  }

  if (cursor.y < rect.top + zoneY) {
    dy = PAN_SPEED * (1 - (cursor.y - rect.top) / zoneY)
  } else if (cursor.y > rect.bottom - zoneY) {
    dy = -PAN_SPEED * (1 - (rect.bottom - cursor.y) / zoneY)
  }

  // 对角线方向归一化，避免斜推速度是单方向的 √2 倍
  const len = Math.hypot(dx, dy)
  if (len > PAN_SPEED) {
    dx = (dx / len) * PAN_SPEED
    dy = (dy / len) * PAN_SPEED
  }

  return { dx, dy }
}
