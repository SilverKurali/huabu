/* eslint-disable */
/*
 * 本文件是生成物，请勿手改。
 * 源码：apps/client/src/studios/director3d/lighting.ts
 * 生成：node integrations/studios/build-bridges.mjs
 * 说明：3D 导演台：three.js 在页面内本地渲染站位/机位，导出 PNG 字节回传画布。
 *       不发任何网络请求，不携带任何凭证。
 */
const DEG = Math.PI / 180;
const RAD = 180 / Math.PI;
/** 目标 → 灯 的单位向量（灯挂在哪个方向）。 */
export function lightVector(cfg) {
    const az = cfg.azimuthDeg * DEG;
    const el = cfg.elevationDeg * DEG;
    return {
        x: Math.cos(el) * Math.sin(az),
        y: Math.sin(el),
        z: Math.cos(el) * Math.cos(az),
    };
}
/** 灯 → 目标 的单位向量（光实际照过来的方向），与上游 getLightingDirection 同口径。 */
export function lightDirection(cfg) {
    const vector = lightVector(cfg);
    return { x: -vector.x, y: -vector.y, z: -vector.z };
}
/**
 * 反算：把「灯 → 目标」方向还原成方位角/仰角。
 *
 * 退化情况（方向朝正上或正下）方位角无意义，保留传入的 `fallbackAzimuthDeg`，
 * 免得滑块在极端位置自己跳到 0。
 */
export function lightAngles(direction, fallbackAzimuthDeg = 0) {
    const length = Math.hypot(direction.x, direction.y, direction.z);
    if (!Number.isFinite(length) || length < 1e-9) {
        return { azimuthDeg: fallbackAzimuthDeg, elevationDeg: 0 };
    }
    const unit = { x: direction.x / length, y: direction.y / length, z: direction.z / length };
    const elevationDeg = Math.asin(clampUnit(-unit.y)) * RAD;
    const horizontal = Math.hypot(unit.x, unit.z);
    if (horizontal < 1e-9) {
        return { azimuthDeg: fallbackAzimuthDeg, elevationDeg };
    }
    const azimuthDeg = Math.atan2(-unit.x, -unit.z) * RAD;
    return { azimuthDeg, elevationDeg };
}
/** 面板上就这么宽：仰角别到正下方（会照到地板反面）。 */
export const KEY_LIGHT_AZIMUTH_RANGE = [-180, 180];
export const KEY_LIGHT_ELEVATION_RANGE = [-10, 85];
function clampUnit(value) {
    return Math.min(1, Math.max(-1, value));
}
