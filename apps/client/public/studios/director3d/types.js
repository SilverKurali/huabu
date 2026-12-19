/* eslint-disable */
/*
 * 本文件是生成物，请勿手改。
 * 源码：apps/client/src/studios/director3d/types.ts
 * 生成：node integrations/studios/build-bridges.mjs
 * 说明：3D 导演台：three.js 在页面内本地渲染站位/机位，导出 PNG 字节回传画布。
 *       不发任何网络请求，不携带任何凭证。
 */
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
];
export const SHOT_ASPECTS = ['16:9', '9:16', '4:3', '1:1', '2.39:1'];
/** 画幅 → 宽高比。 */
export const SHOT_ASPECT_RATIO = {
    '16:9': 16 / 9,
    '9:16': 9 / 16,
    '4:3': 4 / 3,
    '1:1': 1,
    '2.39:1': 2.39,
};
/** 人偶胸口高度（米）：默认机位的观察目标就落在这一点上。 */
export const SUBJECT_CHEST_HEIGHT = 1.2;
/** 参数化人偶的实际 Box3 高度，也是静态人物归一化后的项目身高。 */
export const SUBJECT_HEIGHT = 1.805;
export const MOTION_EASINGS = ['linear', 'smooth', 'cut'];
/** 关键帧数量上限与时长上限（与上游一致：120 帧 / 300 秒）。 */
export const MOTION_MAX_FRAMES = 120;
export const MOTION_MAX_DURATION_S = 300;
/** 当前文档版本。v1 = 静态机位；v2 = 运镜；v3 = 镜头上下文、当前镜头与自定义模型身份。 */
export const CURRENT_SCENE_VERSION = 3;
export const SHOT_REFERENCE_LIMIT = 3;
/** 校验失败：消息里带路径与中文原因，可直接展示给人看。 */
export class SceneDocError extends Error {
    constructor(message) {
        super(message);
        this.name = 'SceneDocError';
    }
}
function fail(where, message) {
    throw new SceneDocError(where ? `场景 ${where} ${message}` : `场景 ${message}`);
}
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
function record(value, where) {
    if (!isRecord(value))
        fail(where, '必须是对象');
    return value;
}
function array(value, where) {
    if (!Array.isArray(value))
        fail(where, '必须是数组');
    return value;
}
function num(value, where, min, max) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        fail(where, '必须是有限数字');
    if (min !== undefined && value < min)
        fail(where, `不能小于 ${min}`);
    if (max !== undefined && value > max)
        fail(where, `不能大于 ${max}`);
    return value;
}
function int(value, where, min, max) {
    const parsed = num(value, where, min, max);
    if (!Number.isInteger(parsed))
        fail(where, '必须是整数');
    return parsed;
}
function text(value, where) {
    if (typeof value !== 'string' || value.trim() === '')
        fail(where, '必须是非空字符串');
    return value;
}
function optionalText(value, where) {
    if (value === undefined)
        return undefined;
    return text(value, where);
}
function stringValue(value, where) {
    if (typeof value !== 'string')
        fail(where, '必须是字符串');
    return value;
}
function referenceIds(value, where) {
    const values = array(value ?? [], where).map((item, index) => text(item, `${where}[${index}]`));
    if (values.length > SHOT_REFERENCE_LIMIT)
        fail(where, `最多 ${SHOT_REFERENCE_LIMIT} 个参考身份`);
    return values;
}
function vec3(value, where) {
    const node = record(value, where);
    return {
        x: num(node.x, `${where}.x`),
        y: num(node.y, `${where}.y`),
        z: num(node.z, `${where}.z`),
    };
}
const JOINTS = new Set(MANNEQUIN_JOINTS);
function pose(value, where) {
    const node = record(value, where);
    const out = {};
    for (const [joint, rotation] of Object.entries(node)) {
        if (!JOINTS.has(joint)) {
            fail(`${where}.${joint}`, `不是已知关节（可用：${MANNEQUIN_JOINTS.join('/')}）`);
        }
        out[joint] = vec3(rotation, `${where}.${joint}`);
    }
    return out;
}
const IMPORTED_FORMATS = ['glb', 'gltf', 'obj', 'fbx', 'stl', 'ply', 'dae'];
function subject(value, where) {
    const node = record(value, where);
    const kind = node.kind ?? 'mannequin';
    if (kind !== 'mannequin' && kind !== 'silverHairedGirl' && kind !== 'importedModel') {
        fail(`${where}.kind`, '只支持 mannequin、silverHairedGirl 或 importedModel');
    }
    const hidden = node.hiddenParts;
    const hiddenParts = hidden === undefined
        ? undefined
        : array(hidden, `${where}.hiddenParts`).map((item, index) => {
            const name = text(item, `${where}.hiddenParts[${index}]`);
            if (!JOINTS.has(name))
                fail(`${where}.hiddenParts[${index}]`, `不是已知关节（${name}）`);
            return name;
        });
    const color = optionalText(node.color, `${where}.color`);
    const bodyOffsetY = node.bodyOffsetY === undefined ? undefined : num(node.bodyOffsetY, `${where}.bodyOffsetY`, -2, 2);
    let imported = {};
    if (kind === 'importedModel') {
        const modelId = text(node.modelId, `${where}.modelId`);
        const fileName = text(node.fileName, `${where}.fileName`);
        const format = node.format;
        if (!IMPORTED_FORMATS.includes(format)) {
            fail(`${where}.format`, `只支持 ${IMPORTED_FORMATS.join('/')}`);
        }
        imported = { modelId, fileName, format: format };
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
    };
}
function shot(value, where, defaultGroupId) {
    const node = record(value, where);
    const aspect = node.aspect ?? '16:9';
    if (!isShotAspect(aspect))
        fail(`${where}.aspect`, `只支持 ${SHOT_ASPECTS.join('/')}`);
    const sourceGroupId = optionalText(node.sourceGroupId, `${where}.sourceGroupId`);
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
    };
}
function isMotionEasing(value) {
    return typeof value === 'string' && MOTION_EASINGS.includes(value);
}
/** 视角参数（关键帧内部）：范围比 Shot 略宽，因为采样后的中间值也在里面流转。 */
function shotView(value, where) {
    const node = record(value, where);
    return {
        height: num(node.height, `${where}.height`, -5, 50),
        azimuthDeg: num(node.azimuthDeg, `${where}.azimuthDeg`, -360, 360),
        elevationDeg: num(node.elevationDeg, `${where}.elevationDeg`, -80, 80),
        distance: num(node.distance, `${where}.distance`, 0.3, 200),
        target: vec3(node.target, `${where}.target`),
        fovDeg: num(node.fovDeg, `${where}.fovDeg`, 5, 140),
    };
}
/**
 * 运镜校验：**宁可拒绝，也不静默修正**。
 *
 * 三件事必须成立，否则采样时会出现「时间往回跳」或「同一时刻两个位置」这种
 * 说不清的状态：帧数 1..120、时间严格递增且从 0 开始、总时长不超过 300 秒。
 */
