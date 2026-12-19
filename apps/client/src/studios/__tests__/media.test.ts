import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  assertBatchSize,
  formatBytes,
  formatOf,
  isStudioMimeAllowed,
  MAX_STUDIO_FILE_BYTES,
  mediaKindOf,
  mimeAllowedForStudio,
  ObjectUrlRegistry,
  sanitizeFileName,
  StudioMediaError,
  toStudioFile,
} from '@/studios/media/files'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('文件名清洗', () => {
  it('去掉目录穿越与路径分隔符', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd')
    expect(sanitizeFileName('C:\\Users\\a\\桌面\\图.png')).toBe('图.png')
    expect(sanitizeFileName('...hidden.png')).toBe('hidden.png')
  })

  it('去掉控制字符与 Windows 保留字符', () => {
    expect(sanitizeFileName('a\u0000b\u001fc.png')).toBe('abc.png')
    expect(sanitizeFileName('a<b>c:"d"|e?f*g.png')).toBe('abcdefg.png')
  })

  it('空名/纯符号回退到默认名', () => {
    expect(sanitizeFileName('', 'fallback.png')).toBe('fallback.png')
    expect(sanitizeFileName('///')).toBe('studio-export')
  })

  it('超长文件名保留扩展名', () => {
    const long = `${'a'.repeat(200)}.png`
    const cleaned = sanitizeFileName(long)
    expect(cleaned.length).toBeLessThanOrEqual(120)
    expect(cleaned.endsWith('.png')).toBe(true)
  })
})

describe('MIME / 格式', () => {
  it('识别图片与视频', () => {
    expect(mediaKindOf('image/png')).toBe('image')
    expect(mediaKindOf('video/mp4; codecs=h264')).toBe('video')
    expect(mediaKindOf('application/octet-stream')).toBe('other')
    expect(isStudioMimeAllowed('image/png')).toBe(true)
    expect(isStudioMimeAllowed('application/x-sh')).toBe(false)
  })

  it('图像台拒收视频，视频台两者都收', () => {
    expect(mimeAllowedForStudio('photo', 'video/mp4')).toBe(false)
    expect(mimeAllowedForStudio('photo', 'image/png')).toBe(true)
    expect(mimeAllowedForStudio('film', 'video/mp4')).toBe(true)
    expect(mimeAllowedForStudio('film', 'image/png')).toBe(true)
  })

  it('格式标签优先 MIME，其次扩展名，最后 bin', () => {
    expect(formatOf({ type: 'image/jpeg', name: 'x.png' })).toBe('jpg')
    expect(formatOf({ type: '', name: 'clip.MOV' })).toBe('mov')
    expect(formatOf({ type: '', name: 'noext' })).toBe('bin')
  })

  it('体积展示', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB')
  })
})

describe('素材校验', () => {
  it('空文件被拒', () => {
    expect(() =>
      toStudioFile({ blob: new Blob([]), name: 'a.png', type: 'image/png', studio: 'photo' }),
    ).toThrow(StudioMediaError)
  })

  it('超限文件被拒，错误信息里带 MiB', () => {
    const huge = new Blob(['x'])
    Object.defineProperty(huge, 'size', { value: MAX_STUDIO_FILE_BYTES + 1 })
    expect(() =>
      toStudioFile({ blob: huge, name: 'big.png', type: 'image/png', studio: 'photo' }),
    ).toThrow(/上限/)
  })

  it('类型不匹配被拒，正常文件被清洗成 StudioFile', () => {
    expect(() =>
      toStudioFile({
        blob: new Blob(['v']),
        name: 'clip.mp4',
        type: 'video/mp4',
        studio: 'photo',
      }),
    ).toThrow(/不接受这个类型/)
    const file = toStudioFile({
      blob: new Blob(['x']),
      name: '../../素材 1.png',
      type: 'image/png',
      studio: 'photo',
    })
    expect(file.name).toBe('素材 1.png')
    expect(file.type).toBe('image/png')
  })

  it('批次总量超限会抛错', () => {
    const big = new Blob(['x'])
    Object.defineProperty(big, 'size', { value: 900 * 1024 * 1024 })
    const file = { name: 'a.png', type: 'image/png', blob: big }
    expect(() => assertBatchSize([file, file])).toThrow(/超过上限/)
  })
})

describe('ObjectURL 生命周期', () => {
  it('同一 URL 只 revoke 一次，revokeAll 清空', () => {
    let counter = 0
    const created: string[] = []
    const revoked: string[] = []
    // jsdom 不实现 createObjectURL，这里装一个可断言的桩
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: () => {
        const url = `blob:mock-${++counter}`
        created.push(url)
        return url
      },
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: (url: string) => {
        revoked.push(url)
      },
    })

    const registry = new ObjectUrlRegistry()
    const a = registry.create(new Blob(['a']))
    const b = registry.create(new Blob(['b']))
    expect(registry.size).toBe(2)

    registry.revoke(a)
    registry.revoke(a)
    expect(revoked).toEqual([created[0]])

    registry.revokeAll()
    expect(revoked).toEqual(created)
    expect(registry.size).toBe(0)
    expect(b).toBe(created[1])
  })
})

describe('R11：配音素材（audio/*）的注入闸门', () => {
  it('视频台接受音频；图像台仍然不接受（旧路径行为不变）', () => {
    expect(mimeAllowedForStudio('film', 'audio/wav')).toBe(true)
    expect(mimeAllowedForStudio('film', 'audio/mpeg')).toBe(true)
    // 图像台从不接音频（改 isStudioMimeAllowed 之前它就在这里被挡下，必须保持）
    expect(mimeAllowedForStudio('photo', 'audio/wav')).toBe(false)
    // 原有判断不变
    expect(mimeAllowedForStudio('film', 'video/mp4')).toBe(true)
    expect(mimeAllowedForStudio('film', 'image/png')).toBe(true)
    expect(mimeAllowedForStudio('photo', 'image/png')).toBe(true)
  })

  it('isStudioMimeAllowed 认得音频 MIME', () => {
    expect(isStudioMimeAllowed('audio/wav')).toBe(true)
    expect(isStudioMimeAllowed('audio/mp4')).toBe(true)
  })

  it('真实闸门：toStudioFile(photo, audio) 仍然被拒，film(audio) 通过', () => {
    expect(() =>
      toStudioFile({
        blob: new Blob(['a'], { type: 'audio/wav' }),
        name: '台词.wav',
        type: 'audio/wav',
        studio: 'photo',
      }),
    ).toThrow(StudioMediaError)
    const audio = toStudioFile({
      blob: new Blob(['a'], { type: 'audio/wav' }),
      name: '台词.wav',
      type: 'audio/wav',
      studio: 'film',
    })
    expect(audio.type).toBe('audio/wav')
  })

  it('toStudioFile 能给配音造出清洗后的文件（扩展名按真实 MIME）', () => {
    const file = toStudioFile({
      blob: new Blob(['a'], { type: 'audio/wav' }),
      name: '台词 01.wav',
      type: 'audio/wav',
      studio: 'film',
    })
    expect(file.type).toBe('audio/wav')
    expect(file.name).toBe('台词 01.wav')
    expect(formatOf({ type: 'audio/wav' })).toBe('wav')
    expect(formatOf({ type: 'audio/mp4' })).toBe('m4a')
  })
})
