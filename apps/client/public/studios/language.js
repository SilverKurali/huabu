/* eslint-disable */
/*
 * 本文件是生成物，请勿手改。
 * 源码：apps/client/src/studios/language.ts
 * 生成：node integrations/studios/build-bridges.mjs
 * 说明：编辑台界面语言的默认值/手动偏好/内核偏好合并；无网络请求，不碰 DOM 与画布。
 *       不发任何网络请求，不携带任何凭证。
 */
/** 宿主里暴露的唯一两个值；顺序即下拉框顺序。 */
export const STUDIO_LANGUAGES = ['zh-CN', 'en'];
export const DEFAULT_STUDIO_LANGUAGE = 'zh-CN';
export const STUDIO_LANGUAGE_LABELS = {
    'zh-CN': '简体中文',
    en: 'English',
};
export const KERNEL_LANGUAGE_PREF = {
    photo: {
        store: 'photocraft.preferences',
        path: ['interface', 'language'],
        toKernel: (lang) => (lang === 'zh-CN' ? 'zh-hans' : 'en'),
        fromKernel: (code) => {
            if (!code)
                return null;
            const value = code.trim().toLowerCase();
            if (value === 'zh-hans' || value === 'zh-hant' || value === 'zh-cn' || value === 'zh-tw') {
                return 'zh-CN';
            }
            return value === 'en' ? 'en' : null;
        },
    },
    film: {
        store: 'filmcraft.preferences',
        path: ['general', 'interfaceLanguage'],
        toKernel: (lang) => (lang === 'zh-CN' ? 'zh-cn' : 'en'),
        fromKernel: (code) => {
            if (!code)
                return null;
            const value = code.trim().toLowerCase();
            if (value === 'zh-cn' || value === 'zh-hans' || value === 'zh')
                return 'zh-CN';
            return value === 'en' ? 'en' : null;
        },
    },
    /**
     * 3D 导演台没有上游内核可写：偏好文档就是本台自己的 `director3d.preferences`，
     * 语言值原样存（`zh-CN` / `en`），不做代码映射 —— 写进去读出来必须相等。
     */
    director3d: {
        store: 'director3d.preferences',
        path: ['language'],
        toKernel: (lang) => lang,
        fromKernel: (code) => {
            if (!code)
                return null;
            const value = code.trim().toLowerCase();
            if (value === 'zh-cn' || value === 'zh-hans' || value === 'zh')
                return 'zh-CN';
            return value === 'en' ? 'en' : null;
        },
    },
};
/** 本项目的手动偏好键（每个编辑台各一份，互不影响）。 */
export function manualLanguageKey(kind) {
    return `huabu.studio.language.${kind}`;
}
export function isStudioLanguage(value) {
    return value === 'zh-CN' || value === 'en';
}
/** 取浏览器存储；不可用时返回 null（隐私模式、禁用第三方存储、非浏览器环境）。 */
export function defaultLanguageStorage() {
    try {
        const storage = globalThis.localStorage;
        if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') {
            return null;
        }
        return storage;
    }
    catch {
        return null;
    }
}
function safeGet(storage, key) {
    if (!storage)
        return null;
    try {
        return storage.getItem(key);
    }
    catch {
        return null;
    }
}
function safeSet(storage, key, value) {
    if (!storage)
        return false;
    try {
        storage.setItem(key, value);
        return true;
    }
    catch {
        return false;
    }
}
/** 读本项目的手动偏好：没有、非法、存储异常都返回 null（= 从未手动选择）。 */
export function readManualLanguage(kind, storage = defaultLanguageStorage()) {
    const raw = safeGet(storage, manualLanguageKey(kind));
    return isStudioLanguage(raw) ? raw : null;
}
/** 记住手动选择；返回是否写成功（存储异常时仍然返回 false，但调用方不应中断编辑）。 */
export function writeManualLanguage(kind, language, storage = defaultLanguageStorage()) {
    return safeSet(storage, manualLanguageKey(kind), language);
}
/** 启动时的语言：手动偏好优先，其余一律简体中文（不看浏览器语言、不看旧上游默认值）。 */
export function resolveStartupLanguage(kind, storage = defaultLanguageStorage()) {
    return readManualLanguage(kind, storage) ?? DEFAULT_STUDIO_LANGUAGE;
}
function parsePrefs(json) {
    if (!json)
        return {};
    try {
        const value = JSON.parse(json);
        if (!value || typeof value !== 'object' || Array.isArray(value))
            return {};
        return value;
    }
    catch {
        return {};
    }
}
function readPath(document, path) {
    let node = document;
    for (const key of path) {
        if (!node || typeof node !== 'object' || Array.isArray(node))
            return undefined;
        node = node[key];
    }
    return node;
}
/** 只写语言这一个字段，其余键（旧版本的编辑设置）原样保留。 */
function writePath(document, path, value) {
    let node = document;
    for (const key of path.slice(0, -1)) {
        const next = node[key];
        if (!next || typeof next !== 'object' || Array.isArray(next)) {
            node[key] = {};
        }
        node = node[key];
    }
    node[path[path.length - 1]] = value;
}
/**
 * 把语言合并进内核偏好 JSON 文本。
 *
 * - 文档不存在 → 生成只含语言的最小文档；
 * - 文档存在（哪怕是旧上游写的 `{"interface":{"language":"en"}}`）→ 覆盖该字段，其它字段不动；
 * - 文档不是对象 / 解析失败 → 当作空文档，不冒异常。
 */
