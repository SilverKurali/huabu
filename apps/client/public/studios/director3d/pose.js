/* eslint-disable */
/*
 * 本文件是生成物，请勿手改。
 * 源码：apps/client/src/studios/director3d/pose.ts
 * 生成：node integrations/studios/build-bridges.mjs
 * 说明：3D 导演台：three.js 在页面内本地渲染站位/机位，导出 PNG 字节回传画布。
 *       不发任何网络请求，不携带任何凭证。
 */
/**
 * 五个预设。哪一条都可以照着自己的身体比一下：
 * 站姿全零；坐姿是「大腿抬平 + 小腿垂下 + 整体落胯」；
 * 抱臂是「上臂前抬 + 前臂内收」；举手是「单臂抬到接近竖直」。
 */
export const POSE_PRESETS = [
    { id: 'stand', label: '站姿', degrees: {}, bodyOffsetY: 0 },
    {
        id: 'sit',
        label: '坐姿（无椅，落胯）',
        degrees: {
            spine: { x: -6 },
            leftHip: { x: -85 },
            rightHip: { x: -85 },
            leftKnee: { x: 85 },
            rightKnee: { x: 85 },
            leftShoulder: { x: -12 },
            rightShoulder: { x: -12 },
            leftElbow: { x: -25 },
            rightElbow: { x: -25 },
        },
        bodyOffsetY: -0.45,
    },
    {
        id: 'walk',
        label: '走姿',
        degrees: {
            leftHip: { x: -26 },
            rightHip: { x: 22 },
            leftKnee: { x: 14 },
            rightKnee: { x: 28 },
            leftShoulder: { x: -22 },
            rightShoulder: { x: 20 },
            leftElbow: { x: -14 },
            rightElbow: { x: -10 },
        },
        bodyOffsetY: 0,
    },
    {
        id: 'crossed',
        label: '抱臂',
        degrees: {
            leftShoulder: { x: -72, z: 18 },
            rightShoulder: { x: -72, z: -18 },
            leftElbow: { x: -88 },
            rightElbow: { x: -88 },
        },
        bodyOffsetY: 0,
    },
    {
        id: 'raise',
        label: '举手',
        degrees: {
            rightShoulder: { x: -168 },
            rightElbow: { x: -6 },
            leftShoulder: { x: -8 },
        },
        bodyOffsetY: 0,
    },
];
/** 度 → 弧度，缺省分量补 0（预设里只写要动的那一两个轴）。 */
export function degreesToPose(degrees) {
    const pose = {};
    for (const [joint, rotation] of Object.entries(degrees)) {
        pose[joint] = {
            x: ((rotation?.x ?? 0) * Math.PI) / 180,
            y: ((rotation?.y ?? 0) * Math.PI) / 180,
            z: ((rotation?.z ?? 0) * Math.PI) / 180,
        };
    }
    return pose;
}
/** 预设 → 可直接写进文档的 pose。 */
export function presetPose(preset) {
    return degreesToPose(preset.degrees);
}
export function findPosePreset(id) {
    return POSE_PRESETS.find((item) => item.id === id);
}
/**
 * 反查当前姿势对应哪个预设（界面里把下拉框拨到那一项）。
 * 关节顺序、分量精度都要一致才算命中：判不出来就返回 null，不猜。
 */
export function matchPosePreset(pose, bodyOffsetY) {
    for (const preset of POSE_PRESETS) {
        if (Math.abs(preset.bodyOffsetY - bodyOffsetY) > 1e-6)
            continue;
        const expected = presetPose(preset);
        const expectedKeys = Object.keys(expected).sort();
        const actualKeys = Object.keys(pose).sort();
        if (expectedKeys.length !== actualKeys.length)
            continue;
        if (expectedKeys.some((key, index) => key !== actualKeys[index]))
            continue;
        if (expectedKeys.every((key) => sameRotation(expected[key], pose[key]))) {
            return preset.id;
        }
    }
    return null;
}
function sameRotation(left, right) {
    if (!left || !right)
        return false;
    return (Math.abs(left.x - right.x) < 1e-6 &&
        Math.abs(left.y - right.y) < 1e-6 &&
        Math.abs(left.z - right.z) < 1e-6);
}
