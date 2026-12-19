/* eslint-disable */
/*
 * 本文件是生成物，请勿手改。
 * 源码：apps/client/src/studios/director3d/mannequin.ts
 * 生成：node integrations/studios/build-bridges.mjs
 * 说明：3D 导演台：three.js 在页面内本地渲染站位/机位，导出 PNG 字节回传画布。
 *       不发任何网络请求，不携带任何凭证。
 */
/**
 * 参数化分镜人偶：16 个刚性关节、椭圆环截面和少量面部/服装细节。
 * 不使用蒙皮、贴图或外部模型，保留世界坐标与局部关节旋转语义。
 *
 * 坐标约定：单位米，脚底在 y=0，面向 +Z，自身左侧为 +X；零旋转为自然站姿。
 */
import { BoxGeometry, CapsuleGeometry, Color, Float32BufferAttribute, BufferGeometry, Group, Mesh, MeshStandardMaterial, SphereGeometry, TorusGeometry, } from 'three';
import { MANNEQUIN_JOINTS } from './types.js';
/** 关节名（与大类型同一份来源，避免两处漂移）。 */
export const mannequinJoints = MANNEQUIN_JOINTS;
export function createMannequin(id, color = '#c7a77b', hiddenParts = []) {
    const root = new Group();
    root.name = `mannequin:${id}`;
    root.userData.threeJsonId = id;
    function surface(name, value, roughness, metalness = 0) {
        const material = new MeshStandardMaterial({ color: value, roughness, metalness });
        material.name = name;
        return material;
    }
    const subjectColor = new Color(color);
    const clothColor = subjectColor.clone().lerp(new Color('#ddd7cb'), 0.12);
    const materials = {
        cloth: surface('cloth', clothColor, 0.88),
        clothDetail: surface('cloth-detail', clothColor.clone().offsetHSL(0, -0.02, -0.09), 0.9),
        trousers: surface('trousers', subjectColor.clone().offsetHSL(0.015, -0.12, -0.24), 0.92),
        belt: surface('belt', '#343238', 0.72),
        skin: surface('skin', new Color('#d6a387').lerp(subjectColor, 0.04), 0.72),
        skinDetail: surface('skin-detail', '#b77d68', 0.8),
        hair: surface('hair', '#29282c', 0.86),
        shoe: surface('shoe', '#30343b', 0.58),
        sole: surface('sole', '#171a20', 0.82),
        eye: surface('eye', '#dedbd2', 0.46),
        iris: surface('iris', '#263139', 0.38),
        mouth: surface('mouth', '#875c55', 0.78),
        accent: surface('accent', '#a79a7e', 0.42, 0.18),
    };
    function addMesh(parent, name, geometry, material) {
        const mesh = new Mesh(geometry, material);
        mesh.name = name;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        parent.add(mesh);
        return mesh;
    }
    function bodyPart(parent, name, rings, material, segments = 32) {
        const positions = [];
        const indices = [];
        rings.forEach(([height, width, depth, forward = 0], row) => {
            for (let column = 0; column < segments; column++) {
                const angle = (column / segments) * Math.PI * 2;
                positions.push(Math.cos(angle) * width, height, Math.sin(angle) * depth + forward);
                if (!row)
                    continue;
                const bottom = (row - 1) * segments + column;
                const next = (row - 1) * segments + ((column + 1) % segments);
                indices.push(bottom, bottom + segments, next, next, bottom + segments, next + segments);
            }
        });
        for (const row of [0, rings.length - 1]) {
            const center = positions.length / 3;
            positions.push(0, rings[row][0], rings[row][3] ?? 0);
            for (let column = 0; column < segments; column++) {
                const current = row * segments + column;
                const next = row * segments + ((column + 1) % segments);
                indices.push(center, row ? next : current, row ? current : next);
            }
        }
        const geometry = new BufferGeometry();
        geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
        geometry.setIndex(indices);
        geometry.computeVertexNormals();
        return addMesh(parent, name, geometry, material);
    }
    function ellipsoid(parent, name, material, position, scale, segments = 24) {
        const mesh = addMesh(parent, name, new SphereGeometry(1, segments, 16), material);
        mesh.position.set(...position);
        mesh.scale.set(...scale);
        return mesh;
    }
    function box(parent, name, material, position, size) {
        const mesh = addMesh(parent, name, new BoxGeometry(...size), material);
        mesh.position.set(...position);
        return mesh;
    }
    function horizontalRing(parent, name, material, radius, tube, position) {
        const mesh = addMesh(parent, name, new TorusGeometry(radius, tube, 8, 32), material);
        mesh.position.set(...position);
        mesh.rotation.x = Math.PI / 2;
        return mesh;
    }
    function capsule(parent, name, material, position, radius, length) {
        const mesh = addMesh(parent, name, new CapsuleGeometry(radius, length, 4, 10), material);
        mesh.position.set(...position);
        return mesh;
    }
    function joint(parent, name, position) {
        const group = new Group();
        group.name = name;
        group.userData.joint = name;
        group.visible = parent.visible && !hiddenParts.includes(name);
        group.position.set(...position);
        parent.add(group);
        return group;
    }
    const hips = joint(root, 'hips', [0, 0.95, 0]);
    bodyPart(hips, 'clothing:pelvis', [
        [-0.12, 0.055, 0.06],
        [-0.115, 0.09, 0.075],
        [-0.09, 0.135, 0.09],
        [-0.045, 0.16, 0.103],
        [0.01, 0.174, 0.105],
        [0.055, 0.158, 0.098],
        [0.1, 0.13, 0.084],
        [0.13, 0.12, 0.08],
        [0.15, 0.112, 0.074],
    ], materials.trousers);
    bodyPart(hips, 'clothing:waist', [
        [0.106, 0.13, 0.086],
        [0.119, 0.128, 0.085],
        [0.137, 0.121, 0.081],
    ], materials.belt);
    box(hips, 'clothing:buckle', materials.accent, [0, 0.121, 0.089], [0.037, 0.025, 0.008]);
    box(hips, 'clothing:buckle-inset', materials.belt, [0, 0.121, 0.094], [0.023, 0.012, 0.003]);
    const spine = joint(hips, 'spine', [0, 0.15, 0]);
    bodyPart(spine, 'clothing:torso', [
        [-0.05, 0.117, 0.078],
        [-0.02, 0.12, 0.079],
        [0.03, 0.124, 0.08],
        [0.08, 0.135, 0.085],
        [0.14, 0.153, 0.093],
        [0.21, 0.18, 0.102],
        [0.27, 0.198, 0.106],
        [0.315, 0.202, 0.104],
        [0.35, 0.178, 0.091],
        [0.385, 0.105, 0.063],
        [0.405, 0.055, 0.045],
    ], materials.cloth);
    horizontalRing(spine, 'clothing:collar', materials.clothDetail, 0.056, 0.009, [0, 0.405, 0]);
    for (const side of ['left', 'right']) {
        const direction = side === 'left' ? 1 : -1;
        const lapel = box(spine, `clothing:lapel:${side}`, materials.clothDetail, [direction * 0.032, 0.356, 0.071], [0.018, 0.072, 0.007]);
        lapel.rotation.z = direction * 0.48;
    }
    box(spine, 'clothing:placket', materials.clothDetail, [0, 0.19, 0.106], [0.012, 0.235, 0.006]);
    for (const [index, y] of [0.105, 0.185, 0.265].entries()) {
        ellipsoid(spine, `clothing:button:${index}`, materials.accent, [0, y, 0.112], [0.0045, 0.0045, 0.0025], 12);
    }
    const neck = joint(spine, 'neck', [0, 0.425, 0]);
    bodyPart(neck, 'skin:neck', [
        [-0.045, 0.048, 0.043],
        [-0.01, 0.045, 0.041],
        [0.035, 0.042, 0.04],
        [0.065, 0.045, 0.042],
        [0.085, 0.052, 0.047],
    ], materials.skin);
    const head = joint(neck, 'head', [0, 0.07, 0]);
    bodyPart(head, 'skin:head', [
        [-0.05, 0.032, 0.041, 0.012],
        [-0.035, 0.055, 0.06, 0.012],
        [-0.005, 0.076, 0.076, 0.008],
        [0.04, 0.088, 0.086, 0.004],
        [0.09, 0.092, 0.091],
        [0.135, 0.087, 0.086, -0.004],
        [0.175, 0.069, 0.068, -0.008],
        [0.202, 0.034, 0.034, -0.008],
        [0.209, 0.002, 0.002, -0.008],
    ], materials.skin);
    ellipsoid(head, 'face:nose', materials.skin, [0, 0.061, 0.094], [0.014, 0.026, 0.018]);
    ellipsoid(head, 'face:nose-tip', materials.skin, [0, 0.047, 0.104], [0.016, 0.011, 0.012]);
    const mouth = capsule(head, 'face:mouth', materials.mouth, [0, 0.018, 0.082], 0.0018, 0.022);
    mouth.rotation.z = Math.PI / 2;
    bodyPart(head, 'hair:cap', [
        [0.132, 0.089, 0.086, -0.009],
        [0.145, 0.091, 0.087, -0.01],
        [0.165, 0.083, 0.081, -0.011],
        [0.185, 0.064, 0.064, -0.011],
        [0.202, 0.036, 0.036, -0.01],
        [0.21, 0.002, 0.002, -0.008],
    ], materials.hair);
    for (const side of ['left', 'right']) {
        const direction = side === 'left' ? 1 : -1;
        ellipsoid(head, `face:ear:${side}`, materials.skin, [direction * 0.091, 0.063, -0.001], [0.016, 0.027, 0.012]);
        ellipsoid(head, `face:ear-inner:${side}`, materials.skinDetail, [direction * 0.099, 0.063, 0.007], [0.006, 0.015, 0.004], 16);
        ellipsoid(head, `face:eye:${side}`, materials.eye, [direction * 0.032, 0.103, 0.084], [0.017, 0.009, 0.007]);
        ellipsoid(head, `face:iris:${side}`, materials.iris, [direction * 0.032, 0.103, 0.091], [0.0055, 0.0055, 0.0025], 16);
        const brow = capsule(head, `face:brow:${side}`, materials.hair, [direction * 0.033, 0.132, 0.082], 0.0026, 0.027);
        brow.rotation.z = Math.PI / 2 + direction * 0.1;
        ellipsoid(head, `hair:sideburn:${side}`, materials.hair, [direction * 0.083, 0.112, -0.02], [0.012, 0.035, 0.018], 16);
    }
    for (const side of ['left', 'right']) {
        const direction = side === 'left' ? 1 : -1;
        const shoulder = joint(spine, `${side}Shoulder`, [direction * 0.235, 0.3, 0]);
        bodyPart(shoulder, `clothing:upper-arm:${side}`, [
            [-0.315, 0.043, 0.042],
            [-0.3, 0.048, 0.048],
            [-0.26, 0.052, 0.052],
            [-0.2, 0.058, 0.057],
            [-0.12, 0.066, 0.063],
            [-0.045, 0.073, 0.067],
            [0.02, 0.071, 0.065],
            [0.05, 0.052, 0.052],
            [0.061, 0.018, 0.02],
        ], materials.cloth);
        horizontalRing(shoulder, `clothing:shoulder-seam:${side}`, materials.clothDetail, 0.068, 0.0025, [0, -0.035, 0]);
        const elbow = joint(shoulder, `${side}Elbow`, [0, -0.3, 0]);
        bodyPart(elbow, `clothing:forearm:${side}`, [
            [-0.255, 0.032, 0.032],
            [-0.245, 0.037, 0.036],
            [-0.22, 0.041, 0.039],
            [-0.15, 0.046, 0.044],
            [-0.07, 0.052, 0.049],
            [0, 0.047, 0.045],
            [0.025, 0.037, 0.036],
        ], materials.cloth);
        bodyPart(elbow, `clothing:cuff:${side}`, [
            [-0.26, 0.034, 0.033],
            [-0.247, 0.037, 0.036],
            [-0.225, 0.038, 0.037],
        ], materials.clothDetail);
        const wrist = joint(elbow, `${side}Wrist`, [0, -0.26, 0]);
        bodyPart(wrist, `skin:wrist:${side}`, [
            [-0.04, 0.026, 0.021],
            [-0.015, 0.028, 0.022],
            [0.018, 0.027, 0.023],
            [0.04, 0.025, 0.022],
        ], materials.skin);
        ellipsoid(wrist, `skin:hand:${side}`, materials.skin, [0, -0.06, 0.005], [0.039, 0.068, 0.024]);
        horizontalRing(wrist, `detail:hand-seam:${side}`, materials.skinDetail, 0.026, 0.0014, [0, -0.018, 0]);
        for (const [index, x] of [-0.024, -0.008, 0.008, 0.024].entries()) {
            const finger = capsule(wrist, `skin:finger:${side}:${index}`, materials.skin, [x, -0.125 + Math.abs(x) * 0.25, 0.008], 0.0052, 0.03 - Math.abs(x) * 0.2);
            finger.rotation.z = -x * 2.2;
        }
        const thumb = capsule(wrist, `skin:thumb:${side}`, materials.skin, [-direction * 0.037, -0.065, 0.012], 0.007, 0.027);
        thumb.rotation.z = direction * 0.72;
        const hip = joint(hips, `${side}Hip`, [direction * 0.105, -0.04, 0]);
        bodyPart(hip, `clothing:thigh:${side}`, [
            [-0.43, 0.047, 0.046],
            [-0.405, 0.053, 0.052],
            [-0.37, 0.059, 0.057],
            [-0.3, 0.071, 0.068],
            [-0.22, 0.084, 0.08],
            [-0.14, 0.093, 0.088],
            [-0.07, 0.097, 0.091],
            [0.015, 0.082, 0.08],
            [0.045, 0.063, 0.064],
            [0.06, 0.045, 0.05],
        ], materials.trousers);
        const knee = joint(hip, `${side}Knee`, [0, -0.41, 0]);
        bodyPart(knee, `clothing:calf:${side}`, [
            [-0.375, 0.034, 0.035],
            [-0.35, 0.039, 0.04],
            [-0.29, 0.047, 0.048],
            [-0.22, 0.057, 0.058],
            [-0.15, 0.063, 0.061],
            [-0.09, 0.064, 0.06],
            [-0.035, 0.055, 0.052],
            [0.01, 0.046, 0.044],
            [0.025, 0.041, 0.04],
        ], materials.trousers);
        bodyPart(knee, `clothing:trouser-cuff:${side}`, [
            [-0.4, 0.036, 0.036],
            [-0.385, 0.039, 0.039],
            [-0.355, 0.041, 0.041],
        ], materials.clothDetail);
        const ankle = joint(knee, `${side}Ankle`, [0, -0.4, 0]);
        bodyPart(ankle, `sole:${side}`, [
            [-0.1, 0.052, 0.124, 0.048],
            [-0.098, 0.057, 0.13, 0.052],
            [-0.089, 0.058, 0.132, 0.053],
            [-0.081, 0.055, 0.128, 0.052],
        ], materials.sole);
        bodyPart(ankle, `shoe:${side}`, [
            [-0.082, 0.053, 0.125, 0.051],
            [-0.065, 0.056, 0.13, 0.055],
            [-0.045, 0.054, 0.122, 0.052],
            [-0.02, 0.047, 0.103, 0.04],
            [0.005, 0.038, 0.072, 0.022],
            [0.03, 0.032, 0.04],
        ], materials.shoe);
        horizontalRing(ankle, `shoe:ankle-binding:${side}`, materials.sole, 0.032, 0.0022, [0, 0.027, 0]);
    }
    return root;
}
/** 按名字取关节 Group（找不到返回 null，调用方决定是忽略还是报错）。 */
export function findJoint(root, name) {
    const found = root.getObjectByName(name);
    return found instanceof Group ? found : null;
}
/** 文档里的姿势整份覆盖到关节；未写的关节回到零旋转。 */
export function applyPose(root, pose) {
    for (const name of MANNEQUIN_JOINTS) {
        const group = findJoint(root, name);
        if (!group)
            continue;
        const rotation = pose[name];
        group.rotation.set(rotation?.x ?? 0, rotation?.y ?? 0, rotation?.z ?? 0);
    }
}