export function mergeLanguageIntoPrefs(kind, json, language) {
    const pref = KERNEL_LANGUAGE_PREF[kind];
    const document = parsePrefs(json);
    writePath(document, pref.path, pref.toKernel(language));
    return JSON.stringify(document);
}
/** 内核当前语言；`auto`/`system`/缺失都返回 null（内核还没定下来，由本项目决定）。 */
export function kernelLanguageFromPrefs(kind, json) {
    const pref = KERNEL_LANGUAGE_PREF[kind];
    const raw = readPath(parsePrefs(json), pref.path);
    return typeof raw === 'string' ? pref.fromKernel(raw) : null;
}
/** 桥接用的内核语言值（`language.set` 的参数就传它）。 */
export function kernelLanguageCode(kind, language) {
    return KERNEL_LANGUAGE_PREF[kind].toKernel(language);
}
function windowStorage(win) {
    try {
        const storage = win?.localStorage;
        if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') {
            return null;
        }
        return storage;
    }
    catch {
        return null;
    }
}
/** PhotoCraft 派生构建轮询的请求键（见 integrations/studios/language/ 的补丁）。 */
export const KERNEL_LANGUAGE_REQUEST_KEY = {
    photo: 'photocraft.language.request',
};
/**
 * 把语言写进内核自己的偏好文档（合并，不丢其它设置）。
 * 存储不可用时返回 `{persisted:false}`，调用方仍应继续（运行时通道不依赖存储）。
 */
export function writeKernelLanguage(kind, language, win = globalThis) {
    const pref = KERNEL_LANGUAGE_PREF[kind];
    const storage = windowStorage(win);
    const kernel = pref.toKernel(language);
    if (!storage)
        return { persisted: false, kernel };
    const merged = mergeLanguageIntoPrefs(kind, safeGet(storage, pref.store), language);
    const persisted = safeSet(storage, pref.store, merged);
    return { persisted, kernel };
}
/** 读内核当前语言（`auto` / `system` / 缺失 → `language: null`）。 */
export function readKernelLanguage(kind, win = globalThis) {
    const pref = KERNEL_LANGUAGE_PREF[kind];
    const json = safeGet(windowStorage(win), pref.store);
    let kernel = null;
    if (json) {
        try {
            const parsed = JSON.parse(json);
            const raw = readPath(parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                ? parsed
                : {}, pref.path);
            kernel = typeof raw === 'string' ? raw : null;
        }
        catch {
            kernel = null;
        }
    }
    return { language: kernel === null ? null : pref.fromKernel(kernel), kernel, storePresent: json !== null };
}
/** PhotoCraft 派生构建的运行时通道：留一条请求，编辑器在下一帧用自身的 `prefs.set` 应用并持久化。 */
export function requestKernelLanguage(language, win = globalThis) {
    const storage = windowStorage(win);
    const key = KERNEL_LANGUAGE_REQUEST_KEY.photo;
    if (!storage || !key)
        return false;
    return safeSet(storage, key, KERNEL_LANGUAGE_PREF.photo.toKernel(language));
}
export function wakeKernelLanguage(language, win = globalThis) {
    try {
        const hooks = win?.photocraftLanguage;
        if (!hooks || typeof hooks.set !== 'function')
            return false;
        hooks.set(KERNEL_LANGUAGE_PREF.photo.toKernel(language));
        return true;
    }
    catch {
        return false;
    }
}
/**
 * 页面外壳（studio.html）在加载 wasm **之前**跑一次：把默认/手动语言写进内核偏好文档。
 * 只写语言字段，内核自己的其它设置（主题、工具、最近文件）原样保留。
 */
export function seedStudioLanguage(kind, win = globalThis) {
    const manual = readManualLanguage(kind, windowStorage(win));
    const language = manual ?? DEFAULT_STUDIO_LANGUAGE;
    const { persisted } = writeKernelLanguage(kind, language, win);
    return { language, manual: manual !== null, persisted };
}