function motionOf(value, where) {
    const node = record(value, where);
    const rawFrames = array(node.frames, `${where}.frames`);
    if (rawFrames.length === 0)
        fail(`${where}.frames`, '至少要有一帧（单帧表示固定机位）');
    if (rawFrames.length > MOTION_MAX_FRAMES) {
        fail(`${where}.frames`, `最多 ${MOTION_MAX_FRAMES} 帧（收到 ${rawFrames.length} 帧）`);
    }
    const frames = rawFrames.map((item, index) => {
        const frameWhere = `${where}.frames[${index}]`;
        const frame = record(item, frameWhere);
        const easing = frame.easing ?? 'linear';
        if (!isMotionEasing(easing))
            fail(`${frameWhere}.easing`, `只支持 ${MOTION_EASINGS.join('/')}`);
        return {
            time: num(frame.time, `${frameWhere}.time`, 0, MOTION_MAX_DURATION_S),
            easing,
            view: shotView(frame.view, `${frameWhere}.view`),
        };
    });
    if (frames[0].time !== 0)
        fail(`${where}.frames[0].time`, '第一帧必须从 0 开始');
    for (let index = 1; index < frames.length; index += 1) {
        if (frames[index].time <= frames[index - 1].time) {
            fail(`${where}.frames[${index}].time`, '关键帧时间必须严格递增');
        }
    }
    const preset = node.preset === undefined ? undefined : text(node.preset, `${where}.preset`);
    return { ...(preset === undefined ? {} : { preset }), frames };
}
export function isShotAspect(value) {
    return typeof value === 'string' && SHOT_ASPECTS.includes(value);
}
function lightCfg(value, where) {
    const node = record(value, where);
    return {
        azimuthDeg: num(node.azimuthDeg, `${where}.azimuthDeg`, -360, 360),
        elevationDeg: num(node.elevationDeg, `${where}.elevationDeg`, -90, 90),
        color: text(node.color, `${where}.color`),
        intensity: num(node.intensity, `${where}.intensity`, 0, 20),
    };
}
function lights(value, where) {
    const node = record(value, where);
    const rim = record(node.rim, `${where}.rim`);
    const ambient = record(node.ambient, `${where}.ambient`);
    return {
        key: lightCfg(node.key, `${where}.key`),
        rim: { ...lightCfg(node.rim, `${where}.rim`), enabled: rim.enabled === true },
        ambient: {
            color: text(ambient.color, `${where}.ambient.color`),
            intensity: num(ambient.intensity, `${where}.ambient.intensity`, 0, 20),
        },
    };
}
function landmark(value, where) {
    const node = record(value, where);
    return {
        id: text(node.id, `${where}.id`),
        label: text(node.label, `${where}.label`),
        position: vec3(node.position, `${where}.position`),
        size: num(node.size, `${where}.size`, 0.05, 20),
        color: text(node.color, `${where}.color`),
    };
}
function ref(value, where) {
    const node = record(value, where);
    const assetId = optionalText(node.assetId, `${where}.assetId`);
    return {
        id: text(node.id, `${where}.id`),
        name: text(node.name, `${where}.name`),
        ...(assetId === undefined ? {} : { assetId }),
        width: num(node.width, `${where}.width`, 1, 20000),
        height: num(node.height, `${where}.height`, 1, 20000),
    };
}
function uniqueIds(items, where) {
    const seen = new Set();
    for (const item of items) {
        if (seen.has(item.id))
            fail(where, `出现重复 id「${item.id}」（id 必须唯一）`);
        seen.add(item.id);
    }
}
/**
 * 手写校验器：不引 zod（那份依赖只存在于上游 Vue 编辑器里，本项目不装）。
 *
 * 原则：**宁可拒绝，也不静默修正**。任何一处不符就抛错并带上路径，
 * 上层把消息原样展示，绝不用「猜一个默认值」把坏文档洗成能跑的文档。
 */
