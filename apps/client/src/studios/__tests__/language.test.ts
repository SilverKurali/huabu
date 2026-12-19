/**
 * 编辑台界面语言：默认简体中文、只有手动选择才英文、记住选择、合并内核偏好不丢其它设置。
 *
 * 这些用例只用假存储与假偏好文档，不启动编辑器、不读浏览器语言。
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_STUDIO_LANGUAGE,
  KERNEL_LANGUAGE_PREF,
  STUDIO_LANGUAGES,
  kernelLanguageFromPrefs,
  manualLanguageKey,
  mergeLanguageIntoPrefs,
  readManualLanguage,
  resolveStartupLanguage,
  writeManualLanguage,
  type LanguageStorage,
} from '../language'

function memoryStorage(seed: Record<string, string> = {}): LanguageStorage & {
  readonly dump: Record<string, string>
} {
  const data: Record<string, string> = { ...seed }
  return {
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => {
      data[key] = value
    },
    get dump() {
      return data
    },
  }
}

/** 存储不可用：读写都抛（隐私模式、被禁用的第三方存储）。 */
function throwingStorage(): LanguageStorage {
  return {
    getItem: () => {
      throw new Error('storage disabled')
    },
    setItem: () => {
      throw new Error('storage disabled')
    },
  }
}

describe('可暴露的语言', () => {
  it('只有简体中文与 English', () => {
    expect([...STUDIO_LANGUAGES]).toEqual(['zh-CN', 'en'])
    expect(DEFAULT_STUDIO_LANGUAGE).toBe('zh-CN')
  })
})

describe('首次默认中文', () => {
  it('空存储 + 浏览器英文 → 简体中文', () => {
    // 浏览器语言无关紧要：不读 navigator.language，这里显式模拟英文环境也一样
    const storage = memoryStorage()
    expect(resolveStartupLanguage('photo', storage)).toBe('zh-CN')
    expect(resolveStartupLanguage('film', storage)).toBe('zh-CN')
  })

  it('存储不可用（异常）→ 简体中文，且不抛异常', () => {
    expect(() => resolveStartupLanguage('photo', throwingStorage())).not.toThrow()
    expect(resolveStartupLanguage('film', throwingStorage())).toBe('zh-CN')
  })

  it('存储完全不存在 → 简体中文', () => {
    expect(resolveStartupLanguage('photo', null)).toBe('zh-CN')
  })

  it('非法的手动值 → 简体中文', () => {
    const storage = memoryStorage({ [manualLanguageKey('photo')]: 'zh-Hant' })
    expect(readManualLanguage('photo', storage)).toBeNull()
    expect(resolveStartupLanguage('photo', storage)).toBe('zh-CN')
  })
})

describe('手动选择 English 后记住', () => {
  it('写入手动键后重开仍是英文', () => {
    const storage = memoryStorage()
    expect(writeManualLanguage('film', 'en', storage)).toBe(true)
    expect(storage.dump[manualLanguageKey('film')]).toBe('en')
    expect(resolveStartupLanguage('film', storage)).toBe('en')
  })

  it('两个编辑台的手动偏好互不影响', () => {
    const storage = memoryStorage()
    writeManualLanguage('film', 'en', storage)
    expect(resolveStartupLanguage('photo', storage)).toBe('zh-CN')
    expect(resolveStartupLanguage('film', storage)).toBe('en')
  })

  it('写失败（存储异常）也不中断编辑，只是记不住', () => {
    expect(writeManualLanguage('photo', 'en', throwingStorage())).toBe(false)
  })
})

describe('合并内核偏好：只动语言，不丢其它设置', () => {
  it('旧上游文档有语言但本项目没手动键 → 覆盖成简体中文，其它键保留', () => {
    const legacy = JSON.stringify({
      version: 2,
      interface: { language: 'en', theme: 'solarizedDark', appearanceMode: 'dark' },
      tools: { useShiftKeyForToolSwitch: true },
    })
    const merged = mergeLanguageIntoPrefs('photo', legacy, 'zh-CN')
    const parsed = JSON.parse(merged) as Record<string, Record<string, unknown>>
    expect(parsed.interface.language).toBe('zh-hans')
    expect(parsed.interface.theme).toBe('solarizedDark')
    expect(parsed.interface.appearanceMode).toBe('dark')
    expect(parsed.tools.useShiftKeyForToolSwitch).toBe(true)
    expect(parsed.version).toBe(2)
  })

  it('内核语言的 auto / system 不算手动选择', () => {
    expect(kernelLanguageFromPrefs('photo', JSON.stringify({ interface: { language: 'auto' } }))).toBeNull()
    expect(
      kernelLanguageFromPrefs('film', JSON.stringify({ general: { interfaceLanguage: 'system' } })),
    ).toBeNull()
  })

  it('FilmCraft 用 general.interfaceLanguage = zh-cn', () => {
    const merged = mergeLanguageIntoPrefs('film', JSON.stringify({ general: { showToolTips: false } }), 'zh-CN')
    const parsed = JSON.parse(merged) as { general: Record<string, unknown> }
    expect(parsed.general.interfaceLanguage).toBe('zh-cn')
    expect(parsed.general.showToolTips).toBe(false)
  })

  it('文档不存在或损坏 → 生成最小文档（不抛异常）', () => {
    expect(JSON.parse(mergeLanguageIntoPrefs('photo', null, 'zh-CN'))).toEqual({
      interface: { language: 'zh-hans' },
    })
    expect(JSON.parse(mergeLanguageIntoPrefs('photo', '{not json', 'zh-CN'))).toEqual({
      interface: { language: 'zh-hans' },
    })
    expect(JSON.parse(mergeLanguageIntoPrefs('photo', '[1,2,3]', 'en'))).toEqual({
      interface: { language: 'en' },
    })
  })

  it('中间层被旧版本写成了标量时也能写回去', () => {
    const merged = mergeLanguageIntoPrefs('photo', JSON.stringify({ interface: 'dark' }), 'en')
    expect(JSON.parse(merged)).toEqual({ interface: { language: 'en' } })
  })

  it('读回内核语言时把 zh-hans / zh-hant / zh-cn 都归到简体中文', () => {
    expect(
      kernelLanguageFromPrefs('photo', JSON.stringify({ interface: { language: 'zh-hans' } })),
    ).toBe('zh-CN')
    expect(
      kernelLanguageFromPrefs('photo', JSON.stringify({ interface: { language: 'zh-hant' } })),
    ).toBe('zh-CN')
    expect(
      kernelLanguageFromPrefs('film', JSON.stringify({ general: { interfaceLanguage: 'zh-cn' } })),
    ).toBe('zh-CN')
    expect(
      kernelLanguageFromPrefs('film', JSON.stringify({ general: { interfaceLanguage: 'en' } })),
    ).toBe('en')
  })

  it('两套内核的偏好键与路径各自固定', () => {
    expect(KERNEL_LANGUAGE_PREF.photo.store).toBe('photocraft.preferences')
    expect(KERNEL_LANGUAGE_PREF.photo.path).toEqual(['interface', 'language'])
    expect(KERNEL_LANGUAGE_PREF.film.store).toBe('filmcraft.preferences')
    expect(KERNEL_LANGUAGE_PREF.film.path).toEqual(['general', 'interfaceLanguage'])
  })
})
