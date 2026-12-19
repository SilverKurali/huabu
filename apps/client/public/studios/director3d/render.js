/* eslint-disable */
/*
 * 本文件是生成物，请勿手改。
 * 源码：apps/client/src/studios/director3d/render.ts
 * 生成：node integrations/studios/build-bridges.mjs
 * 说明：3D 导演台：three.js 在页面内本地渲染站位/机位，导出 PNG 字节回传画布。
 *       不发任何网络请求，不携带任何凭证。
 */
/**
 * 机位 → PNG 字节。
 *
 * 两个刻意的设计：
 *   1. **尺寸与命名只由文档决定**：长边固定 960 且宽高都是偶数（编码器对奇数尺寸不友好），
 *      文件名带上机位号与画幅，回传到画布后一眼能看出是哪一镜。
 *   2. **渲染器是可注入的 seam**：jsdom 里没有 WebGL，测试传一个假 renderer + 假 canvas
 *      就能验证「尺寸对不对、toBlob 用的是什么 MIME、文件名对不对」，
 *      而真实环境通过共享工厂选择 WebGL2 或 Canvas2D CPU。这个 seam 也为后端一致性服务。
 */
import { createRenderer, rendererModeFromSearch, } from './runtime.js';
import { disposeStage, buildStage, makeCamera } from './stage.js';
import { loadStageAssets } from './staticModel.js';
import { requireShot } from './shot.js';
import { motionFrameTimes, sampleShotView } from './motion.js';
import { SHOT_ASPECT_RATIO, } from './types.js';
/** PNG 长边（像素）。 */
export const PNG_LONG_EDGE = 960;
/** 产物 MIME。 */
export const PNG_MIME = 'image/png';
/** 像素对齐：宽高都取偶数（奇数尺寸在部分编码器里会掉一列）。 */
const even = (value) => Math.round(value / 2) * 2;
/**
 * 画幅 → 像素尺寸。长边恒为 960：
 * 16:9 → 960×540，9:16 → 540×960，4:3 → 960×720，1:1 → 960×960，2.39:1 → 960×402。
 */
export function pngSize(aspect) {
    const ratio = SHOT_ASPECT_RATIO[aspect];
    return {
        width: even(PNG_LONG_EDGE * Math.min(1, ratio)),
        height: even(PNG_LONG_EDGE / Math.max(1, ratio)),
    };
}
/**
 * 产物文件名：`机位-<机位号>-<画幅用 x>-<宽>x<高>.png`。
 *
 * 画幅里的冒号必须换成 `x`：`sanitizeFileName` 会剥掉 `:`（Windows 文件名非法字符），
 * 不换就会出现 `机位-S01-01-169-960x540.png` 这种认不出画幅的名字。
 */
export function shotArtifactName(shot) {
    const { width, height } = pngSize(shot.aspect);
    return `机位-${shot.id}-${shot.aspect.replace(':', 'x')}-${width}x${height}.png`;
}
/**
 * 导出该用哪种渲染模式。
 *
 * 调用方给了预览的实际后端就**原样用它**：预览落在 CPU 时导出也用 CPU，两边是同一种画面。
 * 指定成强制模式还有一个作用 —— 创建失败会直接报错，而不是悄悄回退到另一个后端，
 * 交出一张和预览不一样的 PNG。只有没给后端时才按 URL 参数自己选。
 */
