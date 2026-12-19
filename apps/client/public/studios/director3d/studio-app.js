/* eslint-disable */
/*
 * 本文件是生成物，请勿手改。
 * 源码：apps/client/src/studios/director3d/main.ts
 * 生成：node integrations/studios/build-bridges.mjs
 * 说明：3D 导演台：three.js 在页面内本地渲染站位/机位，导出 PNG 字节回传画布。
 *       不发任何网络请求，不携带任何凭证。
 */
import { DIRECTOR3D_LIMITATIONS, installDirector3dBridge, } from './director3dBridge.js';
import { createEditSession, createSceneHistory } from './history.js';
import { canvasScopeFromUrl, clearStoredScene, getLocalStorage, loadScene, saveScene, sceneScope, } from './persist.js';
import { findMotionPreset, motionFrameTimes } from './motion.js';
import { eulerFromDrag, pickJoint, pointerToNdc } from './pick.js';
import { defaultRenderSeam, renderMotionFrames, renderShot, renderShotBatch, pngSize } from './render.js';
import { createRenderer, rendererModeFromSearch, } from './runtime.js';
import { addShot, applyCreativePreset, applyDirectorShotContext, createEmptyScene, ensureFourShots, moveSubjectOnGround, orbitShot, patchLights, patchShot, patchSubject, setJointRotation, setPosePreset, setShotMotion, toRad, } from './scene.js';
import { exportMetadataForShot, shotContextFromShot } from './shotContext.js';
import { ORBIT_DEG_PER_PIXEL, ORBIT_ZOOM_STEP_M } from './shot.js';
import { applyLighting, buildStage, disposeStage, findMannequin, makeCamera } from './stage.js';
import { loadSilverHairedGirl, loadStageAssets } from './staticModel.js';
import { importModelFiles } from './modelImport.js';
import { createDirectorGuide } from './guide.js';
import { createUI } from './ui.js';
import { SHOT_ASPECT_RATIO, parseSceneDoc, } from './types.js';
/** 单次导入的参考图上限（与方案里的闸门一致）。 */
const MAX_REF_IMAGES = 8;
const root = document.getElementById('app');
if (!root)
    throw new Error('页面缺少 #app 容器，无法挂载 3D 导演台');
let doc = createEmptyScene();
let activeShotId = doc.activeShotId;
let scene = null;
let camera = makeCamera(doc.shots[0], 960, 540);
let renderer = null;
let previewFrame = null;
let frameResizeObserver = null;
let bridge = null;
let stageAssets = {};
let staticModelError = '';
/**
 * 界面上此刻是否挂着"模型加载失败"（后端徽标的红字 + 状态段的错误）。
 *
 * 与 `staticModelError` 分开记：换场景时会先清掉错误字符串，但徽标上的红字还在，
 * 那也算"正在显示失败"，恢复后必须还原。只看字符串会漏掉这种情况。
 */
let modelFailureShown = false;
let activeBackend = null;
let lastPreviewError = '';
let lastNotifiedPreviewError = '';
let language = document.documentElement.lang || 'zh-CN';
const refs = [];
let modelOperation = 0;
const guideDialog = document.getElementById('d3d-guide');
const guide = guideDialog instanceof HTMLDialogElement ? createDirectorGuide(guideDialog) : null;
/**
 * 本机存档的 scope：宿主把画布 id 拼在入口页 URL 上（`?canvas=…`）。
 * 拿不到就落到「未保存画布」这一份 —— 宁可存一份可能被别的空画布复用，
 * 也不静默什么都不存（新画布还没落库时就是这种情况）。
 */
const canvasScope = sceneScope(canvasScopeFromUrl(window.location.search));
const storage = getLocalStorage(window);
/** 页内撤销栈：只记场景文档，进度粒度由 edit 事务控制。 */
const sceneHistory = createSceneHistory();
/** 一次拖拽 / 一次松手 = 一条历史：begin 记基准，commit 才入栈。 */
const edit = createEditSession(sceneHistory, () => doc, (changed) => {
    if (changed)
        scheduleSave();
    refreshHistory();
});
let saveTimer = null;
let savedAt = '';
/** 存档去抖：拖动停手 300ms 才真正序列化一次。 */
const SAVE_DEBOUNCE_MS = 300;
/** 滚轮推拉的结束判定：没人再滚 400ms 就当一次操作结束。 */
const WHEEL_IDLE_MS = 400;
let wheelTimer = null;
/**
 * 存档这一行的固定前缀：说清「存在哪」。
 *
 * 场景的正本就是画布（宿主保存时用 `scene.get` 取走、写进画布 viewport），
 * 这里的 localStorage 只是**应急副本**：画布场景读不出来时（离线、坏数据、
 * 老页面不认 scene.apply）还有一份能找回的东西。两处都说清楚，别让用户以为
 * 「本机这份」就是全部。
 */
const SAVE_SCOPE_HINT = canvasScope === 'unsaved'
    ? '自动跟随画布保存（当前画布还没存到服务器，先记在「未保存画布」名下）· 本机另存一份应急副本'
    : '自动跟随画布保存 · 本机另存一份应急副本（换机器 / 清站点数据不会丢，画布里那份说了算）';
