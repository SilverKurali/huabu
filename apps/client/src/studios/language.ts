/**
 * 编辑台界面语言：本项目的「有效偏好」与内核偏好文档之间的唯一映射点。
 *
 * 三层结构（缺一不可，任何一层单独改都不算完成）：
 * 1. **本项目的有效键** `huabu.studio.language.<studio>`：只有用户在宿主里明确点选过才有值，
 *    它是「手动偏好」的唯一事实来源。没有它 = 从未手动选择 = 简体中文。
 * 2. **内核偏好文档**（上游自己的设置文件，存在同一个 localStorage 里）：
 *      PhotoCraft → `photocraft.preferences` 的 `interface.language`（`zh-hans` / `en` / `auto`）
 *      FilmCraft  → `filmcraft.preferences` 的 `general.interfaceLanguage`（`zh-cn` / `en` / `system`）
 *    内核按这份文档画字；合并时**只写语言这一个键**，其余编辑设置原样保留。
 * 3. **运行时通道**：桥接把语言写进内核（PhotoCamp 用 `photocraft.language.request` 请求键，
 *    FilmCraft 用 `window.filmcraft` 的 `prefs.set`），不重载 iframe、不丢当前工程。
 *
 * 判定规则（与 docs/superpowers/specs/2026-10-31-reliable-jobs-and-studio-language-design.md 一致）：
 * - 不读 `navigator.language`：浏览器英文也只能得到简体中文。
 * - 旧上游文档里已有语言值但本项目没有手动键时，一律改成简体中文（`auto`/`system`/`en` 都不算手动选择）。
 * - 存储不可用（抛异常 / 隐私模式）时同样按简体中文走，并且不让异常冒到 UI。
 * - 只支持 `zh-CN` 与 `en` 两个值，其它值一律视为未手动选择。
 */
import type { StudioKind } from './types'

export type StudioLanguage = 'zh-CN' | 'en'

/** 宿主里暴露的唯一两个值；顺序即下拉框顺序。 */
export const STUDIO_LANGUAGES: readonly StudioLanguage[] = ['zh-CN', 'en'] as const

export const DEFAULT_STUDIO_LANGUAGE: StudioLanguage = 'zh-CN'

export const STUDIO_LANGUAGE_LABELS: Record<StudioLanguage, string> = {
  'zh-CN': '简体中文',
  en: 'English',
}

/** 只读到 `getItem` / `setItem` 的最小存储抽象（localStorage、测试替身）。 */
export interface LanguageStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** 内核偏好文档：键名、语言字段路径、双向编码。 */
export interface KernelLanguagePref {
  /** 上游写偏好的 localStorage 键。 */
  store: string
  /** 语言字段的路径（文档内）。 */
  path: readonly string[]
  /** 本项目值 → 内核值。 */
  toKernel(lang: StudioLanguage): string
  /** 内核值 → 本项目值；内核的 `auto`/`system` 等「未手动选择」返回 null。 */
  fromKernel(code: string | null | undefined): StudioLanguage | null
}

export const KERNEL_LANGUAGE_PREF: Record<StudioKind, KernelLanguagePref> = {
  photo: {
    store: 'photocraft.preferences',
    path: ['interface', 'language'],
    toKernel: (lang) => (lang === 'zh-CN' ? 'zh-hans' : 'en'),
    fromKernel: (code) => {
      if (!code) return null
      const value = code.trim().toLowerCase()
      if (value === 'zh-hans' || value === 'zh-hant' || value === 'zh-cn' || value === 'zh-tw') {
        return 'zh-CN'
      }
      return value === 'en' ? 'en' : null
    },
  },
  film: {
    store: 'filmcraft.preferences',
    path: ['general', 'interfaceLanguage'],
    toKernel: (lang) => (lang === 'zh-CN' ? 'zh-cn' : 'en'),
    fromKernel: (code) => {
      if (!code) return null
      const value = code.trim().toLowerCase()
      if (value === 'zh-cn' || value === 'zh-hans' || value === 'zh') return 'zh-CN'
      return value === 'en' ? 'en' : null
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
      if (!code) return null
      const value = code.trim().toLowerCase()
      if (value === 'zh-cn' || value === 'zh-hans' || value === 'zh') return 'zh-CN'
      return value === 'en' ? 'en' : null
    },
  },
}

