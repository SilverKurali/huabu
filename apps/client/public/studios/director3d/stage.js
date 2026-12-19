/* eslint-disable */
/*
 * 本文件是生成物，请勿手改。
 * 源码：apps/client/src/studios/director3d/stage.ts
 * 生成：node integrations/studios/build-bridges.mjs
 * 说明：3D 导演台：three.js 在页面内本地渲染站位/机位，导出 PNG 字节回传画布。
 *       不发任何网络请求，不携带任何凭证。
 */
/**
 * 用裸 three 搭出可渲染的分镜摄影棚，不使用后处理。
 * 地面、网格与灯光由文档生成；人物使用共享静态 GLB 模板或参数化关节人偶。
 */
import { AmbientLight, BufferGeometry, CircleGeometry, Color, DirectionalLight, Float32BufferAttribute, Group, LineBasicMaterial, LineSegments, Mesh, MeshBasicMaterial, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, RingGeometry, Scene, } from 'three';
import { applyPose, createMannequin } from './mannequin.js';
import { cameraPositionFromView } from './shot.js';
/** 背景色（与产物 PNG 的背景保持同一个值，测试直接断言）。 */
export const BACKGROUND_COLOR = '#202024';
export const GROUND_COLOR = '#2a2a30';
export const GRID_COLOR = '#3f4354';
export const LIGHT_RADIUS_M = 12;
/** 灯光方位角/仰角 → 灯的世界坐标（与机位同一套角度约定，便于「光位=机位方向」思考）。 */
export function lightPosition(cfg) {
    const az = (cfg.azimuthDeg * Math.PI) / 180;
    const el = (cfg.elevationDeg * Math.PI) / 180;
    return {
        x: LIGHT_RADIUS_M * Math.cos(el) * Math.sin(az),
        y: LIGHT_RADIUS_M * Math.sin(el),
        z: LIGHT_RADIUS_M * Math.cos(el) * Math.cos(az),
    };
}
function directionalLight(cfg, castShadow) {
    const light = new DirectionalLight(cfg.color, cfg.intensity);
    const position = lightPosition(cfg);
    light.position.set(position.x, position.y, position.z);
    light.castShadow = castShadow;
    if (castShadow) {
        light.name = 'light:key';
        light.shadow.mapSize.set(2048, 2048);
        light.shadow.camera.near = 0.5;
        light.shadow.camera.far = LIGHT_RADIUS_M * 3;
        light.shadow.camera.left = -5;
        light.shadow.camera.right = 5;
        light.shadow.camera.top = 5;
        light.shadow.camera.bottom = -5;
        light.shadow.camera.updateProjectionMatrix();
        light.shadow.bias = -0.0001;
        light.shadow.normalBias = 0.018;
        light.shadow.radius = 3;
        light.target.position.set(0, 0.9, 0);
    }
    else {
        light.name = 'light:rim';
    }
    return light;
}
function disposeLightShadows(root) {
    root.traverse((node) => {
        if (node instanceof DirectionalLight)
            node.shadow.dispose();
    });
}
/** 把三组灯挂到场景上（清掉上一次的，保证幂等）。 */
export function applyLighting(scene, lights) {
    for (const child of [...scene.children]) {
        if (child.userData.director3dLight !== true)
            continue;
        disposeLightShadows(child);
        scene.remove(child);
    }
    const group = new Group();
    group.name = 'lights';
    group.userData.director3dLight = true;
    const key = directionalLight(lights.key, true);
    key.target.name = 'light:key:target';
    group.add(key, key.target);
    if (lights.rim.enabled)
        group.add(directionalLight(lights.rim, false));
    const ambient = new AmbientLight(lights.ambient.color, lights.ambient.intensity);
    ambient.name = 'light:ambient';
    group.add(ambient);
    scene.add(group);
}
function studioGrid(size) {
    const group = new Group();
    group.name = 'grid';
    const half = size / 2;
    const divisions = Math.max(4, Math.round(size * 4));
    function lines(name, major, color, opacity, height) {
        const positions = [];
        for (let index = 0; index <= divisions; index++) {
            if ((index % 4 === 0) !== major)
                continue;
            const offset = -half + (index / divisions) * size;
            positions.push(-half, 0, offset, half, 0, offset, offset, 0, -half, offset, 0, half);
        }
        const geometry = new BufferGeometry();
        geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
        const material = new LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false });
        material.name = name;
        const lines = new LineSegments(geometry, material);
        lines.name = name;
        lines.position.y = height;
        return lines;
    }
    group.add(lines('grid:minor', false, GRID_COLOR, 0.3, 0.002), lines('grid:major', true, '#596070', 0.52, 0.003));
    const boundaryGeometry = new BufferGeometry();
    boundaryGeometry.setAttribute('position', new Float32BufferAttribute([
        -half, 0, -half, half, 0, -half,
        half, 0, -half, half, 0, half,
        half, 0, half, -half, 0, half,
        -half, 0, half, -half, 0, -half,
    ], 3));
    const boundaryMaterial = new LineBasicMaterial({ color: '#626976', transparent: true, opacity: 0.34, depthWrite: false });
    boundaryMaterial.name = 'stage:boundary';
    const boundary = new LineSegments(boundaryGeometry, boundaryMaterial);
    boundary.name = 'stage:boundary';
    boundary.position.y = 0.004;
    group.add(boundary);
    return group;
}
function landmarkMesh(mark) {
    const group = new Group();
    group.name = `landmark:${mark.id}`;
    group.position.set(mark.position.x, mark.position.y + 0.006, mark.position.z);
    const material = new MeshBasicMaterial({
        color: mark.color,
        transparent: true,
        opacity: 0.68,
        depthWrite: false,
    });
    material.name = `landmark:${mark.id}`;
    const ring = new Mesh(new RingGeometry(mark.size * 0.19, mark.size * 0.2, 48), material);
    ring.name = `landmark:${mark.id}:ring`;
    ring.rotation.x = -Math.PI / 2;
    group.add(ring);
    const cross = new Group();
    cross.name = `landmark:${mark.id}:cross`;
    for (const [index, size] of [
        [mark.size * 0.28, mark.size * 0.007],
        [mark.size * 0.007, mark.size * 0.28],
    ].entries()) {
        const bar = new Mesh(new PlaneGeometry(size[0], size[1]), material);
        bar.name = `landmark:${mark.id}:cross:${index}`;
        bar.rotation.x = -Math.PI / 2;
        bar.position.y = 0.001;
        cross.add(bar);
    }
    group.add(cross);
    const center = new Mesh(new CircleGeometry(mark.size * 0.018, 24), material);
    center.name = `landmark:${mark.id}:center`;
    center.rotation.x = -Math.PI / 2;
    center.position.y = 0.002;
    group.add(center);
    return group;
}
/** 按主体 id 取回人偶根节点（拖关节时要就地改旋转，而不是重建整个舞台）。 */
export function findMannequin(scene, subjectId) {
    const found = scene.getObjectByName(`mannequin:${subjectId}`);
    return found instanceof Group ? found : null;
}
function staticFallback(subject) {
    const fallback = createMannequin(subject.id);
    fallback.name = `static-fallback:${subject.id}`;
    fallback.userData.staticModelFallback = true;
    fallback.traverse((node) => {
        delete node.userData.joint;
        delete node.userData.threeJsonId;
    });
    return fallback;
}
function staticSubject(subject, template) {
    if (!template)
        return staticFallback(subject);
    const root = new Group();
    root.name = `static-model:${subject.id}`;
    root.userData.hasSkeleton = template.userData.hasSkeleton === true;
    root.userData.hasAnimation = false;
    const instance = template.clone(true);
    instance.traverse((node) => {
        node.userData.director3dSharedLibrary = true;
    });
    root.add(instance);
    return root;
}
/** 按文档搭一个完整场景。每次渲染都重建：文档是唯一真源，不做增量同步。 */
export function buildStage(doc, assets = {}) {
    const scene = new Scene();
    scene.name = 'director3d';
    scene.background = new Color(BACKGROUND_COLOR);
    scene.add(studioGrid(doc.stage.gridSize));
    const ground = new Mesh(new PlaneGeometry(doc.stage.gridSize, doc.stage.gridSize), new MeshStandardMaterial({ color: GROUND_COLOR, roughness: 0.96, metalness: 0 }));
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    ground.name = 'ground';
    scene.add(ground);
    for (const mark of doc.stage.landmarks)
        scene.add(landmarkMesh(mark));
    for (const subject of doc.subjects) {
        const isStatic = subject.kind !== 'mannequin';
        const template = subject.kind === 'importedModel' ? assets.importedModel : assets.silverHairedGirl;
        const node = isStatic
            ? staticSubject(subject, template)
            : createMannequin(subject.id, subject.color, subject.hiddenParts ?? []);
        node.position.set(subject.position.x, subject.position.y + (isStatic ? 0 : (subject.bodyOffsetY ?? 0)), subject.position.z);
        node.rotation.y = subject.yaw;
        node.traverse((child) => {
            child.castShadow = true;
            child.receiveShadow = true;
        });
        if (!isStatic)
            applyPose(node, subject.pose);
        scene.add(node);
    }
    applyLighting(scene, doc.lights);
    return scene;
}
/** 机位 → 相机（fov / 画幅 / 位置 / 朝向全部来自文档）。 */
export function makeCamera(shot, width, height, view) {
    const target = view ?? {
        height: shot.height,
        azimuthDeg: shot.azimuthDeg,
        elevationDeg: shot.elevationDeg,
        distance: shot.distance,
        target: shot.target,
        fovDeg: shot.fovDeg,
    };
    const aspect = height > 0 ? width / height : 1;
    const camera = new PerspectiveCamera(target.fovDeg, aspect, 0.05, 500);
    const eye = cameraPositionFromView(target);
    camera.position.set(eye.x, eye.y, eye.z);
    camera.up.set(0, 1, 0);
    camera.lookAt(target.target.x, target.target.y, target.target.z);
    camera.updateMatrixWorld(true);
    return camera;
}
function collectMaterial(materials, material) {
    if (Array.isArray(material)) {
        for (const item of material)
            materials.add(item);
        return;
    }
    materials.add(material);
}
/** 释放场景自有资源；静态模型库的几何与材质由缓存持有，不随单次场景释放。 */
export function disposeStage(scene) {
    const geometries = new Set();
    const materials = new Set();
    scene.traverse((node) => {
        if (node instanceof DirectionalLight)
            node.shadow.dispose();
        if (node.userData.director3dSharedLibrary === true)
            return;
        const drawable = node;
        if (drawable.geometry instanceof BufferGeometry)
            geometries.add(drawable.geometry);
        if (drawable.material)
            collectMaterial(materials, drawable.material);
    });
    for (const geometry of geometries)
        geometry.dispose();
    for (const material of materials)
        material.dispose();
    scene.clear();
}