/** 宿主送来的画布场景是否已经落地：落地后本机副本降级为应急，不再提示"已恢复本机存档"。 */
let canvasSceneLoaded = false;
const ui = createUI(root, {
    onShot(patch) {
        beginEdit();
        applyShot(patch);
    },
    onShotSelect(shotId) {
        selectShot(shotId);
    },
    onAddShot() {
        beginEdit();
        try {
            const created = addShot(doc);
            doc = created;
            activeShotId = doc.activeShotId;
            applyDoc(false);
            layoutPreview();
            ui.sync(doc, activeShotId);
            ui.setStatus(`已加机位 ${activeShotId}（共 ${doc.shots.length} 个）`);
        }
        catch (error) {
            ui.setStatus(error instanceof Error ? error.message : String(error));
        }
        endEdit();
    },
    onPose(presetId) {
        if (!presetId)
            return;
        beginEdit();
        try {
            doc = setPosePreset(doc, doc.subjects[0].id, presetId);
            applyDoc(true);
            ui.sync(doc, activeShotId);
            ui.setStatus(`姿势已换成「${presetId}」`);
        }
        catch (error) {
            ui.setStatus(error instanceof Error ? error.message : String(error));
        }
        endEdit();
    },
    onSubjectKind(kind) {
        changeSubjectKind(kind);
    },
    onModelFiles(files) {
        void importModels(files);
    },
    onShotPreset(preset) {
        beginEdit();
        try {
            doc = applyCreativePreset(doc, currentShot().id, preset);
            applyDoc(false);
            ui.sync(doc, activeShotId);
        }
        catch (error) {
            ui.setStatus(describeSceneError(error));
        }
        endEdit();
    },
    onGuide() {
        guide?.open();
    },
    onKeyLight(patch) {
        beginEdit();
        updateLights({ key: { ...doc.lights.key, ...patch } });
    },
    onRimLight(patch) {
        beginEdit();
        updateLights({ rim: { ...doc.lights.rim, ...patch } });
        // checkbox 没有松手事件，改一次就是一步
        if (patch.enabled !== undefined)
            endEdit();
    },
    onAmbient(intensity) {
        beginEdit();
        updateLights({ ambient: { ...doc.lights.ambient, intensity } });
    },
    onExportAll() {
        void exportAllAndSend();
    },
    onMotion(presetId) {
        beginEdit();
        try {
            doc = setShotMotion(doc, currentShot().id, presetId === '' ? null : presetId);
            applyDoc(false);
            layoutPreview();
            ui.sync(doc, activeShotId);
            if (presetId === '') {
                ui.setStatus('已回到静态机位');
            }
            else {
                const preset = findMotionPreset(presetId);
                ui.setStatus(`运镜已换成「${preset?.label ?? presetId}」：导出三帧看会不会出画`);
            }
        }
        catch (error) {
            ui.setStatus(error instanceof Error ? error.message : String(error));
        }
        endEdit();
    },
    onExportMotion() {
        void exportMotionAndSend();
    },
    onMove(x, z) {
        beginEdit();
        doc = moveSubjectOnGround(doc, doc.subjects[0].id, x, z);
        applyDoc(true);
        ui.sync(doc, activeShotId);
    },
    onYaw(deg) {
        beginEdit();
        doc = patchSubjectYaw(deg);
        applyDoc(true);
        ui.sync(doc, activeShotId);
    },
    onAspect(aspect) {
        beginEdit();
        applyShot({ aspect });
        endEdit();
    },
    onExport() {
        void exportAndSend();
    },
    onRefFiles(files) {
        void addLocalFiles(files);
    },
    onUndo() {
        undoScene();
    },
    onRedo() {
        redoScene();
    },
    onClearScene() {
        clearScene();
    },
    onCommit() {
        endEdit();
    },
});
function selectShot(shotId) {
    if (!doc.shots.some((shot) => shot.id === shotId))
        return;
    doc = { ...doc, activeShotId: shotId };
    activeShotId = shotId;
    layoutPreview();
    ui.sync(doc, activeShotId);
}
function replaceStageAssets(next, releasePrevious = true) {
    const previous = stageAssets;
    stageAssets = next;
    try {
        rebuildScene();
    }
    catch (error) {
        stageAssets = previous;
        throw error;
    }
    if (releasePrevious && previous !== next)
        previous.release?.();
}
function showModelPersistence(assets, fileName) {
    if (!assets.importedModel)
        return;
    const persistence = assets.persistence;
    if (persistence?.persistent) {
        ui.setModelStatus?.(`${fileName} 已保存到当前浏览器，可按 modelId 恢复`, 'ok');
        return;
    }
    ui.setModelStatus?.(`${fileName} 仅保留在当前会话：${persistence?.reason || 'IndexedDB 不可用'}；换浏览器或清理站点数据后需重新导入`, 'warn');
}
async function resolveModelAssets(targetDoc) {
    const operation = ++modelOperation;
    const wasShowingFailure = modelFailureShown;
    const custom = targetDoc.subjects.find((subject) => subject.kind === 'importedModel');
    if (custom)
        ui.setModelStatus?.(`正在恢复 ${custom.fileName}…`, 'info');
    try {
        const assets = await loadStageAssets(targetDoc, loadSilverHairedGirl);
        if (operation !== modelOperation) {
            assets.release?.();
            return;
        }
        staticModelError = '';
        replaceStageAssets(assets);
        layoutPreview();
        clearModelFailure();
        if (custom)
            showModelPersistence(assets, custom.fileName ?? custom.modelId);
        else if (wasShowingFailure)
            ui.setModelStatus?.('人物模型已就绪，可以正常预览与导出', 'ok');
    }
    catch (error) {
        if (operation !== modelOperation)
            return;
        staticModelError = describeSceneError(error);
        replaceStageAssets({});
        layoutPreview();
        reportStaticModelFailure();
    }
}
function changeSubjectKind(kind) {
    beginEdit();
    const subject = doc.subjects[0];
    if (!subject || kind === 'importedModel') {
        endEdit();
        return;
    }
    ++modelOperation;
    staticModelError = '';
    doc = patchSubject(doc, subject.id, {
        kind,
        name: kind === 'silverHairedGirl' ? '银发少女' : '关节示意人偶',
        modelId: undefined,
        fileName: undefined,
        format: undefined,
    });
    replaceStageAssets({});
    applyDoc(false);
    ui.sync(doc, activeShotId);
    if (kind === 'mannequin') {
        // 上一个人物加载失败时错误留在后端徽标上：人偶不需要外部模型，徽标要还原
        clearModelFailure();
        ui.setModelStatus?.('当前为关节示意人偶，可设置姿势并导出，不会冒充自定义模型', 'ok');
        ui.setStatus('已显式切换为关节示意人偶：可设置姿势并导出');
    }
    else {
        void resolveModelAssets(doc);
    }
    endEdit();
}
async function importModels(files) {
    if (files.length === 0)
        return;
    const operation = ++modelOperation;
    ui.setModelStatus?.(`正在导入 ${files.length} 个模型相关文件…`, 'info');
    try {
        const imported = await importModelFiles(files);
        if (operation !== modelOperation) {
            imported.dispose();
            return;
        }
        const subject = doc.subjects[0];
        if (!subject) {
            imported.dispose();
            return;
        }
        const previousDoc = doc;
        const previousAssets = stageAssets;
        const previousStaticModelError = staticModelError;
        const previousModelFailureShown = modelFailureShown;
        const assets = {
            importedModel: imported.template,
            persistence: imported.persistence,
            release: imported.dispose,
        };
        beginEdit();
        try {
            staticModelError = '';
            doc = patchSubject(doc, subject.id, {
                kind: 'importedModel',
                name: imported.fileName,
                modelId: imported.modelId,
                fileName: imported.fileName,
                format: imported.format,
            });
            replaceStageAssets(assets, false);
            applyDoc(false);
            ui.sync(doc, activeShotId);
            clearModelFailure();
            showModelPersistence(assets, imported.fileName);
            ui.setStatus(`已导入 ${imported.fileName}（${imported.format}）；页内预览与导出已使用该模型`);
            endEdit();
        }
        catch (error) {
            doc = previousDoc;
            stageAssets = previousAssets;
            staticModelError = previousStaticModelError;
            modelFailureShown = previousModelFailureShown;
            edit.adopt();
            try {
                rebuildScene();
                layoutPreview();
                ui.sync(doc, activeShotId);
            }
            finally {
                assets.release?.();
                refreshHistory();
            }
            throw error;
        }
        if (previousAssets !== assets)
            previousAssets.release?.();
    }
    catch (error) {
        if (operation !== modelOperation)
            return;
        const reason = describeSceneError(error);
        ui.setModelStatus?.(reason, 'error');
        ui.setStatus(`模型导入失败：${reason}；仍保留导入前的主体`);
    }
}
function currentShot() {
    const shot = doc.shots.find((item) => item.id === activeShotId) ?? doc.shots[0];
    if (!shot)
        throw new Error('场景里没有机位');
    return shot;
}
/** 灯光只更新光照组，不重建几何（拖灯滑块要跟手）。 */
function updateLights(patch) {
    doc = patchLights(doc, patch);
    if (scene)
        applyLighting(scene, doc.lights);
    renderPreview();
    ui.sync(doc, activeShotId);
}
function patchSubjectYaw(deg) {
    const subject = doc.subjects[0];
    if (!subject)
        return doc;
    return {
        ...doc,
        revision: doc.revision + 1,
        subjects: doc.subjects.map((item) => item.id === subject.id ? { ...item, yaw: toRad(deg) } : item),
    };
}
/** 改机位参数。只改相机参数时不重建场景（拖动时才顺滑）。 */
function applyShot(patch) {
    const shotId = currentShot().id;
    doc = resyncMotion(patchShot(doc, shotId, patch), shotId);
    applyDoc(false);
    layoutPreview();
    ui.sync(doc, activeShotId);
}
/**
 * 相机滑块的起点就是运镜的起点。
 *
 * 选好运镜后再拖方位角/距离，帧序列要按新的起点重算 —— 否则预览跟滑块脱节，
 * 用户会以为"拖不动"。没有运镜（预设为空）时原样返回。
 */
