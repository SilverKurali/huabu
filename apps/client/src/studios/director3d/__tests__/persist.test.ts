import { describe, expect, it } from 'vitest'

import {
  SCENE_FALLBACK_SCOPE,
  canvasScopeFromUrl,
  clearStoredScene,
  getLocalStorage,
  loadScene,
  migrateSceneDoc,
  saveScene,
  sceneKey,
  sceneBrokenKey,
  sceneScope,
  type StorageLike,
} from '../persist.js'
import { sampleCameraPosition, sampleShotView, shotViewOf } from '../motion.js'
import { createEmptyScene, moveSubjectOnGround } from '../scene.js'
import { shotCameraPosition } from '../shot.js'

/** v1 时代真实写出去过的形状：机位没有 motion 字段。 */
const LEGACY_V1_DOC = {
  version: 1,
  revision: 3,
  sceneId: 'legacy',
  stage: { gridSize: 10, landmarks: [] },
  subjects: [
    {
      id: 'A',
      name: '人偶 A',
      kind: 'mannequin',
      position: { x: 1, y: 0, z: -2 },
      yaw: 0.5,
      pose: { spine: { x: 0.2, y: 0, z: 0 } },
    },
  ],
  shots: [
    {
      id: 'S01-01',
      label: '正面中景',
      height: 1.4,
      azimuthDeg: 30,
      elevationDeg: 6,
      distance: 5,
      target: { x: 0, y: 1.2, z: 0 },
      fovDeg: 50,
      aspect: '16:9',
    },
  ],
  lights: {
    key: { azimuthDeg: -35, elevationDeg: 45, color: '#fff4e6', intensity: 2.2 },
    rim: { azimuthDeg: 150, elevationDeg: 30, color: '#cfe4ff', intensity: 0.9, enabled: true },
    ambient: { color: '#8fa0b8', intensity: 0.55 },
  },
  refs: [],
}

/** 内存版 localStorage：可以注入写失败，用来模拟「满了」和「隐私模式」。 */
class MemoryStorage implements StorageLike {
  readonly map = new Map<string, string>()
  failSet?: Error
  failGet?: Error

  getItem(key: string): string | null {
    if (this.failGet) throw this.failGet
    return this.map.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    if (this.failSet) throw this.failSet
    this.map.set(key, value)
  }

  removeItem(key: string): void {
    this.map.delete(key)
  }
}

function quotaError(): Error {
  const error = new Error('quota exceeded')
  error.name = 'QuotaExceededError'
  return error
}

function movedScene() {
  const base = createEmptyScene('scene-test')
  return moveSubjectOnGround(base, base.subjects[0]!.id, 1.5, -2)
}

describe('scope：画布 id → 存储键', () => {
  it('从 URL 里取 canvas 参数，没有就返回 null', () => {
    expect(canvasScopeFromUrl('?canvas=abc123')).toBe('abc123')
    expect(canvasScopeFromUrl('canvas=abc123')).toBe('abc123')
    expect(canvasScopeFromUrl('?other=1')).toBeNull()
    expect(canvasScopeFromUrl('')).toBeNull()
    expect(canvasScopeFromUrl('?canvas=%20%20')).toBeNull()
  })

  it('只留安全字符并限长，空值落到「未保存画布」', () => {
    expect(sceneScope('abc123')).toBe('abc123')
    expect(sceneScope('a/b c?d')).toBe('abcd')
    expect(sceneScope(null)).toBe(SCENE_FALLBACK_SCOPE)
    expect(sceneScope('')).toBe(SCENE_FALLBACK_SCOPE)
    expect(sceneScope('x'.repeat(200)).length).toBe(64)
  })
})

describe('saveScene / loadScene：往返', () => {
  it('存进去再读出来是同一份场景', () => {
    const storage = new MemoryStorage()
    const doc = movedScene()
    expect(saveScene(storage, 'c1', doc)).toEqual({ ok: true })
    const loaded = loadScene(storage, 'c1')
    expect(loaded.restored).toBe(true)
    expect(loaded.damaged).toBe(false)
    expect(loaded.unavailable).toBe(false)
    expect(loaded.doc).toEqual(doc)
    expect(loaded.doc.subjects[0]!.position).toEqual({ x: 1.5, y: 0, z: -2 })
  })

  it('没有任何存档时给默认场景，且不算坏数据', () => {
    const loaded = loadScene(new MemoryStorage(), 'c1')
    expect(loaded.restored).toBe(false)
    expect(loaded.damaged).toBe(false)
    expect(loaded.message).toBe('')
    expect(loaded.doc.subjects).toHaveLength(1)
  })

  it('不同画布 id 互不串味', () => {
    const storage = new MemoryStorage()
    saveScene(storage, sceneScope(canvasScopeFromUrl('?canvas=A')), movedScene())
    const other = loadScene(storage, sceneScope(canvasScopeFromUrl('?canvas=B')))
    expect(other.restored).toBe(false)
    expect(other.doc.subjects[0]!.position).toEqual({ x: 0, y: 0, z: 0 })
    const same = loadScene(storage, sceneScope(canvasScopeFromUrl('?canvas=A')))
    expect(same.restored).toBe(true)
    expect(same.doc.subjects[0]!.position.x).toBe(1.5)
  })

  it('清空只删自己的键，不影响别的画布', () => {
    const storage = new MemoryStorage()
    saveScene(storage, 'A', movedScene())
    saveScene(storage, 'B', movedScene())
    clearStoredScene(storage, 'A')
    expect(loadScene(storage, 'A').restored).toBe(false)
    expect(loadScene(storage, 'B').restored).toBe(true)
  })
})