/** 本项目的手动偏好键（每个编辑台各一份，互不影响）。 */
export function manualLanguageKey(kind: StudioKind): string {
  return `huabu.studio.language.${kind}`
}

export function isStudioLanguage(value: unknown): value is StudioLanguage {
  return value === 'zh-CN' || value === 'en'
}

/** 取浏览器存储；不可用时返回 null（隐私模式、禁用第三方存储、非浏览器环境）。 */
export function defaultLanguageStorage(): LanguageStorage | null {
  try {
    const storage = (globalThis as { localStorage?: LanguageStorage }).localStorage
    if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') {
      return null
    }
    return storage
  } catch {
    return null
  }
}

function safeGet(storage: LanguageStorage | null, key: string): string | null {
  if (!storage) return null
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

function safeSet(storage: LanguageStorage | null, key: string, value: string): boolean {
  if (!storage) return false
  try {
    storage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

/** 读本项目的手动偏好：没有、非法、存储异常都返回 null（= 从未手动选择）。 */
export function readManualLanguage(
  kind: StudioKind,
  storage: LanguageStorage | null = defaultLanguageStorage(),
): StudioLanguage | null {
  const raw = safeGet(storage, manualLanguageKey(kind))
  return isStudioLanguage(raw) ? raw : null
}

/** 记住手动选择；返回是否写成功（存储异常时仍然返回 false，但调用方不应中断编辑）。 */
export function writeManualLanguage(
  kind: StudioKind,
  language: StudioLanguage,
  storage: LanguageStorage | null = defaultLanguageStorage(),
): boolean {
  return safeSet(storage, manualLanguageKey(kind), language)
}

/** 启动时的语言：手动偏好优先，其余一律简体中文（不看浏览器语言、不看旧上游默认值）。 */
export function resolveStartupLanguage(
  kind: StudioKind,
  storage: LanguageStorage | null = defaultLanguageStorage(),
): StudioLanguage {
  return readManualLanguage(kind, storage) ?? DEFAULT_STUDIO_LANGUAGE
}

function parsePrefs(json: string | null): Record<string, unknown> {
  if (!json) return {}
  try {
    const value: unknown = JSON.parse(json)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return value as Record<string, unknown>
  } catch {
    return {}
  }
}

function readPath(document: Record<string, unknown>, path: readonly string[]): unknown {
  let node: unknown = document
  for (const key of path) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return undefined
    node = (node as Record<string, unknown>)[key]
  }
  return node
}

/** 只写语言这一个字段，其余键（旧版本的编辑设置）原样保留。 */
function writePath(document: Record<string, unknown>, path: readonly string[], value: string): void {
  let node = document
  for (const key of path.slice(0, -1)) {
    const next = node[key]
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      node[key] = {}
    }
    node = node[key] as Record<string, unknown>
  }
  node[path[path.length - 1]] = value
}

/**
 * 把语言合并进内核偏好 JSON 文本。
 *
 * - 文档不存在 → 生成只含语言的最小文档；
 * - 文档存在（哪怕是旧上游写的 `{"interface":{"language":"en"}}`）→ 覆盖该字段，其它字段不动；
 * - 文档不是对象 / 解析失败 → 当作空文档，不冒异常。
 */
export function mergeLanguageIntoPrefs(kind: StudioKind, json: string | null, language: StudioLanguage): string {
  const pref = KERNEL_LANGUAGE_PREF[kind]
  const document = parsePrefs(json)
  writePath(document, pref.path, pref.toKernel(language))
  return JSON.stringify(document)
}

/** 内核当前语言；`auto`/`system`/缺失都返回 null（内核还没定下来，由本项目决定）。 */
export function kernelLanguageFromPrefs(kind: StudioKind, json: string | null): StudioLanguage | null {
  const pref = KERNEL_LANGUAGE_PREF[kind]
  const raw = readPath(parsePrefs(json), pref.path)
  return typeof raw === 'string' ? pref.fromKernel(raw) : null
}

/** 桥接用的内核语言值（`language.set` 的参数就传它）。 */
export function kernelLanguageCode(kind: StudioKind, language: StudioLanguage): string {
  return KERNEL_LANGUAGE_PREF[kind].toKernel(language)
}

/* ------------------------------------------------------------------ 页面内联使用 */

/** 页面里能拿到的最小窗口形状（`localStorage` 可能不存在或被禁用）。 */
export interface LanguageWindow {
  localStorage?: LanguageStorage
}

function windowStorage(win: LanguageWindow | undefined): LanguageStorage | null {
  try {
    const storage = win?.localStorage
    if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') {
      return null
    }
    return storage
  } catch {
    return null
  }
}