function resyncMotion(next, shotId) {
    const shot = next.shots.find((item) => item.id === shotId);
    const preset = shot?.motion?.preset;
    if (!preset)
        return next;
    try {
        return setShotMotion(next, shotId, preset);
    }
    catch {
        // 预设认不出（比如老档里存了已删掉的预设）就保持原样，不让滑块因为运镜坏掉
        return next;
    }
}
function rebuildScene() {
    if (scene)
        disposeStage(scene);
    scene = buildStage(doc, stageAssets);
}
function showBackend(change) {
    const mode = change.mode === 'auto' ? '自动 · ' : '';
    const hardware = change.hardware ? ` · ${change.hardware}` : '';
    const textureLimit = change.backend === 'cpu' ? ' · 无纹理贴图' : '';
    ui.setBackend?.(`${mode}${change.label}${hardware}${textureLimit}`, change.warning ? 'warn' : 'ok');
}
function reportStaticModelFailure() {
    const custom = doc.subjects.find((subject) => subject.kind === 'importedModel');
    if (!staticModelError || (!custom && !doc.subjects.some((subject) => subject.kind === 'silverHairedGirl')))
        return false;
    const message = `${staticModelError}；当前仅显示关节示意人偶，${custom ? '自定义模型' : '静态 GLB '}导出不可用；可显式切换为关节示意人偶后导出`;
    modelFailureShown = true;
    ui.setModelStatus?.(message, 'error');
    ui.setStatus(message);
    ui.setBackend?.(message, 'error');
    bridge?.notify(message, 'error');
    return true;
}
/**
 * 从"模型加载失败"恢复过来之后，把界面还原。
 *
 * 失败时错误被写进了后端徽标（"…导出不可用"）；恢复路径如果不把它清掉，
 * 界面会一直说导出不可用，而实际上已经正常了。
 */
