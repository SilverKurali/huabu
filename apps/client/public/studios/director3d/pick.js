/* eslint-disable */
/*
 * 本文件是生成物，请勿手改。
 * 源码：apps/client/src/studios/director3d/pick.ts
 * 生成：node integrations/studios/build-bridges.mjs
 * 说明：3D 导演台：three.js 在页面内本地渲染站位/机位，导出 PNG 字节回传画布。
 *       不发任何网络请求，不携带任何凭证。
 */
/**
 * 拖关节：从画面里点中哪个关节、拖动多少度。
 *
 * 拾取完全靠 three 的 Raycaster（纯数学，不需要 WebGL 上下文），所以这段能在
 * jsdom 里用真实场景测：建舞台 → 建相机 → 朝人偶胸口发一条射线 → 必须命中某个关节。
 */
import { Raycaster, Vector2 } from 'three';
/** 指针坐标 → 归一化设备坐标（-1..1，y 向上）。画布必须用 rect 里的实际显示尺寸。 */
export function pointerToNdc(rect, clientX, clientY) {
    const width = rect.width > 0 ? rect.width : 1;
    const height = rect.height > 0 ? rect.height : 1;
    return {
        x: ((clientX - rect.left) / width) * 2 - 1,
        y: -(((clientY - rect.top) / height) * 2 - 1),
    };
}
/** 从命中网格往上找关节标记，再往上找它属于哪个人偶。 */
function describeHit(node) {
    let joint;
    let subjectId;
    let cursor = node;
    while (cursor) {
        if (!joint && typeof cursor.userData.joint === 'string') {
            joint = cursor.userData.joint;
        }
        if (typeof cursor.userData.threeJsonId === 'string') {
            subjectId = cursor.userData.threeJsonId;
            break;
        }
        cursor = cursor.parent;
    }
    return { joint, subjectId };
}
/**
 * 拾取关节。点空处（网格、地面、背景）返回 null，调用方据此退回「转机位」。
 */
export function pickJoint(options) {
    // 拾取前必须把世界矩阵刷新一遍：改完姿势就地渲染时矩阵是对的，
    // 但刚建好的舞台还没走过 renderer.render()，不刷新会因为矩阵是单位阵而打空。
    options.scene.updateMatrixWorld(true);
    const raycaster = options.raycaster ?? new Raycaster();
    raycaster.setFromCamera(new Vector2(options.ndc.x, options.ndc.y), options.camera);
    const intersections = raycaster.intersectObjects(options.scene.children, true);
    for (const hit of intersections) {
        const { joint, subjectId } = describeHit(hit.object);
        if (joint && subjectId)
            return { subjectId, joint, distance: hit.distance };
    }
    return null;
}
/** 拖动灵敏度：1 像素 ≈ 0.5°，够细也够快。 */
export const JOINT_DRAG_DEG_PER_PIXEL = 0.5;
/**
 * 拖动 → 新欧拉角（弧度）。
 *
 * 横向拖动绕 Y（左右摆），纵向拖动绕 X（前后抬落），Z 不动——
 * 只给两个自由度，是为了让「摆一个能看的姿势」不需要先理解万向节。
 */
export function eulerFromDrag(start, dxPixels, dyPixels) {
    const perPixel = (JOINT_DRAG_DEG_PER_PIXEL * Math.PI) / 180;
    return {
        x: round(start.x - dyPixels * perPixel),
        y: round(start.y + dxPixels * perPixel),
        z: start.z,
    };
}
function round(value) {
    return Math.round(value * 1e4) / 1e4;
}