/** PhotoCraft 派生构建轮询的请求键（见 integrations/studios/language/ 的补丁）。 */
export const KERNEL_LANGUAGE_REQUEST_KEY: Partial<Record<StudioKind, string>> = {
  photo: 'photocraft.language.request',
}

/**
 * 把语言写进内核自己的偏好文档（合并，不丢其它设置）。
 * 存储不可用时返回 `{persisted:false}`，调用方仍应继续（运行时通道不依赖存储）。
 */
export function writeKernelLanguage(
  kind: StudioKind,
  language: StudioLanguage,
  win: LanguageWindow | undefined = globalThis as LanguageWindow,
): { persisted: boolean; kernel: string } {
  const pref = KERNEL_LANGUAGE_PREF[kind]
  const storage = windowStorage(win)
  const kernel = pref.toKernel(language)
  if (!storage) return { persisted: false, kernel }
  const merged = mergeLanguageIntoPrefs(kind, safeGet(storage, pref.store), language)
  const persisted = safeSet(storage, pref.store, merged)
  return { persisted, kernel }
}

/** 读内核当前语言（`auto` / `system` / 缺失 → `language: null`）。 */
export function readKernelLanguage(
  kind: StudioKind,
  win: LanguageWindow | undefined = globalThis as LanguageWindow,
): { language: StudioLanguage | null; kernel: string | null; storePresent: boolean } {
  const pref = KERNEL_LANGUAGE_PREF[kind]
  const json = safeGet(windowStorage(win), pref.store)
  let kernel: string | null = null
  if (json) {
    try {
      const parsed: unknown = JSON.parse(json)
      const raw = readPath(
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {},
        pref.path,
      )
      kernel = typeof raw === 'string' ? raw : null
    } catch {
      kernel = null
    }
  }
  return { language: kernel === null ? null : pref.fromKernel(kernel), kernel, storePresent: json !== null }
}

/** PhotoCraft 派生构建的运行时通道：留一条请求，编辑器在下一帧用自身的 `prefs.set` 应用并持久化。 */
export function requestKernelLanguage(
  language: StudioLanguage,
  win: LanguageWindow | undefined = globalThis as LanguageWindow,
): boolean {
  const storage = windowStorage(win)
  const key = KERNEL_LANGUAGE_REQUEST_KEY.photo
  if (!storage || !key) return false
  return safeSet(storage, key, KERNEL_LANGUAGE_PREF.photo.toKernel(language))
}

/**
 * PhotoCraft 派生构建发布的页内唤醒钩子：`window.photocraftLanguage.set(code)`。
 *
 * 这是「切换后不用再点画布」的关键：钩子把请求放进内核的槽位并**立刻请求一帧**，
 * 内核在那一帧里用自己的 `prefs.set` 应用语言。旧的「只写 localStorage 等下一帧」的做法
 * 在没有输入事件时根本不会重绘，语言会一直停在中文。
 */
export interface LanguageWakeHook {
  set?: (code: string) => void
}

export function wakeKernelLanguage(
  language: StudioLanguage,
  win: unknown = globalThis,
): boolean {
  try {
    const hooks = (win as { photocraftLanguage?: LanguageWakeHook } | undefined)?.photocraftLanguage
    if (!hooks || typeof hooks.set !== 'function') return false
    hooks.set(KERNEL_LANGUAGE_PREF.photo.toKernel(language))
    return true
  } catch {
    return false
  }
}

/**
 * 页面外壳（studio.html）在加载 wasm **之前**跑一次：把默认/手动语言写进内核偏好文档。
 * 只写语言字段，内核自己的其它设置（主题、工具、最近文件）原样保留。
 */
export function seedStudioLanguage(
  kind: StudioKind,
  win: LanguageWindow | undefined = globalThis as LanguageWindow,
): { language: StudioLanguage; manual: boolean; persisted: boolean } {
  const manual = readManualLanguage(kind, windowStorage(win))
  const language = manual ?? DEFAULT_STUDIO_LANGUAGE
  const { persisted } = writeKernelLanguage(kind, language, win)
  return { language, manual: manual !== null, persisted }
}
