/* eslint-disable */
/*
 * 本文件是生成物，请勿手改。
 * 源码：apps/client/src/studios/filmcraft/filmBridge.ts
 * 生成：node integrations/studios/build-bridges.mjs
 * 说明：桥接代码运行在本项目内嵌的上游 WebAssembly 应用页面里，
 *       只做受控的素材注入 / 导出字节回传，不发任何网络请求，不携带任何凭证。
 */
export const FILM_CHANNEL = 'huabu-studio';
export const FILM_PROTOCOL_VERSION = 1;
import { KERNEL_LANGUAGE_PREF, isStudioLanguage, readKernelLanguage, writeKernelLanguage, } from '../language.js';
const keyOf = (kind, language) => KERNEL_LANGUAGE_PREF[kind].toKernel(language);
/** 界面语言这条偏好的引擎键（与内核 Settings ▸ General 用的是同一个）。 */
const INTERFACE_LANGUAGE_KEY = 'general.interfaceLanguage';
/**
 * 通过内核真实的引擎命令读一个偏好；没有 execute 或命令不存在时返回 undefined。
 * 这里不做范围判断：调用方只传固定键，宿主拿不到任意命令执行。
 */
async function kernelPref(bridge, command, params) {
    try {
        if (typeof bridge.execute !== 'function')
            return undefined;
        const value = await bridge.execute(command, params);
        if (command === 'prefs.get')
            return typeof value === 'string' ? value : undefined;
        return undefined;
    }
    catch {
        return undefined;
    }
}
/** 上游只读 API 白名单：宿主永远拿不到 window.filmcraft 之外的东西。 */
export const FILM_METHODS = [
    'execute',
    'request',
    'commands',
    'inspect',
    'screenshot',
    'importFiles',
    'importUrl',
    'openProject',
    'files',
    'readFile',
    'info',
];
/** 桥接对宿主暴露的 **RPC 方法名**（不是上游 window.filmcraft 的 API 名）。
 *  宿主用这份清单决定渲染哪些按钮；上游 API 名（importFiles 等）不出现在协议里。 */
export const FILM_RPC_METHODS = [
    'hello',
    'import',
    'export',
    'files',
    'readFile',
    'execute',
    'inspect',
    'info',
    'commands',
    'openProject',
    'language.get',
    'language.set',
];
/** 导出产物所在目录（上游 wasm 里的常量：'/exports/'） */
export const FILM_EXPORT_DIR = '/exports/';
/** 允许被当作导出产物的扩展名 */
export const FILM_EXPORT_EXTENSIONS = ['mp4', 'mov', 'webm', 'mkv', 'gif', 'wav', 'png', 'zip'];
/** 允许宿主透传执行的命令命名空间（导出走专门路径，不在此列）。 */
export const SAFE_COMMAND_PREFIXES = [
    'file.',
    'timeline.',
    'edit.',
    'effects.',
    'project.',
    'sequence.',
    'marker.',
];
export const FILM_LIMITATIONS = [
    '单线程 wasm：渲染/解码/导出都在 UI 线程分时推进，长片段导出明显慢于桌面版。',
    '需要线程的命令（渲染预览、代理、遮罩跟踪等）在 Web 版直接报错。',
    '导出写入页面虚拟文件表；未回存的导出只在内存里，刷新即丢。',
];
/** blob-like 判定：跨 realm 的 Blob/File 用 instanceof 会误判，只按能力判断。 */
export function isBlobLike(value) {
    if (!value || typeof value !== 'object')
        return false;
    const candidate = value;
    return typeof candidate.size === 'number' && typeof candidate.slice === 'function';
}
/** 启动错误上报（同 PhotoCraft）：应用没就绪前的 error/unhandledrejection 转成 notice。 */
export function installFilmBootErrorReporter(options) {
    const { win, isReady, emit } = options;
    let reported = false;
    const report = (text) => {
        if (reported || isReady())
            return;
        reported = true;
        emit(text);
    };
    const onError = (event) => {
        const errorEvent = event;
        report(`FilmCraft 启动出错：${errorEvent.message || '未知脚本错误'}`);
    };
    const onRejection = (event) => {
        const rejection = event;
        const reason = rejection.reason;
        report(`FilmCraft 启动被拒绝：${typeof reason === 'string' ? reason : reason?.message ?? String(reason)}`);
    };
    win.addEventListener('error', onError);
    win.addEventListener('unhandledrejection', onRejection);
    return () => {
        win.removeEventListener('error', onError);
        win.removeEventListener('unhandledrejection', onRejection);
    };
}
/** 从 files() 的返回里取最新的一个。 */
export function pickNewest(list) {
    if (!Array.isArray(list) || list.length === 0)
        return null;
    const scored = list.map((item, index) => {
        const t = typeof item?.mtime === 'number' ? item.mtime : typeof item?.modified === 'number' ? item.modified : 0;
        return { item, index, t };
    });
    scored.sort((a, b) => b.t - a.t || b.index - a.index);
    return scored[0].item;
}
/** 是否落在导出目录里（上游固定 /exports/） */
export function isExportPath(path) {
    return typeof path === 'string' && path.toLowerCase().startsWith(FILM_EXPORT_DIR);
}
/** 从虚拟文件表里挑「真正的导出产物」：必须 /exports/ 目录 + 导出格式。
 *  导入的原片（/media/… 或被用户拖进来的原文件）永远不算。 */
export function pickLatestExport(list) {
    if (!Array.isArray(list))
        return null;
    const candidates = list.filter((item) => {
        if (!item || typeof item.path !== 'string')
            return false;
        if (!isExportPath(item.path))
            return false;
        const ext = item.path.split('.').pop()?.toLowerCase() ?? '';
        return FILM_EXPORT_EXTENSIONS.includes(ext);
    });
    return pickNewest(candidates);
}
/** 从 importFiles 的返回里取真实 item id（数字），取不到就返回 undefined——绝不瞎猜。 */
export function extractItemId(item) {
    if (typeof item === 'number' && Number.isFinite(item))
        return item;
    if (!item || typeof item !== 'object')
        return undefined;
    const record = item;
    for (const value of [record.id, record.item, record.itemId, record.item_id]) {
        if (typeof value === 'number' && Number.isFinite(value))
            return value;
    }
    return undefined;
}
/** 命令清单可能是字符串数组，也可能是 {id}/{command}/{name} 对象数组。 */
export function commandIds(commands) {
    if (!Array.isArray(commands))
        return [];
    return commands
        .map((entry) => {
        if (typeof entry === 'string')
            return entry;
        const record = entry;
        const value = record?.id ?? record?.command ?? record?.name;
        return typeof value === 'string' ? value : undefined;
    })
        .filter((id) => typeof id === 'string');
}
export function guessMime(name) {
    const ext = String(name || '').split('.').pop()?.toLowerCase() || '';
    switch (ext) {
        case 'mp4':
        case 'm4v':
            return 'video/mp4';
        case 'mov':
            return 'video/quicktime';
        case 'webm':
            return 'video/webm';
        case 'mkv':
            return 'video/x-matroska';
        case 'png':
            return 'image/png';
        case 'jpg':
        case 'jpeg':
            return 'image/jpeg';
        case 'gif':
            return 'image/gif';
        case 'wav':
            return 'audio/wav';
        case 'fcproj':
            return 'application/json';
        default:
            return 'application/octet-stream';
    }
}
function baseName(path) {
    const parts = String(path || '').split(/[\\/]/);
    return parts[parts.length - 1] || 'export.bin';
}
function toBytes(value) {
    if (value instanceof Uint8Array)
        return value;
    if (value instanceof ArrayBuffer)
        return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
        const view = value;
        return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    }
    if (Array.isArray(value))
        return new Uint8Array(value);
    return null;
}
/** Uint8Array → Blob：复制到独立的 ArrayBuffer，避免 SharedArrayBuffer 型别不兼容。 */
function bytesToBlob(data, type) {
    const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
    copy.set(data);
    return new Blob([copy], { type });
}
/* -------------------------------------------------------------------------------------------
 * R11：分镜成片「同时带入配音」
 *
 * 目标：只按有序视频建一条新序列，然后把每段配音放到**对应镜头真实起点**的独立新音轨上。
 * 时间合同来自固定内核（crates/time/src/lib.rs，TPS = 254 016 000 000）：
 *   - frame_at(t) = floor(t * num / (TPS * den))
 *   - tick_of(f)  = ceil(f * TPS * den / num)
 * 所以裁剪点是「先对绝对结束点向下量化到帧，再换算回 ticks」，不能拿 min 时长直接除帧长
 * （非整除帧率下每帧的 ticks 并不等长）。commands.rs:954–962 会对 timeline.place 的起止
 * 各做一次 snap_nearest：只要结束点本身在帧边界上，snap 就不会把它推出去。
 * ----------------------------------------------------------------------------------------- */
/**
 * 内核还没跑起来时控制请求的固定报错文案（apps/filmcraft-web/src/api.rs:81）。
 *
 * 只有这一种失败是**暂态**：`window.filmcraft` 已存在但 `set_sender` 还没被调用。
 * 别的失败（控制通道关闭、命令本身报错）都是真实终态，不能等、不能重试。
 */
const ENGINE_NOT_RUNNING = /FilmCraft is not running yet/i;
export function isEngineStartingError(error) {
    const message = error instanceof Error ? error.message : String(error);
    return ENGINE_NOT_RUNNING.test(message);
}
/** 内核时间基：每秒 ticks（crates/time TICKS_PER_SECOND）。 */
export const DUBBED_TICKS_PER_SECOND = 254_016_000_000;
/** 一次成片最多 12 个镜头。 */
export const MAX_DUBBED_CLIPS = 12;
/** 整批最多 24 个 seed（12 视频 + 12 配音）。 */
export const MAX_DUBBED_FILES = 24;
const isTick = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/**
 * 一段配音在时间线上真正能放多长。
 *
 * 输入全是内核 ticks：`start` = 对应视频 clip 的真实起点，`videoDuration` = 该 clip 的时长，
 * `audioDuration` = project.inspect 里那一段音频素材的真实时长。
 * 输出 `duration` 是「不越过配音、不越过镜头、且结束点落在帧边界上」的最大长度。
 */
