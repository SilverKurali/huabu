import { describe, expect, it, vi } from 'vitest'

import {
  DOC_SIZE_LIMIT_MB,
  UNSUPPORTED_MESSAGE,
  classifyDrop,
  classifyFile,
  classifyMedia,
  runAssetDrop,
} from './assetDrop'

const file = (name: string, type = ''): File => ({ name, type }) as unknown as File
const bind = { session: 'http://a|user-a', canvasId: 'canvas-1' }

describe('素材类型识别', () => {
  it('优先按 MIME 判断', () => {
    expect(classifyFile({ type: 'image/png', name: 'x' })).toBe('image')
    expect(classifyFile({ type: 'audio/mpeg', name: 'x' })).toBe('audio')
    expect(classifyFile({ type: 'video/mp4', name: 'x' })).toBe('video')
  })

  it('MIME 为空时退回扩展名', () => {
    expect(classifyFile({ type: '', name: '海报.PNG' })).toBe('image')
    expect(classifyFile({ type: '', name: '台词.mp3' })).toBe('audio')
    expect(classifyFile({ type: '', name: '成片.mov' })).toBe('video')
  })

  it('不认识的文件返回 null', () => {
    expect(classifyFile({ type: 'application/zip', name: 'a.zip' })).toBeNull()
    expect(classifyFile({ type: '', name: '无扩展名' })).toBeNull()
  })
})

describe('多文件拖入的上传编排', () => {
  function setup(overrides: { uploadReject?: Error; switchAfter?: number } = {}) {
    let done = 0
    const upload = vi.fn(async () => {
      if (overrides.uploadReject) throw overrides.uploadReject
      done++
      return `asset-${done}`
    })
    const inserted: { kind: string; assetId: string; index: number }[] = []
    const isCurrent = vi.fn(() => {
      if (overrides.switchAfter === undefined) return true
      return done < overrides.switchAfter
    })
    return { upload, inserted, isCurrent }
  }

  it('按顺序插入，索引连续', async () => {
    const { upload, inserted, isCurrent } = setup()
    const result = await runAssetDrop({
      files: [file('a.png', 'image/png'), file('b.mp4', 'video/mp4')],
      bind, upload, isCurrent,
      insert: (kind, assetId, index) => inserted.push({ kind, assetId, index }),
    })
    expect(result).toMatchObject({ inserted: 2, aborted: false })
    expect(inserted).toEqual([
      { kind: 'image', assetId: 'asset-1', index: 0 },
      { kind: 'video', assetId: 'asset-2', index: 1 },
    ])
  })

  it('不支持的类型被跳过并说明原因，其它文件照常上传', async () => {
    const { upload, inserted, isCurrent } = setup()
    const result = await runAssetDrop({
      files: [file('a.zip', 'application/zip'), file('b.png', 'image/png')],
      bind, upload, isCurrent,
      insert: (kind, assetId, index) => inserted.push({ kind, assetId, index }),
    })
    expect(result.inserted).toBe(1)
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0].name).toBe('a.zip')
    expect(result.skipped[0].reason).toContain(UNSUPPORTED_MESSAGE)
    expect(upload).toHaveBeenCalledTimes(1)
  })

  it('上传失败只跳过该文件并带出原因', async () => {
    const { upload, inserted, isCurrent } = setup({ uploadReject: new Error('超过大小上限') })
    const result = await runAssetDrop({
      files: [file('a.png', 'image/png')],
      bind, upload, isCurrent,
      insert: (kind, assetId, index) => inserted.push({ kind, assetId, index }),
    })
    expect(result.inserted).toBe(0)
    expect(result.skipped[0]).toEqual({ name: 'a.png', reason: '超过大小上限' })
    expect(inserted).toEqual([])
  })

  it('上传途中切了画布：已上传的也不插入（此时画布已不是原来那块）', async () => {
    const { upload, inserted, isCurrent } = setup({ switchAfter: 1 })
    const result = await runAssetDrop({
      files: [file('a.png', 'image/png'), file('b.png', 'image/png'), file('c.png', 'image/png')],
      bind, upload, isCurrent,
      insert: (kind, assetId, index) => inserted.push({ kind, assetId, index }),
    })
    expect(result.aborted).toBe(true)
    // 素材留在素材库里，但绝不插到切换后的画布上
    expect(inserted).toEqual([])
    expect(upload).toHaveBeenCalledTimes(1)
  })

  it('两个文件之间切走：第二个不上传，第一个已插入（切走前仍是原画布）', async () => {
    let calls = 0
    const upload = vi.fn(async () => { calls++; return `asset-${calls}` })
    const inserted: { kind: string; assetId: string; index: number }[] = []
    // 插完第一个之后就当作"已经切走"，模拟两个文件之间换画布
    const isCurrent = vi.fn(() => inserted.length === 0)
    const result = await runAssetDrop({
      files: [file('a.png', 'image/png'), file('b.png', 'image/png')],
      bind, upload, isCurrent,
      insert: (kind, assetId, index) => inserted.push({ kind, assetId, index }),
    })
    expect(result.aborted).toBe(true)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(inserted).toEqual([{ kind: 'image', assetId: 'asset-1', index: 0 }])
  })

  it('超过单次上限的文件被明确跳过', async () => {
    const { upload, inserted, isCurrent } = setup()
    const files = Array.from({ length: 4 }, (_, i) => file(`f${i}.png`, 'image/png'))
    const result = await runAssetDrop({
      files, bind, upload, isCurrent, maxFiles: 2,
      insert: (kind, assetId, index) => inserted.push({ kind, assetId, index }),
    })
    expect(result.inserted).toBe(2)
    expect(result.skipped).toHaveLength(2)
    expect(result.skipped[0].reason).toContain('最多 2 个')
  })

  it('一开始就不是当前画布：一个都不传', async () => {
    const { upload, inserted, isCurrent } = setup()
    isCurrent.mockReturnValueOnce(false)
    const result = await runAssetDrop({
      files: [file('a.png', 'image/png')],
      bind, upload, isCurrent,
      insert: (kind, assetId, index) => inserted.push({ kind, assetId, index }),
    })
    expect(result.aborted).toBe(true)
    expect(upload).not.toHaveBeenCalled()
    expect(inserted).toEqual([])
  })
})