function clearModelFailure() {
    if (!modelFailureShown)
        return;
    modelFailureShown = false;
    if (activeBackend)
        showBackend(activeBackend);
}
function reportPreviewFailure(error) {
    const reason = describeSceneError(error);
    lastPreviewError = reason;
    if (lastNotifiedPreviewError === reason)
        return;
    lastNotifiedPreviewError = reason;
    const backend = activeBackend?.label ?? '渲染后端不可用';
    ui.setStatus(`预览渲染失败（${backend}）：${reason}`);
    ui.setBackend?.(`${backend} · 预览渲染失败：${reason}`, 'error');
    bridge?.notify(`3D 导演台预览渲染失败（${backend}）：${reason}`, 'error');
}
function renderPreview() {
    if (!renderer || !scene)
        return false;
    try {
        renderer.render(scene, camera);
        if (lastPreviewError && activeBackend)
            showBackend(activeBackend);
        lastPreviewError = '';
        lastNotifiedPreviewError = '';
        return true;
    }
    catch (error) {
        reportPreviewFailure(error);
        return false;
    }
}
/** 预览画布按画幅在可用空间里等比放置；`rebuild` 只在几何真的变了时才做。 */
function applyDoc(rebuild) {
    if (rebuild || !scene)
        rebuildScene();
    layoutPreview();
}
function layoutPreview() {
    const shot = currentShot();
    const aspect = SHOT_ASPECT_RATIO[shot.aspect];
    const rect = ui.frame.getBoundingClientRect();
    previewFrame = { width: rect.width, height: rect.height };
    const availableWidth = Math.max(1, Math.floor(rect.width || 960));
    const availableHeight = Math.max(1, Math.floor(rect.height || 540));
    let width = availableWidth;
    let height = Math.round(width / aspect);
    if (height > availableHeight) {
        height = availableHeight;
        width = Math.round(height * aspect);
    }
    ui.canvas.style.width = `${width}px`;
    ui.canvas.style.height = `${height}px`;
    try {
        if (renderer)
            renderer.setSize(width, height, false);
        camera = makeCamera(shot, width, height);
    }
    catch (error) {
        reportPreviewFailure(error);
        return;
    }
    const rendered = renderPreview();
    const { width: outWidth, height: outHeight } = pngSize(shot.aspect);
    if (rendered)
        ui.setStatus(`预览 ${width}×${height} · 导出 ${outWidth}×${outHeight} PNG · ${shot.label}`);
}
function installPointerControls() {
    const canvas = ui.canvas;
    let dragging = false;
    let jointDrag = null;
    let lastX = 0;
    let lastY = 0;
    canvas.addEventListener('pointerdown', (eventObject) => {
        lastX = eventObject.clientX;
        lastY = eventObject.clientY;
        // 一次拖拽从这里开始：整个拖动过程只会在松手时入栈一条
        beginEdit();
        const hit = hitTest(eventObject);
        if (hit) {
            // 点中人偶关节：这一拖改姿势，不转机位（否则想摆姿势会连机位一起飞）
            const subject = doc.subjects.find((item) => item.id === hit.subjectId);
            const start = subject?.pose[hit.joint] ?? { x: 0, y: 0, z: 0 };
            jointDrag = { hit, start: { ...start } };
            ui.setStatus(`拖关节 ${hit.joint}：左右摆、上下抬（拖空白处转机位）`);
        }
        else {
            dragging = true;
        }
        canvas.setPointerCapture(eventObject.pointerId);
    });
    canvas.addEventListener('pointermove', (eventObject) => {
        const dx = eventObject.clientX - lastX;
        const dy = eventObject.clientY - lastY;
        lastX = eventObject.clientX;
        lastY = eventObject.clientY;
        if (jointDrag) {
            dragJoint(jointDrag, dx, dy);
            return;
        }
        if (!dragging)
            return;
        const shot = currentShot();
        doc = orbitShot(doc, shot.id, shot.azimuthDeg + dx * ORBIT_DEG_PER_PIXEL, shot.elevationDeg - dy * ORBIT_DEG_PER_PIXEL);
        applyDoc(false);
        ui.sync(doc, activeShotId);
    });
    const stop = (eventObject) => {
        const changed = dragging || jointDrag !== null;
        dragging = false;
        jointDrag = null;
        // 松手才落撤销点：拖动过程中不入栈，否则一拖几十条历史
        if (changed)
            endEdit();
        if (canvas.hasPointerCapture(eventObject.pointerId))
            canvas.releasePointerCapture(eventObject.pointerId);
    };
    canvas.addEventListener('pointerup', stop);
    canvas.addEventListener('pointercancel', stop);
    canvas.addEventListener('wheel', (eventObject) => {
        eventObject.preventDefault();
        beginEdit();
        const shot = currentShot();
        const next = Math.min(20, Math.max(1, shot.distance + Math.sign(eventObject.deltaY) * ORBIT_ZOOM_STEP_M));
        applyShot({ distance: Number(next.toFixed(2)) });
        // 滚轮没有"松手"，停手 400ms 就当这次推拉结束
        if (wheelTimer !== null)
            window.clearTimeout(wheelTimer);
        wheelTimer = window.setTimeout(() => {
            wheelTimer = null;
            endEdit();
        }, WHEEL_IDLE_MS);
    }, { passive: false });
}
/** 在预览画布上做一次拾取（只认人偶关节）。 */
function hitTest(eventObject) {
    if (!scene)
        return null;
    const rect = ui.canvas.getBoundingClientRect();
    const ndc = pointerToNdc({ left: rect.left, top: rect.top, width: rect.width, height: rect.height }, eventObject.clientX, eventObject.clientY);
    return pickJoint({ scene, camera, ndc });
}
/**
 * 拖关节：文档里记新角度（导出/回传都吃这份），舞台里就地改 Group 旋转（省一次重建）。
 */