export function planAudioPlacement(input) {
    const { start, videoDuration, audioDuration, rate } = input;
    if (!isTick(start) || !isTick(videoDuration) || !isTick(audioDuration)) {
        return { ok: false, reason: '时间不是有效的整数 ticks' };
    }
    const num = rate?.num;
    const den = rate?.den;
    if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || num <= 0 || den <= 0) {
        return { ok: false, reason: '序列帧率不可用' };
    }
    if (videoDuration <= 0)
        return { ok: false, reason: '镜头时长不可用' };
    if (audioDuration <= 0)
        return { ok: false, reason: '配音时长不可用' };
    const ticksPerSecond = BigInt(DUBBED_TICKS_PER_SECOND);
    const limit = BigInt(start) + BigInt(Math.min(videoDuration, audioDuration));
    const frame = (limit * BigInt(num)) / (ticksPerSecond * BigInt(den));
    const end = (frame * ticksPerSecond * BigInt(den) + BigInt(num) - 1n) / BigInt(num);
    const duration = Number(end - BigInt(start));
    if (!Number.isSafeInteger(duration) || duration <= 0) {
        return { ok: false, reason: '不足一帧：这段配音短到无法落在剪辑帧上' };
    }
    return { ok: true, start, duration };
}
function wireKind(mime) {
    const normalized = String(mime || '').split(';')[0].trim().toLowerCase();
    if (normalized.startsWith('video/'))
        return 'video';
    if (normalized.startsWith('audio/'))
        return 'audio';
    return 'other';
}
/**
 * 严格校验宿主传进来的计划。
 *
 * 计划要穿过 session → Host → iframe，属于可被伪造的输入：索引必须落在文件范围内、
 * 视频位必须正好是 0..N-1 的顺序、音频位互不重复、类型必须与文件 MIME 对得上。
 */
export function validateDubbedPlan(plan, fileKinds) {
    const clips = plan?.clips;
    if (!Array.isArray(clips))
        return { ok: false, message: '配音计划缺少 clips 列表' };
    if (clips.length === 0)
        return { ok: false, message: '配音计划里没有镜头' };
    if (clips.length > MAX_DUBBED_CLIPS) {
        return { ok: false, message: `配音计划最多 ${MAX_DUBBED_CLIPS} 个镜头，收到 ${clips.length} 个` };
    }
    if (fileKinds.length > MAX_DUBBED_FILES) {
        return { ok: false, message: `整批最多 ${MAX_DUBBED_FILES} 个素材，收到 ${fileKinds.length} 个` };
    }
    const usedAudio = new Set();
    const resolved = [];
    for (let index = 0; index < clips.length; index += 1) {
        const clip = clips[index];
        if (!clip || typeof clip !== 'object')
            return { ok: false, message: `第 ${index + 1} 段计划不是对象` };
        if (clip.video !== index) {
            return { ok: false, message: `配音计划的镜头顺序必须与视频位一致（第 ${index + 1} 段是 ${String(clip.video)}）` };
        }
        if (fileKinds[index] !== 'video') {
            return { ok: false, message: `第 ${index + 1} 个素材不是视频` };
        }
        const label = typeof clip.label === 'string' && clip.label.trim() ? clip.label.trim().slice(0, 60) : `镜头${index + 1}`;
        if (clip.audio === undefined || clip.audio === null) {
            resolved.push({ video: index, audio: null, label });
            continue;
        }
        if (!Number.isInteger(clip.audio))
            return { ok: false, message: `「${label}」的配音位不是整数` };
        const audio = clip.audio;
        if (audio < 0 || audio >= fileKinds.length) {
            return { ok: false, message: `「${label}」的配音位越界（${audio}）` };
        }
        if (fileKinds[audio] !== 'audio')
            return { ok: false, message: `「${label}」的配音位不是音频素材` };
        if (usedAudio.has(audio))
            return { ok: false, message: `同一段配音被用了两次（文件位 ${audio}）` };
        usedAudio.add(audio);
        resolved.push({ video: index, audio, label });
    }
    return { ok: true, clips: resolved };
}
/* -------------------------------------------------------------------------------------------
 * R15：分镜成片「同时带入字幕」
 *
 * 固定内核的字幕渲染（crates/captions/src/burn.rs）有两个必须迁就的事实：
 *   1. 自动换行只按 ASCII 空格分词，中文整行是一个"词"，超宽就**直接裁到画幅外**（不报错）；
 *   2. 字号按 1080 行高归一化（`px = size * h / 1080`），同一 size 在竖屏会等比放大。
 * 所以宿主侧就把文本切成「每行 ≤16 码点」并显式写进 `\n`，桥接再按序列真实画幅算一个安全字号，
 * 让方形/竖屏都不裁切；最终 captions.list 必须逐段比对**含显示换行**的文本。
 * ----------------------------------------------------------------------------------------- */