export function exportRendererMode(backend, search) {
    if (backend === 'cpu' || backend === 'webgl')
        return backend;
    return rendererModeFromSearch(search);
}
/** 真实环境与预览共用后端选择：沿用预览后端，或由 URL 显式强制。 */
export const defaultRenderSeam = {
    createCanvas(width, height) {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        return canvas;
    },
    createRenderer(canvas, _width, _height, backend) {
        return createRenderer({ canvas, mode: exportRendererMode(backend, window.location.search) });
    },
    loadAssets(doc) {
        return loadStageAssets(doc);
    },
};
/** canvas → PNG Blob。环境不支持 `toBlob` 时如实报错，不返回假字节。 */
export function canvasToPngBlob(canvas) {
    return new Promise((resolve, reject) => {
        if (typeof canvas.toBlob !== 'function') {
            reject(new Error('当前环境不支持 canvas.toBlob，无法导出 PNG'));
            return;
        }
        canvas.toBlob((blob) => {
            if (blob)
                resolve(blob);
            else
                reject(new Error('PNG 编码失败：canvas 没有产出字节'));
        }, PNG_MIME);
    });
}
async function renderLoadedShot(doc, shot, assets, seam, options) {
    const { width, height } = pngSize(shot.aspect);
    let renderer = null;
    let scene = null;
    try {
        const canvas = seam.createCanvas(width, height);
        renderer = seam.createRenderer(canvas, width, height, options.backend);
        scene = buildStage(doc, assets);
        renderer.setSize(width, height, false);
        renderer.render(scene, makeCamera(shot, width, height, options.view));
        const blob = await canvasToPngBlob(canvas);
        const suffix = options.nameSuffix ?? '';
        const name = suffix === '' ? shotArtifactName(shot) : shotMotionArtifactName(shot, suffix);
        return new File([blob], name, { type: PNG_MIME });
    }
    finally {
        try {
            if (scene)
                disposeStage(scene);
        }
        finally {
            renderer?.dispose();
        }
    }
}
/**
 * 用同一次模型恢复渲染一批机位/运镜帧，顺序与请求一致。
 * 每帧仍使用独立 stage 与 renderer；任一帧失败也会释放已建资源与整批 assets。
 */
export async function renderShotBatch(doc, requests, seam = defaultRenderSeam, options = {}) {
    const shots = requests.map((request) => ({ request, shot: requireShot(doc, request.shotId) }));
    if (shots.length === 0)
        return [];
    const assets = await (seam.loadAssets ?? loadStageAssets)(doc);
    const files = [];
    try {
        for (const { request, shot } of shots) {
            files.push(await renderLoadedShot(doc, shot, assets, seam, {
                view: request.view,
                nameSuffix: request.nameSuffix,
                backend: options.backend,
            }));
        }
        return files;
    }
    finally {
        assets.release?.();
    }
}
/**
 * 渲染一个机位 → `File`。
 *
 * 返回的 File 的 name 就是回传到画布后的节点标题，所以这里不做任何「随机后缀」。
 *
 * `view` 是运镜采样出来的视角参数：不给就用机位自己的参数（静态机位 / v1 存档）。
 * `nameSuffix` 用于区分同一机位的不同时刻（三帧静帧），保证文件名唯一且可排序。
 */
export async function renderShot(doc, shotId, seam = defaultRenderSeam, options = {}) {
    const files = await renderShotBatch(doc, [{
            shotId,
            view: options.view,
            nameSuffix: options.nameSuffix,
        }], seam, { backend: options.backend });
    return files[0];
}
/** 三帧静帧的文件名：`机位-<机位号>-<画幅>-<宽>x<高>-t<时刻>s.png`。 */
export function shotMotionArtifactName(shot, timeLabel) {
    const base = shotArtifactName(shot).replace(/\.png$/, '');
    return `${base}-t${timeLabel}s.png`;
}
/** 时刻 → 文件名里的标签：0 / 2.5 / 5 这种，最多两位小数，不带无意义的尾零。 */
export function timeLabel(seconds) {
    const rounded = Math.round(seconds * 100) / 100;
    return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}
/**
 * 三帧静帧：t=0 / 中段 / 末帧，按时间升序返回。
 *
 * 这是"运镜预演"的全部产出 —— 一条运镜在这个空间里会不会出画/穿模/丢主体，
 * 三张静帧就能看出来，不需要播放循环（那是 P4-full，本轮不做）。
 * 没有运镜的机位返回单帧（就是静态机位本身）。
 */
export async function renderMotionFrames(doc, shotId, seam = defaultRenderSeam, options = {}) {
    const shot = requireShot(doc, shotId);
    const times = motionFrameTimes(shot.motion);
    return renderShotBatch(doc, times.map((at) => ({
        shotId,
        view: sampleShotView(shot, at),
        nameSuffix: timeLabel(at),
    })), seam, options);
}