describe('白名单与后端一致', () => {
  it('后端不收的格式直接拒绝，不先上传再等 415', () => {
    for (const [name, type] of [
      ['动图.gif', 'image/gif'],
      ['录音.m4a', 'audio/mp4'],
      ['录音.aac', 'audio/aac'],
      ['录音.ogg', 'audio/ogg'],
      ['片段.avi', 'video/x-msvideo'],
    ]) {
      expect(classifyFile({ type, name })).toBeNull()
      const result = classifyMedia({ name, type } as unknown as File)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.reason).toContain('只支持')
    }
  })

  it('MIME 为空时按扩展名回退，且只回退白名单里的扩展名', () => {
    expect(classifyMedia({ name: '海报.PNG', type: '' } as unknown as File))
      .toMatchObject({ ok: true, decision: { kind: 'image', mime: 'image/png' } })
    expect(classifyMedia({ name: 'a.gif', type: '' } as unknown as File).ok).toBe(false)
    expect(classifyMedia({ name: '无扩展名', type: '' } as unknown as File).ok).toBe(false)
  })

  it('MIME 明确但不在白名单时，不拿扩展名硬猜（防伪装）', () => {
    const disguised = classifyMedia({ name: '照片.png', type: 'image/gif' } as unknown as File)
    expect(disguised.ok).toBe(false)
  })

  it('已知别名规范成后端接受的 MIME（字节不变，只换 content-type）', () => {
    const result = classifyMedia({ name: '照片.jpg', type: 'image/jpg' } as unknown as File)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.decision.mime).toBe('image/jpeg')
    const video = classifyMedia({ name: '片段.m4v', type: 'video/x-m4v' } as unknown as File)
    expect(video.ok && video.decision.mime).toBe('video/mp4')
  })

  it('超过后端体积上限的文件在本地就被跳过（不发起上传）', async () => {
    const upload = vi.fn(async () => 'asset-x')
    const inserted: number[] = []
    const files = [
      { name: '大图.png', type: 'image/png', size: 11 * 1024 * 1024 } as unknown as File,
      { name: '小图.png', type: 'image/png', size: 1024 } as unknown as File,
    ]
    const result = await runAssetDrop({
      files,
      bind: { session: 's', canvasId: 'c' },
      upload,
      isCurrent: () => true,
      insert: (_kind, _id, index) => inserted.push(index),
    })
    expect(result.inserted).toBe(1)
    expect(result.skipped[0].name).toBe('大图.png')
    expect(result.skipped[0].reason).toContain('10MB')
    expect(upload).toHaveBeenCalledTimes(1)
  })
})

describe('纯文本文档（剧本）', () => {
  it('按扩展名判定，不信浏览器给的 MIME', () => {
    // .txt 常被报成空 MIME
    expect(classifyDrop({ name: '剧本.txt', type: '' } as File))
      .toEqual({ ok: true, decision: expect.objectContaining({ kind: 'document', mime: 'text/plain' }) })
    // .md 常被报成 octet-stream
    expect(classifyDrop({ name: '分镜.md', type: 'application/octet-stream' } as File))
      .toEqual({ ok: true, decision: expect.objectContaining({ kind: 'document' }) })
    // .srt 常被报成 application/x-subrip（媒体白名单里没有它，按 MIME 走会被拒）
    expect(classifyDrop({ name: '台词.srt', type: 'application/x-subrip' } as File))
      .toEqual({ ok: true, decision: expect.objectContaining({ kind: 'document' }) })
  })

  it('扩展名大小写不敏感', () => {
    expect(classifyDrop({ name: '剧本.TXT', type: '' } as File).ok).toBe(true)
    expect(classifyDrop({ name: '剧本.Srt', type: '' } as File).ok).toBe(true)
  })

  it('二进制文档不被当成文本收下（stage 2 才读）', () => {
    const docx = classifyDrop({ name: '剧本.docx', type: 'application/octet-stream' } as File)
    expect(docx.ok).toBe(false)
    expect(docx.ok === false && docx.reason).toContain('另存为 txt/md')
  })

  it('媒体文件仍走 MIME 优先那条路（文档分支不抢）', () => {
    expect(classifyDrop({ name: 'a.png', type: 'image/png' } as File))
      .toEqual({ ok: true, decision: expect.objectContaining({ kind: 'image' }) })
  })

  it('文档的体积上限是 5MB，超了在本地就跳过（带类型名与数字）', async () => {
    const upload = vi.fn(async () => 'asset-1')
    const inserted: string[] = []
    const big = { name: '剧本.txt', type: '', size: (DOC_SIZE_LIMIT_MB + 1) * 1024 * 1024 } as File
    const result = await runAssetDrop({
      files: [big],
      bind,
      upload,
      isCurrent: () => true,
      insert: (_kind, assetId) => { inserted.push(assetId) },
    })
    expect(upload).not.toHaveBeenCalled()
    expect(inserted).toEqual([])
    expect(result.skipped[0].reason).toContain('文档')
    expect(result.skipped[0].reason).toContain(String(DOC_SIZE_LIMIT_MB))
  })
})
