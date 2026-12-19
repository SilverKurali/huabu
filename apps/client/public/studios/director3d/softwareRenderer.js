/* eslint-disable */
/*
 * 本文件是生成物，请勿手改。
 * 源码：apps/client/src/studios/director3d/softwareRenderer.ts
 * 生成：node integrations/studios/build-bridges.mjs
 * 说明：3D 导演台：three.js 在页面内本地渲染站位/机位，导出 PNG 字节回传画布。
 *       不发任何网络请求，不携带任何凭证。
 */
import { AmbientLight, BackSide, Color, DirectionalLight, DoubleSide, FrontSide, Mesh, MeshBasicMaterial, PerspectiveCamera, Scene, ShadowMaterial, Vector3, } from 'three';
const FALLBACK_BACKGROUND = '#202024';
export class SoftwareRenderer {
    canvas;
    context;
    width;
    height;
    disposed = false;
    constructor(canvas) {
        this.canvas = canvas;
        const context = canvas.getContext('2d', { alpha: false });
        if (!context || typeof context.fill !== 'function' || typeof context.fillRect !== 'function') {
            throw new Error('无法创建 Canvas2D 上下文，CPU 软件渲染不可用');
        }
        this.context = context;
        this.width = canvas.width || 300;
        this.height = canvas.height || 150;
    }
    setSize(width, height, updateStyle = true) {
        if (this.disposed)
            return;
        this.width = validDimension(width, this.width);
        this.height = validDimension(height, this.height);
        this.canvas.width = this.width;
        this.canvas.height = this.height;
        if (updateStyle) {
            this.canvas.style.width = `${this.width}px`;
            this.canvas.style.height = `${this.height}px`;
        }
    }
    render(scene, camera) {
        if (this.disposed || !this.context)
            return;
        if (!(scene instanceof Scene) || !(camera instanceof PerspectiveCamera)) {
            throw new Error('CPU 软件渲染需要 three Scene 与 PerspectiveCamera');
        }
        scene.updateMatrixWorld(true);
        camera.updateMatrixWorld(true);
        const context = this.context;
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.globalAlpha = 1;
        context.fillStyle = scene.background instanceof Color
            ? scene.background.getStyle()
            : FALLBACK_BACKGROUND;
        context.fillRect(0, 0, this.width, this.height);
        const lights = collectLights(scene);
        const cameraPosition = camera.getWorldPosition(new Vector3());
        const triangles = [];
        scene.traverseVisible((node) => {
            if (!(node instanceof Mesh))
                return;
            this.collectMeshTriangles(node, camera, cameraPosition, lights, triangles);
        });
        triangles.sort((left, right) => left.depth - right.depth);
        for (const triangle of triangles) {
            const [a, b, c] = triangle.points;
            context.globalAlpha = triangle.opacity;
            context.fillStyle = triangle.color.getStyle();
            context.beginPath();
            context.moveTo(a.x, a.y);
            context.lineTo(b.x, b.y);
            context.lineTo(c.x, c.y);
            context.closePath();
            context.fill();
        }
        context.globalAlpha = 1;
    }
    dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        this.context = null;
    }
    collectMeshTriangles(mesh, camera, cameraPosition, lights, output) {
        const geometry = mesh.geometry;
        const position = geometry.getAttribute('position');
        if (!position || position.itemSize < 3 || position.count < 3)
            return;
        const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        if (materials.length === 0)
            return;
        const index = geometry.getIndex();
        const vertexCount = index ? index.count : position.count;
        const rangeStart = Math.max(0, geometry.drawRange.start);
        const rangeEnd = Math.min(vertexCount, geometry.drawRange.start + geometry.drawRange.count);
        for (let cursor = rangeStart; cursor + 2 < rangeEnd; cursor += 3) {
            const indices = [
                index ? index.getX(cursor) : cursor,
                index ? index.getX(cursor + 1) : cursor + 1,
                index ? index.getX(cursor + 2) : cursor + 2,
            ];
            if (indices.some((value) => !Number.isInteger(value) || value < 0 || value >= position.count))
                continue;
            const material = materialForTriangle(materials, geometry.groups, cursor);
            if (!material || material.visible === false || material instanceof ShadowMaterial)
                continue;
            const world = indices.map((value) => new Vector3().fromBufferAttribute(position, value).applyMatrix4(mesh.matrixWorld));
            if (!world.every(isFiniteVector))
                continue;
            const edgeA = new Vector3().subVectors(world[1], world[0]);
            const edgeB = new Vector3().subVectors(world[2], world[0]);
            const normal = new Vector3().crossVectors(edgeA, edgeB);
            if (normal.lengthSq() < 1e-14)
                continue;
            normal.normalize();
            const towardCamera = new Vector3().subVectors(cameraPosition, world[0]).normalize();
            const facing = normal.dot(towardCamera);
            const side = material.side ?? FrontSide;
            if (side === FrontSide && facing <= 1e-10)
                continue;
            if (side === BackSide && facing >= -1e-10)
                continue;
            if (side === DoubleSide || side === BackSide) {
                if (facing < 0)
                    normal.negate();
            }
            const view = world.map((point) => point.applyMatrix4(camera.matrixWorldInverse));
            let clipped = clipZ(view, -camera.near, false);
            clipped = clipZ(clipped, -camera.far, true);
            if (clipped.length < 3)
                continue;
            const color = shadeMaterial(material, normal, lights);
            const opacity = material.transparent ? clamp01(material.opacity) : 1;
            if (opacity <= 0)
                continue;
            for (let fan = 1; fan + 1 < clipped.length; fan += 1) {
                const triangle = [clipped[0], clipped[fan], clipped[fan + 1]];
                const projected = triangle.map((point) => project(point, camera, this.width, this.height));
                if (!projected.every(isFiniteVector) || offscreen(projected, this.width, this.height) || degenerate(projected))
                    continue;
                output.push({
                    points: projected,
                    depth: (triangle[0].z + triangle[1].z + triangle[2].z) / 3,
                    color: color.clone(),
                    opacity,
                });
            }
        }
    }
}
function validDimension(value, fallback) {
    return Number.isFinite(value) && value > 0 ? Math.max(1, Math.round(value)) : fallback;
}
function materialForTriangle(materials, groups, cursor) {
    if (materials.length === 1)
        return materials[0];
    const group = groups.find((item) => cursor >= item.start && cursor < item.start + item.count);
    return materials[group?.materialIndex ?? 0] ?? materials[0];
}
function collectLights(scene) {
    const lights = { ambient: [], directional: [] };
    scene.traverseVisible((node) => {
        if (node instanceof AmbientLight) {
            lights.ambient.push({ color: node.color.clone(), intensity: node.intensity });
            return;
        }
        if (node instanceof DirectionalLight) {
            const position = node.getWorldPosition(new Vector3());
            const target = node.target.getWorldPosition(new Vector3());
            const direction = position.sub(target);
            if (direction.lengthSq() < 1e-14)
                return;
            lights.directional.push({
                color: node.color.clone(),
                intensity: node.intensity,
                direction: direction.normalize(),
            });
        }
    });
    return lights;
}
function shadeMaterial(material, normal, lights) {
    const base = material.color?.clone() ?? new Color('#ffffff');
    if (material instanceof MeshBasicMaterial)
        return base;
    const energy = new Color(0, 0, 0);
    for (const ambient of lights.ambient) {
        energy.add(ambient.color.clone().multiplyScalar(Math.max(0, ambient.intensity)));
    }
    for (const light of lights.directional) {
        const amount = Math.max(0, normal.dot(light.direction)) * Math.max(0, light.intensity);
        if (amount <= 0)
            continue;
        energy.add(light.color.clone().multiplyScalar(amount));
    }
    base.r = toneMap(base.r * energy.r);
    base.g = toneMap(base.g * energy.g);
    base.b = toneMap(base.b * energy.b);
    if (material.emissive) {
        base.add(material.emissive.clone().multiplyScalar(material.emissiveIntensity ?? 1));
    }
    base.r = clamp01(base.r);
    base.g = clamp01(base.g);
    base.b = clamp01(base.b);
    return base;
}
function toneMap(value) {
    const x = Math.max(0, value);
    return clamp01((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14));
}
function clipZ(vertices, plane, keepGreater) {
    const output = [];
    const inside = (point) => keepGreater ? point.z >= plane : point.z <= plane;
    for (let index = 0; index < vertices.length; index += 1) {
        const current = vertices[index];
        const next = vertices[(index + 1) % vertices.length];
        const currentInside = inside(current);
        const nextInside = inside(next);
        if (currentInside)
            output.push(current.clone());
        if (currentInside === nextInside)
            continue;
        const denominator = next.z - current.z;
        if (Math.abs(denominator) < 1e-14)
            continue;
        const amount = (plane - current.z) / denominator;
        if (!Number.isFinite(amount))
            continue;
        output.push(current.clone().lerp(next, amount));
    }
    return output;
}
function project(point, camera, width, height) {
    const ndc = point.clone().applyMatrix4(camera.projectionMatrix);
    return new Vector3((ndc.x * 0.5 + 0.5) * width, (-ndc.y * 0.5 + 0.5) * height, ndc.z);
}
function offscreen(points, width, height) {
    const xs = points.map((point) => point.x);
    const ys = points.map((point) => point.y);
    return Math.max(...xs) < 0 || Math.min(...xs) > width
        || Math.max(...ys) < 0 || Math.min(...ys) > height;
}
function degenerate(points) {
    const [a, b, c] = points;
    const area = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    return !Number.isFinite(area) || Math.abs(area) < 1e-7;
}
function isFiniteVector(point) {
    return Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.z);
}
function clamp01(value) {
    return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}