/** 与 canvas/assembly/captionDrafts.ts 同一组上限（测试会比对两处常量）。 */
export const CAPTION_LIMITS = {
    maxSegments: 1200,
    maxCodepointsPerShot: 2000,
    maxSegmentCodepoints: 32,
    maxLineCodepoints: 16,
};
/** 新建字幕轨的名字（最终校验要认它，不改用户既有轨道）。 */
export const CAPTION_TRACK_NAME = '分镜字幕';
const captionVisibleLength = (text) => {
    let count = 0;
    for (const char of text)
        if (char !== '\n')
            count += 1;
    return count;
};
const CAPTION_FORBIDDEN = /[\r\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
/**
 * 严格校验字幕计划（宿主可能被篡改，或者旧会话里存着不合法的形状）。
 *
 * 只认「索引 + 已切好的文本段」；每段 ≤32 码点、每行 ≤16 码点、每镜 ≤2000 码点、整批 ≤1200 段。
 */
export function validateCaptionPlan(plan, videoCount) {
    const clips = plan?.clips;
    if (!Array.isArray(clips))
        return { ok: false, message: '字幕计划缺少 clips 列表' };
    if (videoCount < 1 || videoCount > MAX_DUBBED_CLIPS) {
        return { ok: false, message: `字幕计划最多 ${MAX_DUBBED_CLIPS} 个镜头，收到 ${videoCount} 个` };
    }
    if (clips.length !== videoCount) {
        return { ok: false, message: `字幕计划的镜头数（${clips.length}）与视频段数（${videoCount}）对不上` };
    }
    const resolved = [];
    let total = 0;
    for (let index = 0; index < clips.length; index += 1) {
        const clip = clips[index];
        if (!clip || typeof clip !== 'object')
            return { ok: false, message: `第 ${index + 1} 段字幕计划不是对象` };
        if (clip.video !== index) {
            return { ok: false, message: `字幕计划的镜头顺序必须与视频位一致（第 ${index + 1} 段是 ${String(clip.video)}）` };
        }
        if (!Array.isArray(clip.segments))
            return { ok: false, message: `第 ${index + 1} 段字幕缺少 segments 列表` };
        const segments = [];
        let shotLength = 0;
        for (let s = 0; s < clip.segments.length; s += 1) {
            const raw = clip.segments[s];
            if (typeof raw !== 'string')
                return { ok: false, message: `第 ${index + 1} 镜第 ${s + 1} 段字幕不是文本` };
            if (!raw.trim())
                return { ok: false, message: `第 ${index + 1} 镜第 ${s + 1} 段字幕是空白` };
            if (CAPTION_FORBIDDEN.test(raw)) {
                return { ok: false, message: `第 ${index + 1} 镜第 ${s + 1} 段字幕含控制字符` };
            }
            const visible = captionVisibleLength(raw);
            if (visible > CAPTION_LIMITS.maxSegmentCodepoints) {
                return {
                    ok: false,
                    message: `第 ${index + 1} 镜第 ${s + 1} 段字幕有 ${visible} 个码点，超过每段 ${CAPTION_LIMITS.maxSegmentCodepoints} 的上限`,
                };
            }
            for (const line of raw.split('\n')) {
                const lineLength = captionVisibleLength(line);
                if (lineLength === 0)
                    return { ok: false, message: `第 ${index + 1} 镜第 ${s + 1} 段字幕有空行` };
                if (lineLength > CAPTION_LIMITS.maxLineCodepoints) {
                    return {
                        ok: false,
                        message: `第 ${index + 1} 镜第 ${s + 1} 段字幕有一行 ${lineLength} 个码点，超过每行 ${CAPTION_LIMITS.maxLineCodepoints} 的上限（竖屏会裁切）`,
                    };
                }
            }
            shotLength += visible;
            segments.push(raw);
        }
        if (shotLength > CAPTION_LIMITS.maxCodepointsPerShot) {
            return {
                ok: false,
                message: `第 ${index + 1} 镜字幕共 ${shotLength} 个码点，超过每镜 ${CAPTION_LIMITS.maxCodepointsPerShot} 的上限`,
            };
        }
        total += segments.length;
        resolved.push({ video: index, segments });
    }
    if (total === 0)
        return { ok: false, message: '字幕计划里一段文本都没有' };
    if (total > CAPTION_LIMITS.maxSegments) {
        return { ok: false, message: `字幕共 ${total} 段，超过一次最多 ${CAPTION_LIMITS.maxSegments} 段的上限` };
    }
    return { ok: true, clips: resolved, segments: total };
}
/**
 * 按镜头真实帧数均分字幕段（整数帧，起点严格相接，绝不越过下一镜）。
 *
 * 帧数不足每段 1 帧时明确失败——不删段、不并段、不把时间线推到下一镜。
 */
export function planCaptionTimes(shot, segmentCount) {
    const frames = shot.endFrame - shot.startFrame;
    if (segmentCount <= 0)
        return { ok: true, spans: [] };
    if (!Number.isSafeInteger(frames) || frames < segmentCount) {
        return { ok: false, reason: `只有 ${frames} 帧，却有 ${segmentCount} 段字幕（每段至少 1 帧）` };
    }
    const base = Math.floor(frames / segmentCount);
    const remainder = frames % segmentCount;
    const spans = [];
    let cursor = shot.startFrame;
    for (let index = 0; index < segmentCount; index += 1) {
        const length = base + (index < remainder ? 1 : 0);
        spans.push({ startFrame: cursor, endFrame: cursor + length });
        cursor += length;
    }
    return { ok: true, spans };
}
/** 内核 ticks → 帧号（floor，与 crates/time 的 frame_at 一致；只用 BigInt 内部计算）。 */
export function frameOfTicks(ticks, rate) {
    const tps = BigInt(DUBBED_TICKS_PER_SECOND);
    return Number((BigInt(ticks) * BigInt(rate.num)) / (tps * BigInt(rate.den)));
}
/** 帧号 → 该帧起点的 ticks（ceil，与 crates/time 的 tick_of 一致；只在核对时用）。 */
export function tickOfFrame(frame, rate) {
    const tps = BigInt(DUBBED_TICKS_PER_SECOND);
    const numerator = BigInt(frame) * tps * BigInt(rate.den) + BigInt(rate.num) - 1n;
    return Number(numerator / BigInt(rate.num));
}
const FULLWIDTH = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/;
/**
 * 一行文本的**宽度上界**（em，保守到可以直接当证明用）。
 *
 * 固定内核里 Inter SemiBold 的真实 advance：W = 1.0200195em、M = 0.92236em、w = 0.83935em，
 * 拉丁字母里最宽的就是大写 W，所以非空格 ASCII 一律按 1.05em 计（> 1.0200195）；
 * 全角/汉字/emoji 按 1em（缺字方框也占 1em），空格按 0.35em（真实约 0.26em）。
 * 只用来算"最大能放多大"，不参与排版；宁可小一号，也不让竖屏/方形裁字。
 */
function emWidth(text) {
    let em = 0;
    for (const char of text) {
        const code = char.codePointAt(0) ?? 0;
        if (char === ' ' || char === '\t')
            em += 0.35;
        else if (code >= 0x1f000)
            em += 1;
        else if (FULLWIDTH.test(char))
            em += 1;
        else
            em += 1.05;
    }
    return em;
}
/** 字幕可用的最小字号（1080 行高基准）；再小就不是"安全字号"，要明确失败。 */
export const MIN_CAPTION_SIZE = 12;
/** burn.rs 的字号下限（px）与行高倍数：样式 size 先按 1080 行高归一，再 max(4, …) 落到像素。 */
const BURN_MIN_PX = 4;
const BURN_LINE_SPACING = 1.25;
/** burn.rs 每行左右留白 = 0.3 × px，外加 1px 的栅格生长。 */
const burnPad = (px) => 0.3 * px + 1;
/**
 * 新字幕轨的安全字号（caption style 的 size 以 1080 行高为基准，实际像素是 size × 高度/1080）。
 *
 * 直接按 burn.rs 的真实几何验算，而不是只看 90% 画幅宽：
 *   - 像素高 px = max(4, size × h/1080)（内核的字号下限 4px 必须算进去）；
 *   - 每行左右各留 0.3px + 1px 生长，居中排版：lw + 2×(0.3px+1) ≤ 画幅宽；
 *   - 行高 1.25 倍、底部留白 0.08 画幅高：blockH + 0.08h ≤ h。
 * 从 54 往下找最大的可行字号；到 MIN_CAPTION_SIZE 仍放不下就明确失败——不把极窄画幅当安全。
 */
export function captionStyleFor(width, height, segments) {
    const norm = segments.map((text) => text.split('\n'));
    const maxEm = norm.reduce((max, lines) => Math.max(max, ...lines.map((line) => emWidth(line))), 0);
    const maxLines = norm.reduce((max, lines) => Math.max(max, lines.length), 0);
    if (!(width > 0) || !(height > 0) || maxEm <= 0 || maxLines <= 0) {
        return { ok: false, reason: '读不到可用的画幅或字幕文本，无法确定安全字号' };
    }
    const scale = height / 1080;
    const fits = (size) => {
        const px = Math.min(height, Math.max(BURN_MIN_PX, size * scale));
        const lineWidth = maxEm * px;
        if (lineWidth + 2 * burnPad(px) > width)
            return false;
        const blockHeight = BURN_LINE_SPACING * px * maxLines;
        return blockHeight + 0.08 * height <= height;
    };
    let size = 54;
    while (size > MIN_CAPTION_SIZE && !fits(size))
        size -= 1;
    if (!fits(size)) {
        const px = Math.min(height, Math.max(BURN_MIN_PX, size * scale));
        return {
            ok: false,
            reason: `画幅 ${width}×${height} 上最长一行约 ${maxEm.toFixed(2)}em、最多 ${maxLines} 行：连 ${MIN_CAPTION_SIZE}px（实际 ${px.toFixed(1)}px）都放不下，会裁字；请缩短这一行或换更大的画幅`,
        };
    }
    return { ok: true, size };
}
const integerOf = (value) => typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
function readTrack(value) {
    if (!value || typeof value !== 'object')
        return null;
    const record = value;
    const id = integerOf(record.id);
    if (id === null || !Array.isArray(record.items))
        return null;
    const items = [];
    for (const entry of record.items) {
        if (!entry || typeof entry !== 'object')
            return null;
        const clip = entry;
        const clipId = integerOf(clip.clip);
        const item = integerOf(clip.item);
        const start = integerOf(clip.start);
        const duration = integerOf(clip.duration);
        const sourceIn = integerOf(clip.sourceIn ?? 0);
        if (clipId === null || item === null || start === null || duration === null || sourceIn === null)
            return null;
        const startFrame = integerOf(clip.startFrame);
        const endFrame = integerOf(clip.endFrame);
        items.push({
            clip: clipId,
            item,
            start,
            duration,
            sourceIn,
            ...(startFrame !== null ? { startFrame } : {}),
            ...(endFrame !== null ? { endFrame } : {}),
        });
    }
    return { id, items };
}
/** 只从真实返回里取我们需要的字段；形状不对就返回 null（绝不猜）。 */
export function readSequenceView(value) {
    if (!value || typeof value !== 'object')
        return null;
    const record = value;
    const settings = record.settings;
    const num = integerOf(settings?.frame_rate?.num);
    const den = integerOf(settings?.frame_rate?.den);
    if (num === null || den === null || num <= 0 || den <= 0)
        return null;
    if (!Array.isArray(record.video) || !Array.isArray(record.audio))
        return null;
    const video = [];
    for (const track of record.video) {
        const parsed = readTrack(track);
        if (!parsed)
            return null;
        video.push(parsed);
    }
    const audio = [];
    for (const track of record.audio) {
        const parsed = readTrack(track);
        if (!parsed)
            return null;
        audio.push(parsed);
    }
    const width = integerOf(settings?.width);
    const height = integerOf(settings?.height);
    return { rate: { num, den }, video, audio, width, height };
}
/** project.inspect 的 `activeSequence`：写命令作用在它上面，必须与本次新建的序列一致。 */
export function readActiveSequence(value) {
    if (!value || typeof value !== 'object')
        return null;
    return integerOf(value.activeSequence);
}
/** 两条音轨的 clip 列表是否一字不差（原声快照比对用）。 */
export function sameClipList(before, after) {
    if (before.length !== after.length)
        return false;
    return before.every((item, index) => {
        const other = after[index];
        return (item.clip === other.clip
            && item.item === other.item
            && item.start === other.start
            && item.duration === other.duration
            && item.sourceIn === other.sourceIn);
    });
}
/** project.inspect：递归 bin.children，收集 `{item,type,duration}`（type_label 见内核 item.rs）。 */
export function readProjectItems(value) {
    if (!value || typeof value !== 'object')
        return null;
    const root = value.root;
    if (!root || typeof root !== 'object')
        return null;
    const collected = new Map();
    const walk = (node, depth) => {
        if (!node || typeof node !== 'object' || depth > 32)
            return false;
        const record = node;
        if (Array.isArray(record.children)) {
            for (const child of record.children) {
                if (!walk(child, depth + 1))
                    return false;
            }
            return true;
        }
        const item = integerOf(record.item);
        if (item === null)
            return false;
        const duration = integerOf(record.duration);
        if (duration === null || typeof record.type !== 'string')
            return false;
        collected.set(item, { type: record.type, duration });
        return true;
    };
    return walk(root, 0) ? collected : null;
}
/** 安装桥接（测试可注入 getApi/post）。 */
export function installFilmBridge(options = {}) {
    const win = options.win ?? (typeof window !== 'undefined' ? window : undefined);
    const target = options.target ?? win?.parent;
    const post = options.post ??
        ((message, to) => {
            const dest = to ?? target;
            if (!dest || typeof dest.postMessage !== 'function')
                return;
            dest.postMessage(message, targetOrigin);
        });
    const getApi = options.getApi ??
        (() => (typeof window !== 'undefined' ? window.filmcraft : undefined));
    // 与 PhotoCraft 同一套策略：同源环境点名 origin 发消息；file://（origin 为 "null"）
    // 才退化为 '*'，并且只靠 source 校验——宿主会在界面上明示该受限模式。
    const strictOrigin = win && typeof win.location?.origin === 'string' && win.location.origin !== 'null'
        ? win.location.origin
        : null;
    const targetOrigin = strictOrigin ?? '*';
    const readyPollMs = options.readyPollMs ?? 200;
    const readyTimeoutMs = options.readyTimeoutMs ?? 180000;
    const exportTimeoutMs = options.exportTimeoutMs ?? 15 * 60 * 1000;
    const exportWatchMs = options.exportWatchMs ?? 2000;
    const seenExports = new Set();
    let disposed = false;
    let readyTimer = null;
    let readySent = false;
    const send = (message) => {
        if (!disposed)
            post(message);
    };
    const respond = (id, result) => send({ ch: FILM_CHANNEL, v: FILM_PROTOCOL_VERSION, kind: 'response', id, ok: true, result });
    const fail = (id, code, message) => send({
        ch: FILM_CHANNEL,
        v: FILM_PROTOCOL_VERSION,
        kind: 'response',
        id,
        ok: false,
        error: { code, message },
    });
    const event = (name, payload) => send({ ch: FILM_CHANNEL, v: FILM_PROTOCOL_VERSION, kind: 'event', name, payload });
    function detect() {
        const bridge = getApi();
        if (!bridge || typeof bridge !== 'object')
            return null;
        const rpc = new Set(['hello']);
        const capabilities = [];
        const hasImport = typeof bridge.importFiles === 'function';
        const hasExecute = typeof bridge.execute === 'function';
        const hasRead = typeof bridge.readFile === 'function';
        const hasFiles = typeof bridge.files === 'function';
        if (hasImport) {
            rpc.add('import');
            capabilities.push('import.files');
        }
        // 主动渲染导出：能跑命令 + 能读回字节；烧录字幕是导出参数，能力与建字幕轨独立
        if (hasExecute && hasRead) {
            capabilities.push('export.render');
            capabilities.push('export.captions');
        }
        // 菜单导出 / 读取已有导出：能列文件 + 能读字节
        if (hasFiles && hasRead)
            capabilities.push('export.capture');
        if (capabilities.includes('export.render') || capabilities.includes('export.capture')) {
            rpc.add('export');
        }
        if (hasFiles)
            rpc.add('files');
        if (hasRead)
            rpc.add('readFile');
        if (hasExecute)
            rpc.add('execute');
        // R11/R15：带配音 / 带字幕整批需要 import + execute 两条通道都真的存在才声明
        if (hasImport && hasExecute) {
            capabilities.push('dubbed.assembly');
            capabilities.push('captions.assembly');
        }
        if (typeof bridge.inspect === 'function') {
            rpc.add('inspect');
            capabilities.push('inspect');
        }
        if (typeof bridge.info === 'function')
            rpc.add('info');
        if (typeof bridge.commands === 'function')
            rpc.add('commands');
        if (typeof bridge.openProject === 'function') {
            rpc.add('openProject');
            capabilities.push('project.open');
        }
        return {
            studio: 'film',
            version: '',
            appReady: true,
            capabilities,
            // 只暴露真实可服务的方法，且统一用 RPC 名（import / export …）
            methods: FILM_RPC_METHODS.filter((name) => rpc.has(name)),
            limitations: [...FILM_LIMITATIONS],
        };
    }
    function announceReady() {
        if (readySent || disposed)
            return;
        if (!detect())
            return;
        readySent = true;
        event('ready', { studio: 'film', capabilities: detect()?.capabilities ?? [] });
        if (readyTimer) {
            clearInterval(readyTimer);
            readyTimer = null;
        }
    }
    const stopBootReporter = win
        ? installFilmBootErrorReporter({
            win,
            isReady: () => Boolean(getApi() && typeof getApi()?.execute === 'function'),
            emit: (message) => event('notice', { level: 'error', message }),
        })
        : () => { };
    // 菜单导出自动捕获：只认 /exports/ 下新出现的导出格式文件；
    // 导入的原片（/media/… 或原文件名）永远不会被当成导出。
    async function scanExportsOnce() {
        const bridge = getApi();
        if (!bridge?.files || !bridge?.readFile)
            return;
        let list = [];
        try {
            list = (await bridge.files()) ?? [];
        }
        catch {
            return;
        }
        for (const entry of list) {
            if (!entry?.path || seenExports.has(entry.path))
                continue;
            if (!pickLatestExport([entry]))
                continue;
            // 关键：watcher 自己的 seen 只能标在「已经成功产出并可投递」之后。
            // 导出文件刚创建时常见 readFile 抛错或读到空字节，若此时就标 seen，
            // 后面永远不会再读，等于把这次导出丢掉。
            let bytes = null;
            try {
                bytes = toBytes(await bridge.readFile(entry.path));
            }
            catch {
                continue; // 读取失败：不标 seen，下一轮真的会再试
            }
            if (!bytes || bytes.byteLength === 0)
                continue; // 还没写完：同样留给下一轮
            if (bytes.byteLength > 512 * 1024 * 1024) {
                // 超限是终态：标 seen 以免每轮重复警告
                seenExports.add(entry.path);
                event('notice', {
                    level: 'warn',
                    message: '导出文件超过 512MB，未自动回传，请在编辑器里另存到本地',
                });
                continue;
            }
            const name = baseName(entry.path);
            const type = guessMime(name);
            try {
                event('export-captured', { file: { name, type, blob: bytesToBlob(bytes, type) } });
            }
            catch {
                // 投递本身失败也不重试，避免同一导出反复弹卡片
                seenExports.add(entry.path);
                continue;
            }
            seenExports.add(entry.path); // 成功 emit 之后才记，保证「只捕获一次」
        }
    }
    if (readyPollMs > 0) {
        const deadline = Date.now() + readyTimeoutMs;
        readyTimer = setInterval(() => {
            if (disposed)
                return;
            if (detect()) {
                announceReady();
                return;
            }
            if (Date.now() > deadline) {
                if (readyTimer)
                    clearInterval(readyTimer);
                readyTimer = null;
                event('notice', {
                    level: 'error',
                    message: 'FilmCraft 的 window.filmcraft 桥接没有出现，本次只能手动操作与下载',
                });
            }
        }, readyPollMs);
    }
    async function waitForFile(path, timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        let lastError = null;
        while (Date.now() < deadline && !disposed) {
            try {
                const bytes = await getApi()?.readFile?.(path);
                const data = toBytes(bytes);
                if (data && data.byteLength > 0)
                    return data;
                lastError = new Error('导出文件还是空的');
            }
            catch (error) {
                lastError = error;
            }
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        throw lastError instanceof Error ? lastError : new Error('等待导出超时');
    }
    async function handleExport(params) {
        const bridge = getApi();
        if (!bridge)
            throw new Error('FilmCraft 桥接不可用');
        if (params?.mode === 'latest') {
            const list = (await bridge.files?.()) ?? [];
            const newest = pickLatestExport(list);
            if (!newest) {
                throw new Error('编辑器里还没有导出文件（/exports/ 目录为空）。先在编辑器里导出，或点「导出视频并回存」。');
            }
            const bytes = await waitForFile(newest.path, 30000);
            const name = baseName(newest.path);
            const type = guessMime(name);
            return { file: { name, type, blob: bytesToBlob(bytes, type) }, note: 'readFile(latest)', path: newest.path };
        }
        if (typeof bridge.execute !== 'function')
            throw new Error('当前发行版没有 execute 接口');
        const format = params?.format ? String(params.format) : 'h264';
        const commands = typeof bridge.commands === 'function' ? await bridge.commands() : [];
        const ids = commandIds(commands);
        if (!ids.includes('file.exportMedia')) {
            throw new Error('当前发行版没有 file.exportMedia 命令，无法渲染导出');
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const ext = format === 'mov' ? 'mov' : format === 'gif' ? 'gif' : 'mp4';
        const path = `/exports/huabu-${stamp}.${ext}`;
        // 字幕烧录是显式布尔：旧会话/旧调用方不传就是 false，导出行为与 R11 完全一致。
        const burnCaptions = params?.burnCaptions === true;
        // 先占位，避免等待显式导出期间 watcher 抢先回传；失败后回滚，仍可按菜单导出捕获。
        seenExports.add(path);
        try {
            await bridge.execute('file.exportMedia', { format, path, burnCaptions });
            const bytes = await waitForFile(path, exportTimeoutMs);
            const name = baseName(path);
            const type = guessMime(name);
            return { file: { name, type, blob: bytesToBlob(bytes, type) }, note: 'execute(file.exportMedia)', path };
        }
        catch (error) {
            seenExports.delete(path);
            throw error;
        }
    }
    async function handleImport(params) {
        const bridge = getApi();
        if (!bridge || typeof bridge.importFiles !== 'function') {
            throw new Error('当前发行版没有 importFiles 接口');
        }
        const incoming = Array.isArray(params?.files) ? params.files : [];
        const files = [];
        const warnings = [];
        for (const item of incoming) {
            if (!item || !isBlobLike(item.blob)) {
                warnings.push('跳过一条无效素材');
                continue;
            }
            const name = typeof item.name === 'string' && item.name ? item.name : 'seed.bin';
            const type = typeof item.type === 'string' && item.type ? item.type : item.blob.type;
            files.push(new File([item.blob], name, { type: type || 'application/octet-stream' }));
        }
        if (files.length === 0)
            return { accepted: 0, method: 'importFiles', warnings };
        const result = await bridge.importFiles(files);
        // 官方契约：importFiles 总是 resolve {items, errors, paths}。
        // accepted **只数真实成功的 items**——items 为空就是全部失败，
        // 不能回退成"投递了几个文件"，否则会把解码失败谎报成导入成功。
        if (!result || typeof result !== 'object') {
            warnings.push('编辑器没有返回导入结果，按未导入处理');
        }
        const items = Array.isArray(result?.items) ? result.items : [];
        const accepted = items.length;
        if (result && Array.isArray(result.errors)) {
            for (const err of result.errors)
                warnings.push(String(err));
        }
        // 官方 Web 版示例：execute("file.newSequence", { fromItem: <item id> })。
        // 这里只使用 importFiles 真实返回的 item id；取不到就明确让用户手动拖拽，绝不硬编码。
        const importedIds = items.map(extractItemId).filter((id) => typeof id === 'number');
        // 有序 id 与投递顺序一一对应才算「全都有真实 id」；缺任何一个都不许拼半条时间线。
        const orderedIds = items.map(extractItemId);
        const allItemsHaveId = items.length > 0 && orderedIds.every((id) => typeof id === 'number');
        const requested = files.length;
        // 官方 importFiles 的 errors 是非空就算"有段落不干净"：即使 items 数量对得上，
        // 也不能当作完整导入（可能某段被降级/音轨丢失，用户以为整段进了时间线）。
        const reportedErrors = result && Array.isArray(result.errors) ? result.errors : [];
        // commands() 是**控制通道**读取，可能自己失败。它失败不能把整条 import RPC 拖挂：
        // 已导入的 accepted 与 errors 都是真实事实，必须原样带着返回。
        let commands = [];
        let commandsFailed = null;
        if (items.length > 0 && typeof bridge.commands === 'function') {
            try {
                commands = await bridge.commands();
            }
            catch (error) {
                commandsFailed = error instanceof Error ? error.message : String(error);
                warnings.push(`读取命令清单失败：${commandsFailed}`);
            }
        }
        const availableCommands = commandIds(commands);
        let sequenceCreated = false;
        let nextStep;
        if (requested > 1) {
            // 多素材：官方内核 file.newSequence 支持 fromItems（首项定序列，其余**连续**跟随）。
            // 只有「段数一致 + errors 为空 + 每段都有真实 id + 命令通道齐全 + 命令真的成功」
            // 才允许宣称完整时间线；否则 sequenceCreated 必须为 false 并给出手动下一步。
            const completeImport = accepted === requested
                && items.length === requested
                && reportedErrors.length === 0
                && allItemsHaveId;
            if (!completeImport) {
                const missing = requested - Math.min(accepted, requested);
                if (missing > 0) {
                    warnings.push(`只成功导入 ${accepted}/${requested} 段，未建立时间线（不用剩下素材拼一条少镜头的时间线）`);
                    nextStep = `共 ${requested} 段素材只成功导入 ${accepted} 段：请先修好失败的 ${missing} 段再重试，或在编辑器里把成功的 ${accepted} 段按顺序拖到时间线`;
                }
                else if (reportedErrors.length > 0) {
                    warnings.push(`编辑器报告了 ${reportedErrors.length} 条导入问题，未建立完整时间线`);
                    nextStep = `导入有 ${reportedErrors.length} 条问题（见上方告警），未建立完整时间线：请先修好这些素材再重试，或在编辑器里手动把 ${accepted} 段按顺序拖到时间线`;
                }
                else if (!allItemsHaveId) {
                    nextStep = '导入的素材没有返回可用的 item id：请把素材从素材库按顺序拖到时间线，或用 New Sequence 新建';
                }
                else {
                    nextStep = `编辑器返回了 ${items.length} 个素材项、与请求的 ${requested} 段对不上：未建立时间线，请在编辑器里手动确认后按顺序拖到时间线`;
                }
            }
            else if (commandsFailed !== null) {
                nextStep = `读取编辑器命令清单失败（${commandsFailed}）：请在编辑器里用 New Sequence 新建，再把 ${requested} 段素材按顺序拖到时间线`;
            }
            else if (typeof bridge.execute !== 'function') {
                nextStep = '当前发行版没有 execute 通道：请把素材从素材库按顺序拖到时间线，或用 New Sequence 新建';
            }
            else if (!availableCommands.includes('file.newSequence')) {
                nextStep = '当前发行版没有 file.newSequence 命令：请把素材从素材库按顺序拖到时间线';
            }
            else {
                try {
                    await bridge.execute('file.newSequence', { fromItems: orderedIds });
                    sequenceCreated = true;
                }
                catch (error) {
                    warnings.push(`按顺序建立时间线失败：${error instanceof Error ? error.message : String(error)}`);
                    nextStep = `自动建立 ${requested} 段时间线失败：请在编辑器里用 New Sequence 新建，再把素材按顺序拖到时间线`;
                }
            }
        }
        else if (importedIds.length > 0) {
            // 单素材：保持原有 fromItem 路径
            if (commandsFailed !== null) {
                nextStep = `读取编辑器命令清单失败（${commandsFailed}）：请把素材从素材库拖到时间线`;
            }
            else if (availableCommands.includes('file.newSequence') && typeof bridge.execute === 'function') {
                try {
                    await bridge.execute('file.newSequence', { fromItem: importedIds[0] });
                    sequenceCreated = true;
                }
                catch (error) {
                    warnings.push(`新建序列失败：${error instanceof Error ? error.message : String(error)}`);
                    nextStep = '自动新建序列失败：请在编辑器里新建序列，或把素材从素材库拖到时间线';
                }
            }
            else if (typeof bridge.execute !== 'function') {
                nextStep = '当前发行版没有 execute 通道：请把素材从素材库拖到时间线';
            }
            else {
                nextStep = '当前发行版没有 file.newSequence 命令：请把素材从素材库拖到时间线';
            }
        }
        else {
            nextStep = '没有拿到导入素材的 item id：请把素材从素材库拖到时间线，或用 New Sequence 新建';
        }
        return { accepted, method: 'importFiles', warnings, sequenceCreated, nextStep };
    }
    const engineReadyTimeoutMs = options.engineReadyTimeoutMs ?? 60000;
    const engineReadyPollMs = options.engineReadyPollMs ?? 250;
    /**
     * 等内核真的跑起来，再读命令清单。
     *
     * 只对 `FilmCraft is not running yet`（内核自己声明的暂态）做有界等待；
     * 其它失败原样抛出，由调用方如实报告——不做无差别重试。
     */
    async function waitForEngineCommands() {
        const bridge = getApi();
        if (!bridge || typeof bridge.commands !== 'function')
            return [];
        const deadline = Date.now() + engineReadyTimeoutMs;
        for (;;) {
            if (disposed)
                throw new Error('工作台已关闭');
            try {
                return commandIds(await bridge.commands());
            }
            catch (error) {
                if (!isEngineStartingError(error))
                    throw error;
                if (Date.now() >= deadline) {
                    const stalled = new Error(`编辑器内核还没有启动完成（FilmCraft is not running yet，已等待 ${Math.round(engineReadyTimeoutMs / 1000)}s）：wasm 已经加载，但编辑器应用没有进入运行状态`);
                    stalled.stage = 'engine';
                    throw stalled;
                }
                await new Promise((resolve) => setTimeout(resolve, engineReadyPollMs));
            }
        }
    }
    /** 字幕命令：少一条就整批不导入（不"先导入再补"）。 */
    const CAPTION_COMMANDS = [
        'captions.newTrack',
        'captions.add',
        'captions.setTimes',
        'captions.setStyle',
        'captions.list',
    ];
    /**
     * 带配音 / 带字幕整批：导入 → 只用视频建新序列 → 按真实 clip 起点把配音放到独立新音轨
     * → 在真实字幕轨上放字幕 → 重新 inspect / captions.list 核对。
     *
     * 纪律（R11/R15 共用）：
     *   1. 音频 item 绝不进 `fromItems`（否则会被接在片尾当视频片段）；只带字幕时整批必须全是视频；
     *   2. 音轨 / 字幕轨 id 只认引擎真实返回值，不猜 A2 / C1；
     *   3. 只有最终 inspect / captions.list 对上的数量才写进结果，任何一步失败都留在 stage/failures；
     *   4. 只带字幕时**不发** sequence.addTracks / timeline.place，也不要求配音已经生成。
     */
    async function handleBatchImport(params) {
        const bridge = getApi();
        if (!bridge || typeof bridge.importFiles !== 'function') {
            throw new Error('当前发行版没有 importFiles 接口');
        }
        const ensureAlive = () => {
            // 工作台关闭/销毁之后，一条命令都不再发出去
            if (disposed)
                throw new Error('工作台已关闭');
        };
        const incoming = Array.isArray(params?.files) ? params.files : [];
        const warnings = [];
        const failures = [];
        let stage;
        const note = (next) => {
            if (!stage)
                stage = next;
        };
        const hasDubbing = params?.plan !== undefined && params?.plan !== null;
        const hasCaptions = params?.captions !== undefined && params?.captions !== null;
        let captionExpected = 0;
        let captionTrackId = null;
        // 先声明再赋值：resultOf 是闭包，坏 Blob 早退时也会读它（不能落进 TDZ）
        let audioExpected = 0;
        /** 统一结果：只有真的请求了配音/字幕时才带对应字段（旧路径形状一个字都不动）。 */
        const resultOf = (fields) => {
            const out = {
                accepted: fields.accepted,
                method: 'importFiles',
                warnings,
                sequenceCreated: fields.sequenceCreated,
            };
            if (fields.nextStep)
                out.nextStep = fields.nextStep;
            if (hasDubbing) {
                out.dubbed = {
                    clips: fields.clipsVerified ?? 0,
                    audio: fields.audioVerified ?? 0,
                    audioExpected,
                    ...(stage ? { stage } : {}),
                    failures,
                };
            }
            if (hasCaptions) {
                out.captions = {
                    segments: fields.segmentsVerified ?? 0,
                    segmentsExpected: captionExpected,
                    trackId: captionTrackId,
                    ...(stage ? { stage } : {}),
                    failures,
                };
            }
            return out;
        };
        const files = [];
        for (const item of incoming) {
            if (!item || !isBlobLike(item.blob)) {
                failures.push('有一条素材不是页面内 Blob');
                return resultOf({
                    accepted: 0,
                    sequenceCreated: false,
                    nextStep: '有一条素材不是页面内 Blob：本次没有导入任何素材',
                });
            }
            const name = typeof item.name === 'string' && item.name ? item.name : 'seed.bin';
            const type = typeof item.type === 'string' && item.type ? item.type : item.blob.type;
            files.push(new File([item.blob], name, { type: type || 'application/octet-stream' }));
        }
        const kinds = files.map((file) => wireKind(file.type));
        let clips = null;
        if (hasDubbing) {
            const checked = validateDubbedPlan(params?.plan, kinds);
            if (!checked.ok)
                throw new Error(`配音计划不合法：${checked.message}`);
            clips = checked.clips;
        }
        const videoKinds = kinds.filter((kind) => kind === 'video').length;
        if (!clips && videoKinds !== files.length) {
            const message = '字幕计划要求整批都是视频（不取音频）：本次没有导入任何素材';
            note('plan');
            failures.push(message);
            return resultOf({ accepted: 0, sequenceCreated: false, nextStep: message });
        }
        const videoCount = clips ? clips.length : files.length;
        if (videoCount === 0) {
            return resultOf({
                accepted: 0,
                sequenceCreated: false,
                nextStep: '没有可用的视频素材：本次没有导入任何素材',
            });
        }
        audioExpected = clips ? clips.filter((clip) => clip.audio !== null).length : 0;
        let captionPlan = null;
        if (hasCaptions) {
            const checked = validateCaptionPlan(params?.captions, videoCount);
            if (!checked.ok)
                throw new Error(`字幕计划不合法：${checked.message}`);
            captionPlan = { clips: checked.clips, segments: checked.segments };
            captionExpected = checked.segments;
        }
        const required = ['file.newSequence', 'sequence.inspect', 'project.inspect'];
        if (hasDubbing)
            required.push('sequence.addTracks', 'timeline.place');
        if (captionPlan)
            required.push(...CAPTION_COMMANDS);
        // 1) 预查命令：缺一条就一个素材都不导入，避免留下半批素材
        let available = [];
        if (typeof bridge.commands === 'function') {
            try {
                available = await waitForEngineCommands();
            }
            catch (error) {
                if (disposed)
                    throw error;
                const reason = error instanceof Error ? error.message : String(error);
                // 引擎始终没起来是**启动停滞**，不是"命令清单读不出来"：分开报，界面才能给对下一步
                const failedStage = error?.stage === 'engine' ? 'engine' : 'commands';
                note(failedStage);
                failures.push(reason);
                return resultOf({
                    accepted: 0,
                    sequenceCreated: false,
                    nextStep: failedStage === 'engine'
                        ? `${reason}。本次没有导入任何素材：请点「重新加载」，或在渲染下拉里切 WebGL2（兼容）后重试`
                        : `读取编辑器命令清单失败（${reason}）：本次没有导入任何素材`,
                });
            }
        }
        ensureAlive();
        const missing = required.filter((command) => !available.includes(command));
        if (missing.length > 0 || typeof bridge.execute !== 'function') {
            note('commands');
            const message = `当前发行版缺少 ${missing.join('、') || '引擎命令通道'}：本次没有导入任何素材，请在编辑器里手动建序列并按镜头拖素材`;
            failures.push(message);
            return resultOf({ accepted: 0, sequenceCreated: false, nextStep: message });
        }
        // 2) 一次导入全部素材（配音在视频之后，与计划的索引一致）
        let importResult;
        try {
            importResult = await bridge.importFiles(files);
        }
        catch (error) {
            note('import');
            const message = `素材导入失败：${error instanceof Error ? error.message : String(error)}`;
            failures.push(message);
            return resultOf({
                accepted: 0,
                sequenceCreated: false,
                nextStep: `${message}；本次没有建立时间线`,
            });
        }
        ensureAlive();
        const items = Array.isArray(importResult?.items) ? importResult.items : [];
        const importErrors = Array.isArray(importResult?.errors) ? importResult.errors : [];
        for (const error of importErrors)
            warnings.push(String(error));
        const itemIds = items.map(extractItemId);
        const completeImport = items.length === files.length && itemIds.every((id) => typeof id === 'number') && importErrors.length === 0;
        if (!completeImport) {
            note('import');
            const why = importErrors.length > 0
                ? `编辑器报告了 ${importErrors.length} 条导入问题`
                : items.length !== files.length
                    ? `只成功导入 ${items.length}/${files.length} 个素材`
                    : '导入的素材没有返回可用的 item id';
            const message = `${why}：没有建立时间线${hasDubbing ? '，也未放任何配音' : ''}`;
            failures.push(message);
            return resultOf({
                accepted: items.length,
                sequenceCreated: false,
                nextStep: `${message}。请在编辑器里手动确认素材后按镜头顺序建序列`,
            });
        }
        const ids = itemIds;
        const videoItems = clips ? clips.map((clip) => ids[clip.video]) : ids;
        // 3) 只用有序视频 item 建新序列
        let sequenceId = null;
        try {
            const created = (await bridge.execute('file.newSequence', {
                fromItems: videoItems,
            }));
            const raw = created?.sequence;
            sequenceId = typeof raw === 'number' && Number.isSafeInteger(raw) ? raw : null;
        }
        catch (error) {
            note('sequence');
            const message = `按顺序建立 ${videoItems.length} 镜时间线失败：${error instanceof Error ? error.message : String(error)}`;
            failures.push(message);
            return resultOf({
                accepted: items.length,
                sequenceCreated: false,
                nextStep: `${message}。请在编辑器里用 New Sequence 新建，再把视频按顺序拖到时间线`,
            });
        }
        ensureAlive();
        if (sequenceId === null) {
            note('sequence');
            const message = '新建序列没有返回可用的序列 id：无法确认时间线属于这一次，未放任何配音或字幕';
            failures.push(message);
            return resultOf({ accepted: items.length, sequenceCreated: false, nextStep: message });
        }
        // 4) 读真实序列：帧率 + 每个视频 clip 的真实起点/时长/帧号（不拿浏览器估算的秒数）
        const readSequence = async () => {
            ensureAlive();
            try {
                const view = readSequenceView(await bridge.execute('sequence.inspect', { item: sequenceId }));
                ensureAlive();
                return view;
            }
            catch (error) {
                if (disposed)
                    throw error;
                return null;
            }
        };
        const videoClipPlan = (view) => {
            const expected = videoItems;
            const track = view.video.find((candidate) => candidate.items.some((item) => expected.includes(item.item)));
            if (!track)
                return { ok: false, reason: '序列里找不到刚导入的视频 clip' };
            if (track.items.length !== expected.length) {
                return { ok: false, reason: `视频轨上是 ${track.items.length} 个 clip，与 ${expected.length} 个镜头对不上` };
            }
            const ordered = [...track.items].sort((a, b) => a.start - b.start);
            const planned = [];
            for (let index = 0; index < expected.length; index += 1) {
                const clip = ordered[index];
                if (clip.item !== expected[index]) {
                    return { ok: false, reason: `第 ${index + 1} 个镜头与导入顺序不一致（track 上看到 item ${clip.item}）` };
                }
                if (clip.duration <= 0)
                    return { ok: false, reason: `第 ${index + 1} 个镜头的时长不可用` };
                const startFrame = clip.startFrame ?? frameOfTicks(clip.start, view.rate);
                const endFrame = clip.endFrame ?? frameOfTicks(clip.start + clip.duration, view.rate);
                if (!Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame) || endFrame <= startFrame) {
                    return { ok: false, reason: `第 ${index + 1} 个镜头的帧数不可用` };
                }
                planned.push({ item: clip.item, start: clip.start, duration: clip.duration, startFrame, endFrame });
            }
            return { ok: true, clips: planned };
        };
        const firstView = await readSequence();
        ensureAlive();
        if (!firstView) {
            note('inspect');
            const message = '读不到新建序列的真实信息（sequence.inspect 失败或形状不对）：未放任何配音或字幕';
            failures.push(message);
            return resultOf({ accepted: items.length, sequenceCreated: false, nextStep: message });
        }
        const firstCheck = videoClipPlan(firstView);
        if (!firstCheck.ok) {
            note('sequence');
            const message = `时间线与镜头顺序不一致：${firstCheck.reason}`;
            failures.push(message);
            return resultOf({
                accepted: items.length,
                sequenceCreated: false,
                nextStep: `${message}。请在编辑器里手动核对这条新序列`,
            });
        }
        let clipsVerified = firstCheck.clips.length;
        /** 新建的专用音轨 id（addTracks 真实返回值）；最终校验只认这一条轨。 */
        let timelineAudioTrackId = null;
        // 建序列之后立刻记下"既有音轨"的样子：原声与别的既有音轨都不能被我们改动
        const originalAudio = firstView.audio.map((track) => ({
            id: track.id,
            items: track.items.map((item) => ({ ...item })),
        }));
        /** 唯一执行入口：每次调用前后都复核会话存活（关闭后不再发命令）。 */
        const exec = async (command, params) => {
            ensureAlive();
            const result = await bridge.execute(command, params);
            ensureAlive();
            return result;
        };
        const readActiveSequenceId = async () => {
            try {
                const value = await exec('project.inspect', {});
                return readActiveSequence(value);
            }
            catch {
                return null;
            }
        };
        /**
         * 写之前确认"编辑器当前的活动序列"仍是本次新建的那一条。
         *
         * addTracks / timeline.place / captions.* 都作用在活动序列上，而 sequence.inspect 是按 id 读的：
         * 用户中途在编辑器里切了序列（或另一处导入把它切走），继续写就会写进别的工程。
         * 这里只中止并如实报告，绝不自动切回。
         */
        const activeSequenceProblem = async (where) => {
            const current = await readActiveSequenceId();
            if (current === null)
                return `读不到编辑器当前的活动序列（${where}）：已中止，避免把内容写进别的序列`;
            if (current !== sequenceId)
                return `编辑器当前活动序列已切走（${where}）：已中止，未把内容写进别的序列`;
            return null;
        };
        const expectedPlacements = [];
        const expectedCaptions = [];
        // 5) 配音：只信 project.inspect 的真实类型与时长
        if (clips) {
            const audioClips = clips.filter((clip) => clip.audio !== null);
            if (audioClips.length > 0) {
                let projectItems = null;
                try {
                    projectItems = readProjectItems(await exec('project.inspect', {}));
                }
                catch (error) {
                    if (disposed)
                        throw error;
                    note('inspect');
                    failures.push(`读取工程素材信息失败：${error instanceof Error ? error.message : String(error)}`);
                }
                if (!projectItems) {
                    note('inspect');
                    failures.push('读不到工程素材列表（project.inspect 失败或形状不对）：未放任何配音');
                }
                else {
                    const ready = [];
                    for (const clip of audioClips) {
                        const audioItem = ids[clip.audio];
                        const meta = projectItems.get(audioItem);
                        const videoClip = firstCheck.clips[clip.video];
                        if (!meta) {
                            note('inspect');
                            failures.push(`「${clip.label}」的配音在工程里找不到（item ${audioItem}）`);
                            continue;
                        }
                        if (meta.type !== 'Audio') {
                            note('inspect');
                            failures.push(`「${clip.label}」对应的素材不是音频（${meta.type}）`);
                            continue;
                        }
                        if (!(Number.isInteger(meta.duration) && meta.duration > 0)) {
                            note('inspect');
                            failures.push(`「${clip.label}」的配音没有可用的真实时长`);
                            continue;
                        }
                        const placement = planAudioPlacement({
                            start: videoClip.start,
                            videoDuration: videoClip.duration,
                            audioDuration: meta.duration,
                            rate: firstView.rate,
                        });
                        if (!placement.ok) {
                            note('place');
                            failures.push(`「${clip.label}」无法放置配音：${placement.reason}`);
                            continue;
                        }
                        ready.push({ item: audioItem, start: placement.start, duration: placement.duration, label: clip.label });
                    }
                    if (ready.length > 0) {
                        let audioTrackId = null;
                        const drift = await activeSequenceProblem('新建专用音轨前');
                        if (drift) {
                            note('sequence');
                            failures.push(drift);
                        }
                        else {
                            try {
                                const added = (await exec('sequence.addTracks', { video: 0, audio: 1 }));
                                const list = Array.isArray(added?.audio) ? added.audio : [];
                                const first = list.find((id) => typeof id === 'number' && Number.isSafeInteger(id));
                                audioTrackId = typeof first === 'number' ? first : null;
                            }
                            catch (error) {
                                if (disposed)
                                    throw error;
                                note('tracks');
                                failures.push(`新建专用音轨失败：${error instanceof Error ? error.message : String(error)}`);
                            }
                        }
                        timelineAudioTrackId = audioTrackId;
                        if (audioTrackId === null) {
                            note('tracks');
                            if (failures.length === 0)
                                failures.push('新建音轨没有返回可用的音轨 id：不猜 A2，未放任何配音');
                        }
                        else {
                            for (const placement of ready) {
                                const beforeWrite = await activeSequenceProblem('放配音前');
                                if (beforeWrite) {
                                    note('sequence');
                                    failures.push(beforeWrite);
                                    break;
                                }
                                try {
                                    const result = (await exec('timeline.place', {
                                        item: placement.item,
                                        audioTrack: audioTrackId,
                                        time: placement.start,
                                        duration: placement.duration,
                                        video: false,
                                        audio: true,
                                        sourceIn: 0,
                                    }));
                                    const placed = Array.isArray(result?.clips) ? result.clips : [];
                                    const clipId = placed.find((id) => typeof id === 'number' && Number.isSafeInteger(id));
                                    if (typeof clipId !== 'number') {
                                        note('place');
                                        failures.push(`「${placement.label}」的配音没有被时间线接收`);
                                        continue;
                                    }
                                    expectedPlacements.push({ ...placement, clip: clipId });
                                }
                                catch (error) {
                                    if (disposed)
                                        throw error;
                                    note('place');
                                    failures.push(`「${placement.label}」的配音放置失败：${error instanceof Error ? error.message : String(error)}`);
                                }
                            }
                        }
                    }
                }
            }
        }
        // 6) 字幕：真实独立字幕轨 → 按镜头真实帧数均分 → 每段显式换行 → captions.list 核对
        if (captionPlan) {
            const spansByClip = [];
            for (let index = 0; index < captionPlan.clips.length; index += 1) {
                const planClip = captionPlan.clips[index];
                const viewClip = firstCheck.clips[index];
                const label = clips ? clips[index].label : `镜头${index + 1}`;
                if (planClip.segments.length === 0) {
                    spansByClip.push({ label, spans: [] });
                    continue;
                }
                const planned = planCaptionTimes({ startFrame: viewClip.startFrame, endFrame: viewClip.endFrame }, planClip.segments.length);
                if (!planned.ok) {
                    note('plan');
                    failures.push(`「${label}」${planned.reason}：请合并这一段字幕，或换更长的镜头`);
                    continue;
                }
                spansByClip.push({ label, spans: planned.spans });
            }
            if (failures.length === 0) {
                const drift = await activeSequenceProblem('新建字幕轨前');
                if (drift) {
                    note('sequence');
                    failures.push(drift);
                }
            }
            if (failures.length === 0) {
                try {
                    const created = (await exec('captions.newTrack', {
                        format: 'Subtitle',
                        name: CAPTION_TRACK_NAME,
                        language: 'zh',
                    }));
                    const raw = created?.track;
                    captionTrackId = typeof raw === 'number' && Number.isSafeInteger(raw) ? raw : null;
                }
                catch (error) {
                    if (disposed)
                        throw error;
                    note('track');
                    failures.push(`新建字幕轨失败：${error instanceof Error ? error.message : String(error)}`);
                }
                if (captionTrackId === null) {
                    note('track');
                    if (failures.length === 0)
                        failures.push('新建字幕轨没有返回可用的轨道 id：不猜 C1，未写入任何字幕');
                }
            }
            if (captionTrackId !== null && failures.length === 0) {
                const drift = await activeSequenceProblem('设置字幕样式前');
                if (drift) {
                    note('sequence');
                    failures.push(drift);
                }
            }
            if (captionTrackId !== null && failures.length === 0) {
                const width = firstView.width;
                const height = firstView.height;
                if (width === null || height === null || width <= 0 || height <= 0) {
                    note('inspect');
                    failures.push('读不到序列画幅（settings.width/height）：无法给字幕选安全字号，未写入任何字幕');
                }
                else {
                    const style = captionStyleFor(width, height, captionPlan.clips.flatMap((clip) => clip.segments));
                    if (!style.ok) {
                        // 极窄画幅上不能把字号硬压到 12px 还叫"安全"：明确失败，交给用户换画幅/缩短行
                        note('plan');
                        failures.push(style.reason);
                    }
                    else {
                        try {
                            await exec('captions.setStyle', {
                                track: captionTrackId,
                                size: style.size,
                                align: 'center',
                                anchor: 'bottom',
                                margin: 0.08,
                                outline: 0,
                            });
                        }
                        catch (error) {
                            if (disposed)
                                throw error;
                            note('track');
                            failures.push(`设置字幕样式失败：${error instanceof Error ? error.message : String(error)}`);
                        }
                    }
                }
            }
            if (captionTrackId !== null && failures.length === 0) {
                const fps = firstView.rate.num / firstView.rate.den;
                writeCaptions: for (let index = 0; index < captionPlan.clips.length; index += 1) {
                    const planClip = captionPlan.clips[index];
                    const entry = spansByClip[index];
                    for (let s = 0; s < entry.spans.length; s += 1) {
                        const span = entry.spans[s];
                        const text = planClip.segments[s];
                        const drift = await activeSequenceProblem('放字幕前');
                        if (drift) {
                            note('sequence');
                            failures.push(drift);
                            break writeCaptions;
                        }
                        try {
                            const added = (await exec('captions.add', {
                                track: captionTrackId,
                                text,
                                frame: span.startFrame,
                                durationSeconds: (span.endFrame - span.startFrame) / fps,
                            }));
                            const raw = added?.caption;
                            const captionId = typeof raw === 'number' && Number.isSafeInteger(raw) ? raw : null;
                            if (captionId === null) {
                                note('add');
                                failures.push(`「${entry.label}」第 ${s + 1} 段字幕没有被时间线接收`);
                                continue;
                            }
                            const beforeTimes = await activeSequenceProblem('调字幕时间前');
                            if (beforeTimes) {
                                note('sequence');
                                failures.push(beforeTimes);
                                break writeCaptions;
                            }
                            await exec('captions.setTimes', {
                                caption: captionId,
                                startFrame: span.startFrame,
                                endFrame: span.endFrame,
                            });
                            expectedCaptions.push({
                                captionId,
                                text,
                                label: entry.label,
                                startFrame: span.startFrame,
                                endFrame: span.endFrame,
                            });
                        }
                        catch (error) {
                            if (disposed)
                                throw error;
                            note('add');
                            failures.push(`「${entry.label}」第 ${s + 1} 段字幕放置失败：${error instanceof Error ? error.message : String(error)}`);
                        }
                    }
                }
            }
        }
        // 7) 最终重新 inspect：视频顺序/长度 + 配音在**专用轨上的一一对应** + 原声未变 + 字幕轨逐段核对
        const finalView = await readSequence();
        ensureAlive();
        let audioVerified = 0;
        if (!finalView) {
            note('verify');
            failures.push('最终校验读不到序列信息，本次不宣称配音或字幕已对齐');
            clipsVerified = 0;
        }
        else {
            const finalCheck = videoClipPlan(finalView);
            const finalClips = finalCheck.ok ? finalCheck.clips : [];
            let videoOk = finalCheck.ok;
            if (!finalCheck.ok) {
                note('verify');
                failures.push(`最终校验发现时间线变了：${finalCheck.reason}`);
            }
            else if (finalClips.length !== firstCheck.clips.length) {
                note('verify');
                failures.push('最终校验的镜头数量与预期不一致');
                videoOk = false;
            }
            else {
                for (let index = 0; index < finalClips.length; index += 1) {
                    const before = firstCheck.clips[index];
                    const after = finalClips[index];
                    if (before.item !== after.item
                        || before.start !== after.start
                        || before.duration !== after.duration
                        || before.startFrame !== after.startFrame
                        || before.endFrame !== after.endFrame) {
                        note('verify');
                        failures.push(`第 ${index + 1} 个镜头的来源/起点/时长在写入后发生了变化`);
                        videoOk = false;
                    }
                }
            }
            clipsVerified = videoOk ? finalClips.length : 0;
            // 原声（以及任何既有音轨）必须一字不差
            for (const track of originalAudio) {
                const now = finalView.audio.find((candidate) => candidate.id === track.id);
                if (!now || !sameClipList(track.items, now.items)) {
                    note('verify');
                    failures.push('既有的原声/音轨在本次组装中被改动了');
                    videoOk = false;
                    break;
                }
            }
            if (!videoOk)
                clipsVerified = 0;
            // 配音只认 addTracks 给的那条轨，并逐个 clip id 一一对应
            if (expectedPlacements.length > 0) {
                const dedicated = finalView.audio.find((track) => track.id === timelineAudioTrackId);
                if (!dedicated) {
                    note('verify');
                    failures.push('最终校验找不到新建的专用音轨');
                }
                else if (dedicated.items.length !== expectedPlacements.length) {
                    note('verify');
                    failures.push(`专用音轨上有 ${dedicated.items.length} 个 clip，与放进去的 ${expectedPlacements.length} 段配音对不上`);
                }
                else {
                    let matched = 0;
                    for (const placement of expectedPlacements) {
                        const found = dedicated.items.find((item) => item.clip === placement.clip
                            && item.item === placement.item
                            && item.start === placement.start
                            && item.duration === placement.duration
                            && item.sourceIn === 0);
                        if (!found) {
                            note('verify');
                            failures.push(`「${placement.label}」的配音在最终校验里与预期起点/裁剪不一致`);
                            continue;
                        }
                        matched += 1;
                    }
                    audioVerified = matched === expectedPlacements.length ? matched : 0;
                    const elsewhere = finalView.audio.some((track) => track.id !== timelineAudioTrackId
                        && track.items.some((item) => expectedPlacements.some((placement) => placement.item === item.item)));
                    if (elsewhere) {
                        note('verify');
                        failures.push('配音 item 出现在了专用音轨之外的轨道上');
                        audioVerified = 0;
                    }
                }
            }
        }
        let segmentsVerified = 0;
        if (captionPlan && captionTrackId !== null) {
            const drift = await activeSequenceProblem('核对字幕前');
            if (drift) {
                note('sequence');
                failures.push(drift);
            }
            else {
                try {
                    const listed = (await exec('captions.list', {}));
                    // list 也是读"活动序列"的：await 期间被切走就什么都没确认，不能宣告成功
                    const afterList = await activeSequenceProblem('读字幕列表后');
                    if (afterList) {
                        // 这一段列表可能来自别的序列：什么都没确认，不能按它宣告成功
                        note('sequence');
                        failures.push(afterList);
                        segmentsVerified = 0;
                    }
                    const tracks = Array.isArray(listed?.tracks) ? listed.tracks : [];
                    const ours = afterList
                        ? []
                        : tracks.filter((track) => Boolean(track) && typeof track === 'object' && track.id === captionTrackId);
                    const others = tracks.filter((track) => !(Boolean(track) && typeof track === 'object' && track.id === captionTrackId));
                    if (ours.length !== 1) {
                        note('verify');
                        failures.push('最终校验找不到刚建的那条字幕轨');
                    }
                    else if (others.length > 0) {
                        note('verify');
                        failures.push('序列里出现了意料之外的字幕轨');
                    }
                    else {
                        const track = ours[0];
                        const captions = Array.isArray(track.captions) ? track.captions : [];
                        if (track.name !== CAPTION_TRACK_NAME) {
                            note('verify');
                            failures.push('字幕轨的名字与本次新建的不一致');
                        }
                        else {
                            // 逐段按**真实 caption id** 核验（不是按下标）：某一段 add 成功但 setTimes 失败时，
                            // 它仍留在轨上（孤儿段），后面的段不会因此整体错位。
                            const rate = firstView.rate;
                            const byId = new Map();
                            for (const caption of captions) {
                                const entry = caption;
                                if (entry && typeof entry.id === 'number') {
                                    byId.set(entry.id, caption);
                                }
                            }
                            let matched = 0;
                            let mismatches = 0;
                            for (const want of expectedCaptions) {
                                const got = byId.get(want.captionId);
                                const start = tickOfFrame(want.startFrame, rate);
                                const end = tickOfFrame(want.endFrame, rate);
                                if (got?.text === want.text && got?.start === start && got?.end === end) {
                                    matched += 1;
                                    continue;
                                }
                                mismatches += 1;
                                if (mismatches === 1) {
                                    failures.push(`「${want.label}」的一段字幕（caption ${want.captionId}）在最终校验里文本或起止不一致`);
                                }
                            }
                            const orphans = captions.length - matched;
                            if (mismatches > 0)
                                note('verify');
                            if (orphans > 0) {
                                note('verify');
                                failures.push(`字幕轨上有 ${captions.length} 段，只有 ${matched} 段与本次写入一致：另有 ${orphans} 段是未完成调时的残留`);
                            }
                            segmentsVerified = matched;
                        }
                    }
                }
                catch (error) {
                    if (disposed)
                        throw error;
                    note('verify');
                    failures.push(`读取字幕列表失败：${error instanceof Error ? error.message : String(error)}`);
                }
            }
        }
        const sequenceCreated = clipsVerified === videoCount && clipsVerified > 0;
        const audioOk = clips === null || audioVerified === audioExpected;
        const captionsOk = captionPlan === null || (captionExpected > 0 && segmentsVerified === captionExpected);
        const allOk = sequenceCreated && audioOk && captionsOk && failures.length === 0;
        let summary;
        if (allOk) {
            const bits = [`已建立 ${clipsVerified} 镜时间线`];
            if (audioExpected > 0)
                bits.push(`对齐 ${audioVerified} 段配音（按剪辑帧精度）`);
            if (captionPlan && segmentsVerified > 0)
                bits.push(`带入 ${segmentsVerified} 段字幕（按镜头帧均分）`);
            summary = bits.join('，');
        }
        else {
            const head = sequenceCreated ? `已建立 ${clipsVerified} 镜时间线` : '没有确认到完整的时间线';
            const tails = [];
            if (clips && audioExpected > 0)
                tails.push(`配音对齐 ${audioVerified}/${audioExpected} 段`);
            if (captionPlan)
                tails.push(`字幕 ${segmentsVerified}/${captionExpected} 段`);
            summary = `${head}${tails.length > 0 ? `，${tails.join('，')}` : ''}：${failures[0] ?? '部分步骤未完成'}`;
        }
        return resultOf({
            accepted: items.length,
            sequenceCreated,
            nextStep: allOk ? undefined : `${summary}。请在编辑器里手动核对这条新序列后再手动导出`,
            clipsVerified,
            audioVerified,
            segmentsVerified,
        });
    }
    async function dispatch(method, params) {
        const bridge = getApi();
        if (!bridge)
            throw new Error('FilmCraft 桥接不可用');
        switch (method) {
            case 'hello': {
                const detected = detect();
                if (!detected)
                    throw new Error('FilmCraft 还没启动完成');
                return detected;
            }
            case 'import':
                // 有 plan = 「同时带入分镜配音」，有 captions = 「同时带入分镜字幕」；
                // 两个都没有时一个字节都不改走原 video-only 路径。
                return params?.plan || params?.captions ? handleBatchImport(params) : handleImport(params);
            case 'export':
                return handleExport(params);
            case 'files':
                return typeof bridge.files === 'function' ? bridge.files() : [];
            case 'readFile': {
                const path = typeof params?.path === 'string' ? params.path : '';
                if (!path || !path.startsWith('/'))
                    throw new Error('readFile 需要以 / 开头的虚拟路径');
                const bytes = await bridge.readFile?.(path);
                const data = toBytes(bytes);
                if (!data)
                    throw new Error('readFile 返回了无法识别的数据');
                const name = baseName(path);
                const type = guessMime(name);
                return { file: { name, type, blob: bytesToBlob(data, type) }, path };
            }
            case 'execute': {
                const command = typeof params?.command === 'string' ? params.command : '';
                if (!command)
                    throw new Error('execute 需要 command');
                if (!SAFE_COMMAND_PREFIXES.some((prefix) => command.startsWith(prefix))) {
                    throw new Error(`命令 ${command} 不在允许的命名空间内`);
                }
                return bridge.execute?.(command, params?.params ?? {});
            }
            case 'inspect':
                return typeof bridge.inspect === 'function' ? bridge.inspect() : null;
            case 'info':
                return typeof bridge.info === 'function' ? bridge.info() : null;
            case 'commands':
                return typeof bridge.commands === 'function' ? bridge.commands() : [];
            case 'openProject': {
                if (typeof bridge.openProject !== 'function')
                    throw new Error('当前发行版没有 openProject');
                const blob = isBlobLike(params?.blob) ? params.blob : null;
                if (!blob)
                    throw new Error('openProject 需要工程文件');
                return bridge.openProject(new File([blob], params?.name || 'project.fcproj'));
            }
            case 'language.get': {
                // 先问内核自己（prefs.get 是引擎命令，window.filmcraft.execute 才调度它）；
                // 控制通道没有这条命令时退回内核偏好文档（我们自己补丁写进去的那一份）。
                const live = await kernelPref(bridge, 'prefs.get', { key: INTERFACE_LANGUAGE_KEY });
                if (live !== undefined) {
                    return { language: KERNEL_LANGUAGE_PREF.film.fromKernel(live), kernel: live, source: 'kernel' };
                }
                const kernel = readKernelLanguage('film', window);
                return {
                    language: kernel.language,
                    kernel: kernel.kernel,
                    storePresent: kernel.storePresent,
                    source: 'preferences-file',
                };
            }
            case 'language.set': {
                const requested = params?.language;
                if (!isStudioLanguage(requested)) {
                    throw new Error(`语言只能是 zh-CN 或 en，收到 ${String(requested)}`);
                }
                if (typeof bridge.execute !== 'function') {
                    throw new Error('内核没有可调度的引擎命令通道（window.filmcraft.execute），无法切换语言');
                }
                const kernelLanguage = keyOf('film', requested);
                // prefs.set 是引擎命令：和「新建序列」一样走真实的 execute 包装，而不是控制通道的 request。
                await bridge.execute('prefs.set', { key: INTERFACE_LANGUAGE_KEY, value: kernelLanguage });
                const written = writeKernelLanguage('film', requested, window);
                return { language: requested, kernel: kernelLanguage, persisted: written.persisted, applied: true };
            }
            default:
                throw new Error(`不支持的桥接方法 ${method}`);
        }
    }
    const onMessage = (eventObject) => {
        if (disposed)
            return;
        // source 必须严格等于父窗口；origin 必须符合（同源严格比对，file:// 只收 "null"）
        if (!target || eventObject.source !== target)
            return;
        if (strictOrigin) {
            if (eventObject.origin !== strictOrigin)
                return;
        }
        else if (eventObject.origin !== 'null' && eventObject.origin !== '') {
            return;
        }
        const data = eventObject.data;
        if (!data || typeof data !== 'object')
            return;
        if (data.ch !== FILM_CHANNEL || data.v !== FILM_PROTOCOL_VERSION)
            return;
        if (data.kind !== 'request')
            return;
        const id = typeof data.id === 'string' ? data.id : '';
        if (!id)
            return;
        const method = typeof data.method === 'string' ? data.method : '';
        dispatch(method, data.params)
            .then((result) => respond(id, result))
            .catch((error) => fail(id, 'bridge-error', error instanceof Error ? error.message : String(error)));
    };
    let exportTimer = null;
    if (exportWatchMs > 0) {
        exportTimer = setInterval(() => {
            if (!disposed)
                void scanExportsOnce();
        }, exportWatchMs);
    }
    win?.addEventListener('message', onMessage);
    return {
        announceReady,
        dispose() {
            disposed = true;
            if (readyTimer)
                clearInterval(readyTimer);
            readyTimer = null;
            if (exportTimer)
                clearInterval(exportTimer);
            exportTimer = null;
            stopBootReporter();
            win?.removeEventListener('message', onMessage);
        },
    };
}
/** 在 iframe 里以模块加载时自动安装；测试环境（parent === window）不自动装。 */
export function autoInstallFilmBridge(win) {
    const w = win ?? (typeof window !== 'undefined' ? window : undefined);
    if (!w || !w.parent || w.parent === w)
        return;
    installFilmBridge({ win: w, target: w.parent });
}
if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
    autoInstallFilmBridge(window);
}