describe('坏数据：降级 + 不覆盖原文', () => {
  it('解析失败时回到默认场景，原文另存备份，原键不被改写', () => {
    const storage = new MemoryStorage()
    storage.setItem(sceneKey('c1'), '{这不是 JSON')
    const loaded = loadScene(storage, 'c1')
    expect(loaded.damaged).toBe(true)
    expect(loaded.restored).toBe(false)
    expect(loaded.message).toContain('读不出来')
    expect(loaded.message).toContain('已回到默认场景')
    expect(loaded.doc.subjects).toHaveLength(1)
    // 原文还在原键上，另有一份备份：也许还能人工救回来
    expect(storage.getItem(sceneKey('c1'))).toBe('{这不是 JSON')
    expect(storage.getItem(sceneBrokenKey('c1'))).toBe('{这不是 JSON')
  })

  it('形状不对（缺字段）也算坏数据', () => {
    const storage = new MemoryStorage()
    storage.setItem(sceneKey('c1'), JSON.stringify({ version: 1, subjects: 'nope' }))
    const loaded = loadScene(storage, 'c1')
    expect(loaded.damaged).toBe(true)
    expect(loaded.message).toContain('场景')
  })

  it('备份写不进去时不假装成功，但也不抛', () => {
    const storage = new MemoryStorage()
    storage.setItem(sceneKey('c1'), 'broken')
    storage.failSet = quotaError()
    const loaded = loadScene(storage, 'c1')
    expect(loaded.damaged).toBe(true)
    expect(loaded.message).toContain('原文暂时留在本机')
  })

  it('不认识的版本号给出明确提示（v3 之后的迁移口）', () => {
    expect(() => migrateSceneDoc({ version: 4 })).toThrow(/场景版本 4 不认识/)
    expect(() => migrateSceneDoc({ version: undefined })).toThrow(/不认识/)
    expect(migrateSceneDoc(createEmptyScene()).version).toBe(3)
  })

  /**
   * 向后兼容：**v1 的存档必须还能打开**。
   *
   * 这份 JSON 是 v1 时代真实写出去的形状（机位没有 motion 字段）。
   * 断言三件事：能打开且升到 v2、机位按静态机位处理、采样结果等于机位本身参数。
   * 「代码里留了个迁移口」不算兼容，这条用例才算。
   */
  it('v1 老存档能打开，机位按静态机位处理', () => {
    const storage = new MemoryStorage()
    storage.setItem(sceneKey('c1'), JSON.stringify(LEGACY_V1_DOC))
    const loaded = loadScene(storage, 'c1')
    expect(loaded.restored).toBe(true)
    expect(loaded.damaged).toBe(false)
    expect(loaded.doc.version).toBe(3)
    const shot = loaded.doc.shots[0]!
    expect(shot.id).toBe('S01-01')
    expect(shot.motion).toBeUndefined()
    // 静态机位：任何时刻采样都等于机位自身参数（v1 的语义原样保留）
    for (const t of [0, 2.5, 100]) {
      expect(sampleShotView(shot, t)).toEqual(shotViewOf(shot))
    }
    const eye = sampleCameraPosition(shot, 3)
    expect(eye.x).toBeCloseTo(shotCameraPosition(shot).x, 10)
    expect(eye.z).toBeCloseTo(shotCameraPosition(shot).z, 10)
    // 存回去写的是 v2，下一次打开仍是同一份场景
    const saved = saveScene(storage, 'c1', loaded.doc)
    expect(saved.ok).toBe(true)
    expect(loadScene(storage, 'c1').doc.shots[0]!.id).toBe('S01-01')
  })
})

describe('失败必须出声', () => {
  it('存储满了（quota）返回可读原因', () => {
    const storage = new MemoryStorage()
    storage.failSet = quotaError()
    const result = saveScene(storage, 'c1', movedScene())
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.failure).toBe('quota')
      expect(result.message).toContain('本机存储已满')
    }
  })

  it('其它写入异常归到 unknown 并带上原因', () => {
    const storage = new MemoryStorage()
    storage.failSet = new Error('磁盘出错')
    const result = saveScene(storage, 'c1', movedScene())
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.failure).toBe('unknown')
      expect(result.message).toContain('磁盘出错')
    }
  })

  it('存储不可用（隐私模式）：保存与读取都明确说不可用', () => {
    const saved = saveScene(null, 'c1', movedScene())
    expect(saved.ok).toBe(false)
    if (!saved.ok) expect(saved.failure).toBe('unavailable')
    const loaded = loadScene(null, 'c1')
    expect(loaded.unavailable).toBe(true)
    expect(loaded.message).toContain('本机保存不可用')
  })

  it('读取本身抛错也算不可用，不静默给默认场景', () => {
    const storage = new MemoryStorage()
    storage.failGet = new Error('被拒绝')
    const loaded = loadScene(storage, 'c1')
    expect(loaded.unavailable).toBe(true)
    expect(loaded.message).toContain('被拒绝')
  })
})

describe('getLocalStorage：真写一次探针', () => {
  it('可写时返回 storage，探针键不残留', () => {
    const storage = new MemoryStorage()
    expect(getLocalStorage({ localStorage: storage as unknown as Storage })).toBe(storage)
    expect([...storage.map.keys()].some((key) => key.endsWith('.probe'))).toBe(false)
  })

  it('写入抛错（隐私模式）时返回 null', () => {
    const storage = new MemoryStorage()
    storage.failSet = new Error('SecurityError')
    expect(getLocalStorage({ localStorage: storage as unknown as Storage })).toBeNull()
  })

  it('没有 localStorage 时返回 null', () => {
    expect(getLocalStorage(undefined)).toBeNull()
    expect(getLocalStorage({})).toBeNull()
  })
})