function dragJoint(drag, dx, dy) {
    const rotation = eulerFromDrag(drag.start, dx, dy);
    doc = setJointRotation(doc, drag.hit.subjectId, drag.hit.joint, rotation);
    if (scene) {
        const mannequin = findMannequin(scene, drag.hit.subjectId);
        const group = mannequin?.getObjectByName(drag.hit.joint);
        if (group)
            group.rotation.set(rotation.x, rotation.y, rotation.z);
    }
    renderPreview();
    ui.sync(doc, activeShotId);
}
async function addLocalFiles(files) {
    const accepted = [];
    const warnings = [];
    for (const file of files) {
        if (!/^image\//.test(file.type)) {
            warnings.push(`${file.name} 不是图片，已跳过`);
            continue;
        }
        accepted.push({ blob: file, name: file.name, type: file.type });
    }
    const outcome = await importFiles(accepted);
    if (warnings.length || outcome.warnings.length) {
        ui.setStatus([...warnings, ...outcome.warnings].join('；'));
    }
}
function refreshRefs() {
    ui.setRefs(refs.map((item) => item.name), refs.map((item) => item.url), (index) => {
        const removed = refs.splice(index, 1)[0];
        if (removed)
            URL.revokeObjectURL(removed.url);
        refreshRefs();
    });
}
/** 收下参考图：只登记名字与物体 URL，不解析像素（本轮不做参考图贴地上）。 */
async function importFiles(files) {
    const warnings = [];
    let accepted = 0;
    for (const file of files) {
        if (refs.length >= MAX_REF_IMAGES) {
            warnings.push(`参考图最多 ${MAX_REF_IMAGES} 张，多出的已忽略`);
            break;
        }
        refs.push({ name: file.name, url: URL.createObjectURL(file.blob) });
        accepted += 1;
    }
    if (accepted > 0)
        refreshRefs();
    return { accepted, warnings };
}
/** 导出沿用预览当前的后端（见 render.ts 的 exportRendererMode）：两边永远是同一种画面。 */
function exportOptions() {
    return { backend: activeBackend?.backend };
}
/** 宿主经 RPC 来要当前机位的 PNG（只回文件，不带元数据）。参数在 await 之前求值，天然是同一份快照。 */
async function exportShotForBridge() {
    ui.setBusy(true);
    try {
        return await renderShot(doc, currentShot().id, defaultRenderSeam, exportOptions());
    }
    catch (error) {
        const reason = describeSceneError(error);
        ui.setStatus(`导出失败：${reason}`);
        bridge?.notify(`3D 导演台导出失败：${reason}`, 'error');
        throw error;
    }
    finally {
        ui.setBusy(false);
    }
}
/**
 * 单帧导出：**开始前冻结**文档与机位。
 *
 * `renderShot` 要 await（建舞台、渲染、编码 PNG），这段时间里用户可以切镜头、改参数。
 * PNG 已经按点击那一刻的文档渲染了，元数据若在 await 之后现读，就会把 A 的画面配上
 * B 的分镜身份 —— 回存到画布的节点标题、剧情意图与参考身份全是错的。
 */
async function exportAndSend() {
    ui.setBusy(true);
    try {
        const snapshot = doc;
        const shot = currentShot();
        const file = await renderShot(snapshot, shot.id, defaultRenderSeam, exportOptions());
        if (bridge)
            bridge.sendExport(file, exportMetadataForShot(shot));
        ui.setStatus(`已回传 ${file.name}（${Math.round(file.size / 1024)} KB）`);
    }
    catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        ui.setStatus(`导出失败：${reason}`);
        if (bridge)
            bridge.notify(`3D 导演台导出失败：${reason}`, 'error');
    }
    finally {
        ui.setBusy(false);
    }
}
/**
 * 一次把所有机位渲染成 PNG 并逐张回传。
 *
 * 宿主侧把它们排进同一个待回存队列（一张一个位置，先到先排，谁也覆盖不了谁），
 * 用户点一次「回存」才逐张上传、逐张建 image 节点 —— 所以这里只负责把 N 张按机位顺序
 * 送出去，不假设宿主会替你攒批，也不假设它会替你建节点。
 *
 * 整批共用同一份冻结快照，并且只恢复一次模型：逐张 await 期间文档可能被改，
 * 中途换快照会让同一批里前几张与后几张来自不同版本的布置。
 */
