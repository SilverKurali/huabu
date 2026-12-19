import { createEmptyScene } from './scene.js'
import { CURRENT_SCENE_VERSION, parseSceneDoc, type Director3DSceneDoc } from './types.js'

/**
 * 场景存档：把 `Director3DSceneDoc` 存在**本机 localStorage** 里。
 *
 * 为什么不是跟着画布走：画布侧要存场景得动 `store/canvas.ts`、`graphCodec.ts`、
 * `api/client.ts` 三处（参数白名单、fromDto、撤销字段），而且老客户端打开新画布会
 * 静默丢字段。所以这一版只做本机临时保存 —— 界面上必须说清它不是项目存档。
 *
 * 三条失败路径都要出声，绝不静默吞：
 * - 存储不可用（隐私模式 / 站点数据被禁）→ `unavailable`
 * - 存储已满 → `quota`
 * - 存进去的原文解析不了 → 备份原文 + 回到默认场景，且**不覆盖**原文
 */

/** localStorage 键前缀。带 scope（画布 id）是为了不同画布互不串味。 */
export const SCENE_KEY_PREFIX = 'huabu.studio.scene.director3d'
/** 拿不到画布 id 时的兜底 scope：宁可存在「未保存画布」这一份，也不静默不存。 */
export const SCENE_FALLBACK_SCOPE = 'unsaved'
/** 宿主把画布 id 拼在入口页 URL 上的查询参数名。 */
export const SCENE_QUERY_PARAM = 'canvas'

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export type SceneSaveFailure = 'unavailable' | 'quota' | 'unknown'

export type SceneSaveResult =
  | { ok: true }
  | { ok: false, failure: SceneSaveFailure, message: string }

export interface SceneLoadResult {
  doc: Director3DSceneDoc
  /** 这次真的从存档里恢复出了文档（而不是造了一份默认场景） */
  restored: boolean
  /** 上次存的原文读不出来（已尝试备份），这次给的是默认场景 */
  damaged: boolean
  /** 本机存储整个不可用：读不到也存不了 */
  unavailable: boolean
  /** 给用户看的说明，健康时是空串 */
  message: string
}

/** 从 `location.search` 里取画布 id；没有就返回 null（交给 `sceneScope` 兜底）。 */
export function canvasScopeFromUrl(search: string): string | null {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  const value = params.get(SCENE_QUERY_PARAM)
  return value && value.trim() ? value.trim() : null
}

/** 画布 id → 存储 scope。只留安全字符并限长，避免键里出现奇怪东西。 */
export function sceneScope(canvasId: string | null | undefined): string {
  const cleaned = (canvasId ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)
  return cleaned || SCENE_FALLBACK_SCOPE
}

export function sceneKey(scope: string): string {
  return `${SCENE_KEY_PREFIX}.${scope}`
}

/** 读不出来的原文另存到这个键：不覆盖，也许还能人工救回来。 */
export function sceneBrokenKey(scope: string): string {
  return `${sceneKey(scope)}.unreadable`
}

/**
 * 探一次 localStorage。隐私模式下对象可能还在、但一写就抛，所以这里真写一次。
 * 探针失败只说明「存不了」，不影响页面其他功能。
 */
export function getLocalStorage(source: { localStorage?: Storage } | null | undefined): StorageLike | null {
  if (!source) return null
  try {
    const storage = source.localStorage
    if (!storage) return null
    const probe = `${SCENE_KEY_PREFIX}.probe`
    storage.setItem(probe, '1')
    storage.removeItem(probe)
    return storage
  } catch {
    return null
  }
}