export function parseSceneDoc(value) {
    const root = record(value, '');
    if (root.version !== 1 && root.version !== 2 && root.version !== CURRENT_SCENE_VERSION) {
        fail('version', `只支持 1、2 或 ${CURRENT_SCENE_VERSION}`);
    }
    const sceneId = text(root.sceneId, 'sceneId');
    const stage = record(root.stage, 'stage');
    const landmarks = array(stage.landmarks ?? [], 'stage.landmarks').map((item, index) => landmark(item, `stage.landmarks[${index}]`));
    uniqueIds(landmarks, 'stage.landmarks');
    const subjects = array(root.subjects, 'subjects').map((item, index) => subject(item, `subjects[${index}]`));
    uniqueIds(subjects, 'subjects');
    const shots = array(root.shots, 'shots').map((item, index) => shot(item, `shots[${index}]`, sceneId));
    uniqueIds(shots, 'shots');
    const activeShotId = root.activeShotId === undefined
        ? (shots[0]?.id ?? '')
        : text(root.activeShotId, 'activeShotId');
    if (shots.length > 0 && !shots.some((shot) => shot.id === activeShotId)) {
        fail('activeShotId', '必须指向已有镜头');
    }
    const refs = root.refs === undefined
        ? []
        : array(root.refs, 'refs').map((item, index) => ref(item, `refs[${index}]`));
    uniqueIds(refs, 'refs');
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
    };
}