async function exportAllAndSend() {
    ui.setBusy(true);
    try {
        doc = ensureFourShots(doc);
        const snapshot = doc;
        const names = [];
        const files = await renderShotBatch(snapshot, snapshot.shots.map((shot) => ({ shotId: shot.id })), defaultRenderSeam, exportOptions());
        for (const [index, file] of files.entries()) {
            const shot = snapshot.shots[index];
            if (bridge)
                bridge.sendExport(file, exportMetadataForShot(shot));
            names.push(file.name);
        }
        activeShotId = currentShot().id;
        layoutPreview();
        ui.sync(doc, activeShotId);
        ui.setStatus(`已回传 ${names.length} 张：${names.join('、')}`);
    }
    catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        ui.setStatus(`批量导出失败：${reason}`);
        if (bridge)
            bridge.notify(`3D 导演台批量导出失败：${reason}`, 'error');
    }
    finally {
        ui.setBusy(false);
    }
}
/**
 * 运镜三帧：t=0 / 中段 / 末帧各渲一张 PNG，逐张回传。
 *
 * 这是本轮"运镜预演"的全部产出 —— 一条运镜在这个空间里会不会出画/穿模/丢主体，
 * 三张静帧足够回答，不需要播放循环。
 *
 * 机位与文档在 await 之前冻结：帧画面与 `motionPreset` / `timeSec` 必须来自同一份运镜。
 */
async function exportMotionAndSend() {
    const shot = currentShot();
    if (!shot.motion || shot.motion.frames.length === 0) {
        ui.setStatus('当前机位没有运镜：先在「运镜」里选一个');
        return;
    }
    ui.setBusy(true);
    try {
        const snapshot = doc;
        const files = await renderMotionFrames(snapshot, shot.id, defaultRenderSeam, exportOptions());
        const times = motionFrameTimes(shot.motion);
        for (const [index, file] of files.entries()) {
            if (bridge)
                bridge.sendExport(file, exportMetadataForShot(shot, times[index]));
        }
        ui.setStatus(`已回传 ${files.length} 帧：${files.map((file) => file.name).join('、')}`);
    }
    catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        ui.setStatus(`运镜三帧导出失败：${reason}`);
        if (bridge)
            bridge.notify(`3D 导演台运镜导出失败：${reason}`, 'error');
    }
    finally {
        ui.setBusy(false);
    }
}
/**
 * 一次操作的开始：把「改之前的文档」记下来。
 *
 * 连续拖动（pointermove / input）会反复调它，但只有第一次生效 —— 所以一次拖拽
 * 最终只会在松手时往撤销栈里落一条，而不是每帧一条。
 */
function beginEdit() {
    // 拖动过程中的每次 pointermove / input 都会调到这里，只有第一次真正记快照
    edit.begin();
}
/** 一次操作的结束：真的改了东西才入栈一条，并落一次本机存档。 */
function endEdit() {
    edit.commit();
}
function refreshHistory() {
    const depth = sceneHistory.depth();
    ui.setHistory(depth.undo > 0, depth.redo > 0);
}
/**
 * 存档这一行永远带上 scope 说明：用户必须能一眼看出「这份场景只在本机这个浏览器里」，
 * 而不是误以为它跟着画布一起存进了服务器。
 */
function saveLineText(extra = '') {
    return extra ? `${SAVE_SCOPE_HINT} · ${extra}` : SAVE_SCOPE_HINT;
}
/** 抖一下再写：连续拖动不必每次都序列化整份文档。 */
function scheduleSave() {
    if (saveTimer !== null)
        window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
        saveTimer = null;
        flushSave();
        // 画布是场景的正本：本机副本落盘后请宿主来取（scene.get），去抖窗口内的改动合并成一次。
        // 只在用户改动后报告；宿主送来的场景落地（applyScene）不回声。
        bridge?.sceneChanged();
    }, SAVE_DEBOUNCE_MS);
}
/**
 * 立刻写一次。三种失败都要出声：存储不可用 / 满了 / 其它异常，
 * 一律显示「这次没存上」，绝不静默吞掉。
 */