function isQuotaError(error: unknown): boolean {
  const candidate = error as { name?: string; code?: number } | null
  if (!candidate) return false
  return candidate.name === 'QuotaExceededError'
    || candidate.name === 'NS_ERROR_DOM_QUOTA_REACHED'
    || candidate.code === 22
    || candidate.code === 1014
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 落库。失败一律返回原因，绝不抛：调用方负责把原因显示在状态行上。
 */
export function saveScene(
  storage: StorageLike | null,
  scope: string,
  doc: Director3DSceneDoc,
): SceneSaveResult {
  if (!storage) {
    return { ok: false, failure: 'unavailable', message: '本机保存不可用（可能是隐私模式或站点数据被禁用）' }
  }
  try {
    storage.setItem(sceneKey(scope), JSON.stringify(doc))
    return { ok: true }
  } catch (error) {
    if (isQuotaError(error)) {
      return { ok: false, failure: 'quota', message: '本机存储已满（可以先点「清空场景」）' }
    }
    return { ok: false, failure: 'unknown', message: describeError(error) }
  }
}

/**
 * 读取。任何异常都降级到默认场景并说明原因 —— 用户必须知道「这次看到的是默认场景」，
 * 而不是以为自己的布置被吃掉了却毫无提示。
 */
export function loadScene(storage: StorageLike | null, scope: string): SceneLoadResult {
  if (!storage) {
    return {
      doc: createEmptyScene(),
      restored: false,
      damaged: false,
      unavailable: true,
      message: '本机保存不可用（可能是隐私模式或站点数据被禁用）：这次的改动不会被保存',
    }
  }
  let raw: string | null
  try {
    raw = storage.getItem(sceneKey(scope))
  } catch (error) {
    return {
      doc: createEmptyScene(),
      restored: false,
      damaged: false,
      unavailable: true,
      message: `本机保存读不出来：${describeError(error)}`,
    }
  }
  if (!raw) return { doc: createEmptyScene(), restored: false, damaged: false, unavailable: false, message: '' }
  try {
    return { doc: migrateSceneDoc(JSON.parse(raw)), restored: true, damaged: false, unavailable: false, message: '' }
  } catch (error) {
    const backedUp = backupBroken(storage, scope, raw)
    return {
      doc: createEmptyScene(),
      restored: false,
      damaged: true,
      unavailable: false,
      message: `上次保存的场景读不出来（${describeError(error)}）`
        + (backedUp ? '，原文已另存备份' : '，原文暂时留在本机')
        + '，已回到默认场景',
    }
  }
}

function backupBroken(storage: StorageLike, scope: string, raw: string): boolean {
  try {
    storage.setItem(sceneBrokenKey(scope), raw)
    return true
  } catch {
    // 备份也写不进去（多半是满了）：原文还在原键上，下一次覆盖前仍有机会人工取出
    return false
  }
}

/** 清空本机存档（界面的「清空场景」调它）。失败不抛，最多是没删掉。 */
export function clearStoredScene(storage: StorageLike | null, scope: string): void {
  if (!storage) return
  try {
    storage.removeItem(sceneKey(scope))
  } catch {
    // 删不掉说明存储本身有问题：下次保存会报 unavailable/quota，用户照样能看到
  }
}

/**
 * 版本迁移入口：**v1/v2 存档必须还能打开**。
 *
 * v1 = 静态机位；v2 = 运镜；v3 增加镜头上下文、activeShotId 与自定义模型身份。
 * 迁移只补默认值并保留原有人物 kind、镜头和运镜，不把旧场景强制改成新默认人物。
 * `__tests__/persist.test.ts` 使用真实 v1 JSON 验证机位采样保持不变，
 * `__tests__/sceneV3.test.ts` 另外固定 v1/v2 → v3 的文档迁移。
 */
export function migrateSceneDoc(value: unknown): Director3DSceneDoc {
  const version = (value as { version?: unknown } | null)?.version
  if (version === 1 || version === 2 || version === CURRENT_SCENE_VERSION) {
    return parseSceneDoc({ ...(value as Record<string, unknown>), version: CURRENT_SCENE_VERSION })
  }
  throw new Error(`场景版本 ${String(version)} 不认识（当前只支持 1、2 或 ${CURRENT_SCENE_VERSION}）`)
}