function flushSave() {
    if (saveTimer !== null) {
        window.clearTimeout(saveTimer);
        saveTimer = null;
    }
    const result = saveScene(storage, canvasScope, doc);
    if (result.ok) {
        savedAt = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        ui.setSave(saveLineText(`已保存 ${savedAt}`), 'ok');
        return;
    }
    ui.setSave(saveLineText(`这次没存上：${result.message}`), 'error');
}
/** 撤销/重做共用：换文档 → 重建舞台 → 刷新界面与按钮。 */
/** 人物身份：种类 + 导入模型 id。换文档后身份变了，模板就得重新解析。 */
function subjectIdentity(target) {
    const subject = target.subjects[0];
    return subject ? `${subject.kind}:${subject.modelId ?? ''}` : '';
}
function adoptDoc(next) {
    // 撤销/重做直接换文档：悬挂的快照不再是对照基准，丢掉，免得下一次 commit 记错
    edit.adopt();
    // 撤销/重做把人物换成了另一个（银发少女 ↔ 关节人偶 ↔ 导入模型）：模板要跟着换。
    // 不换的话缺的那个会被画成人偶替身 —— 预览是替身、下拉框却显示另一个人，而导出用的是真模型。
    const subjectChanged = subjectIdentity(next) !== subjectIdentity(doc);
    if (subjectChanged)
        replaceStageAssets({});
    doc = next;
    activeShotId = doc.activeShotId || doc.shots[0].id;
    applyDoc(true);
    layoutPreview();
    ui.sync(doc, activeShotId);
    refreshHistory();
    if (subjectChanged)
        void resolveModelAssets(next);
}
function undoScene() {
    const target = sceneHistory.undo(doc);
    if (!target) {
        ui.setStatus('没有可以撤销的操作');
        refreshHistory();
        return;
    }
    adoptDoc(target);
    scheduleSave();
    ui.setStatus('已撤销上一步');
}
function redoScene() {
    const target = sceneHistory.redo(doc);
    if (!target) {
        ui.setStatus('没有可以重做的操作');
        refreshHistory();
        return;
    }
    adoptDoc(target);
    scheduleSave();
    ui.setStatus('已重做');
}
/** 清空：回到默认布置，同时把本机存档重置（先删再写回默认，顺带给「满了」腾地方）。 */
function clearScene() {
    beginEdit();
    clearStoredScene(storage, canvasScope);
    savedAt = '';
    adoptDoc(createEmptyScene());
    void resolveModelAssets(doc);
    endEdit();
    flushSave();
    // 这一步直接落盘、没走去抖：立刻告诉宿主，画布里的场景才会同步清掉
    bridge?.sceneChanged();
    ui.setStatus('已清空场景（可以用「撤销」找回）');
}
/** 宿主来取场景（保存画布时会调）。给的是深拷贝，避免宿主手里攥着我们的可变对象。 */
function getScene() {
    return JSON.parse(JSON.stringify(doc));
}
/**
 * 宿主送来画布里的场景（打开画布时调）。
 *
 * 优先级：**画布说了算**。本机副本只在画布没有场景时兜底，所以这里一旦拿到
 * 可用场景就整份换掉当前文档；解析不了就如实回错误，让宿主把"这份画布的场景读不出来"
 * 显示给用户，绝不悄悄退化成默认场景再让用户保存覆盖掉原数据。
 */
function applyScene(scene) {
    if (scene === undefined || scene === null) {
        // 画布明确说"没有场景"：保留本机副本（可能是刚才崩掉前没保存上的那份）
        return { ok: true };
    }
    let parsed;
    try {
        parsed = parseSceneDoc(scene);
    }
    catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        ui.setSave(`画布里的场景读不出来：${reason}（本机副本没有动，可以继续编辑再保存）`, 'error');
        return { ok: false, message: reason };
    }
    // 换文档但不入撤销栈：这是"打开画布"，不是用户的一步操作
    sceneHistory.clear();
    canvasSceneLoaded = true;
    // 上一个场景遗留的模型错误与这份场景无关：先清掉。否则解析还没完成时它就会被当成
    // 这份场景的错误报给用户（还会通知宿主"导出不可用"），而实际上这份场景的人物加载得很好
    const previousSubject = subjectIdentity(doc);
    staticModelError = '';
    replaceStageAssets({});
    adoptDoc(parsed);
    if (subjectIdentity(parsed) === previousSubject)
        void resolveModelAssets(parsed);
    flushSave();
    // 新场景的人物如果也加载失败，resolveModelAssets 会用真实原因覆盖这句话
    ui.setStatus(`已从画布载入场景 · ${parsed.shots.length} 个机位`);
    return { ok: true };
}
function applyShotContext(context) {
    try {
        doc = applyDirectorShotContext(doc, context);
        activeShotId = doc.activeShotId;
        applyDoc(false);
        ui.sync(doc, activeShotId);
        scheduleSave();
        return { ok: true };
    }
    catch (error) {
        return { ok: false, message: describeSceneError(error) };
    }
}
/** 宿主回读当前镜头的上下文；当前机位没绑定分镜时为 null（不伪造分组身份）。 */
function getShotContext() {
    return shotContextFromShot(currentShot());
}
let pageDisposed = false;
let pageSuspended = false;
function installFrameResizeObserver() {
    if (frameResizeObserver || pageDisposed || typeof ResizeObserver === 'undefined')
        return;
    frameResizeObserver = new ResizeObserver(() => {
        const rect = ui.frame.getBoundingClientRect();
        if (rect.width === previewFrame?.width && rect.height === previewFrame?.height)
            return;
        layoutPreview();
    });
    frameResizeObserver.observe(ui.frame);
}
function disconnectFrameResizeObserver() {
    frameResizeObserver?.disconnect();
    frameResizeObserver = null;
}
function suspendPage() {
    if (pageDisposed || pageSuspended)
        return;
    pageSuspended = true;
    disconnectFrameResizeObserver();
    flushSave();
    ++modelOperation;
    replaceStageAssets({});
    guide?.dispose();
}
function resumePage() {
    if (pageDisposed || !pageSuspended)
        return;
    pageSuspended = false;
    installFrameResizeObserver();
    void resolveModelAssets(doc);
}
function disposePage() {
    if (pageDisposed)
        return;
    pageDisposed = true;
    pageSuspended = false;
    disconnectFrameResizeObserver();
    flushSave();
    ++modelOperation;
    const assets = stageAssets;
    stageAssets = {};
    assets.release?.();
    if (scene) {
        disposeStage(scene);
        scene = null;
    }
    renderer?.dispose();
    renderer = null;
    bridge?.dispose();
    bridge = null;
    guide?.dispose();
    for (const ref of refs.splice(0))
        URL.revokeObjectURL(ref.url);
    ui.destroy();
}
async function boot() {
    // 先读本机存档，再建舞台：否则会先渲一遍默认场景再跳成恢复出来的样子
    const restored = loadScene(storage, canvasScope);
    doc = restored.doc;
    activeShotId = doc.activeShotId;
    let startupError = '';
    const mode = rendererModeFromSearch(window.location.search);
    await resolveModelAssets(doc);
    try {
        renderer = createRenderer({
            canvas: ui.canvas,
            mode,
            onChange(change) {
                activeBackend = change;
                showBackend(change);
            },
            onError(error) {
                if (mode === 'auto' && !activeBackend) {
                    ui.setStatus(`WebGL2 初始化失败：${describeSceneError(error)}；正在尝试 CPU 软件渲染`);
                }
            },
        });
        renderer.setPixelRatio?.(Math.min(2, window.devicePixelRatio || 1));
        rebuildScene();
        layoutPreview();
        if (lastPreviewError)
            throw new Error(lastPreviewError);
    }
    catch (error) {
        startupError = describeSceneError(error);
        renderer?.dispose();
        renderer = null;
    }
    installPointerControls();
    refreshRefs();
    ui.sync(doc, activeShotId);
    bridge = installDirector3dBridge({
        win: window,
        app: {
            importFiles,
            exportShot: exportShotForBridge,
            getScene,
            applyScene,
            applyShotContext,
            getShotContext,
            getLanguage: () => language,
            setLanguage: (next) => {
                language = next;
                document.documentElement.lang = next;
                try {
                    window.localStorage.setItem('huabu.studio.language.director3d', next);
                }
                catch {
                    // 隐私模式下 localStorage 可能不可写：语言只影响本页文案，写不进去不算错误
                }
            },
        },
    });
    if (startupError) {
        const message = `${startupError}；预览与导出不可用`;
        ui.setStatus(`3D 导演台启动失败：${message}`);
        ui.setBackend?.(message, 'error');
        // 失败页不能回应 hello（现有协议会报 appReady:true）；等宿主挂好事件后只发 notice。
        const failedBridge = bridge;
        bridge = null;
        failedBridge.dispose();
        window.setTimeout(() => {
            failedBridge.notify(`3D 导演台启动失败：${message}`, 'error');
        }, 0);
    }
    else {
        if (activeBackend?.warning)
            bridge.notify(`3D 导演台：${activeBackend.warning}`, 'warn');
        bridge.announceReady();
    }
    installFrameResizeObserver();
    window.addEventListener('resize', () => layoutPreview());
    // bfCache 只挂起并在恢复时重取资源；真正离页才销毁整页。
    window.addEventListener('pagehide', (eventObject) => {
        if (eventObject.persisted)
            suspendPage();
        else
            disposePage();
    });
    window.addEventListener('pageshow', (eventObject) => {
        if (eventObject.persisted)
            resumePage();
    });
    // 撤销/重做走键盘：Ctrl/Cmd+Z、Ctrl/Cmd+Shift+Z、Ctrl+Y。
    // 画布宿主那边的撤销不覆盖这里，所以页内必须自己接住。
    window.addEventListener('keydown', (eventObject) => {
        if (guideDialog instanceof HTMLDialogElement && guideDialog.open)
            return;
        const target = eventObject.target;
        if (target instanceof HTMLElement && (target.isContentEditable
            || target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')))
            return;
        if (!(eventObject.ctrlKey || eventObject.metaKey))
            return;
        const key = eventObject.key.toLowerCase();
        if (key === 'z') {
            eventObject.preventDefault();
            if (eventObject.shiftKey)
                redoScene();
            else
                undoScene();
            return;
        }
        if (key === 'y') {
            eventObject.preventDefault();
            redoScene();
        }
    });
    refreshHistory();
    if (restored.damaged || restored.unavailable) {
        ui.setSave(saveLineText(restored.message), 'warn');
    }
    else {
        ui.setSave(saveLineText(restored.restored ? '已恢复上次的布置' : '还没有改动'), 'ok');
    }
    if (!startupError) {
        if (reportStaticModelFailure()) {
            // 静态资源错误已经完整显示，不再用通用“准备就绪”覆盖它。
        }
        else if (activeBackend?.warning) {
            ui.setStatus(`${activeBackend.warning}；预览与 PNG 导出可继续（CPU 无阴影、无纹理贴图）`);
        }
        else {
            const ready = restored.restored
                ? `已恢复本机存档 · ${DIRECTOR3D_LIMITATIONS.length} 条已知限制`
                : `准备就绪 · ${DIRECTOR3D_LIMITATIONS.length} 条已知限制`;
            ui.setStatus(`${ready} · ${activeBackend?.label ?? '渲染后端未知'}`);
        }
    }
}
await boot();
/** 场景文档解析失败时的兜底提示（`parseSceneDoc` 的错误带路径，直接透给用户）。 */
export function describeSceneError(error) {
    const typed = error;
    if (typed && typeof typed.message === 'string')
        return typed.message;
    return error instanceof Error ? error.message : String(error);
}
