import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  MAX_TRANSCRIPT_BYTES,
  downloadTranscript,
  sanitizeTranscriptFilename,
  saveTranscript,
  transcriptBytes,
} from './saveTranscript'

/**
 * `saveTranscript` 是"文字存到哪"的唯一出口，所以两个模式都要测：
 *   - `asset`：存成服务端素材（下游靠这个 `assetId` 取内容）
 *   - `local`：存不上时退回本机下载，**文字不许丢**
 * 只测其中一条等于把另一条路留成无人区。
 */

/** jsdom 的 Blob 没有 `text()`，用 FileReader 读（上一轮踩过同一个坑）。 */
function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('读取 Blob 失败'))
    reader.readAsText(blob)
  })
}

let createObjectUrl: ReturnType<typeof vi.fn>
let revokeObjectUrl: ReturnType<typeof vi.fn>
let click: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  createObjectUrl = vi.fn(() => 'blob:transcript-1')
  revokeObjectUrl = vi.fn()
  click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  // jsdom 没有对象 URL，用例里全部走注入，避免偷偷依赖浏览器实现。
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('文件名清洗', () => {
  it('没传就用默认名', () => {
    expect(sanitizeTranscriptFilename()).toBe('转写结果.txt')
    expect(sanitizeTranscriptFilename('   ')).toBe('转写结果.txt')
  })

  it('干净的名字不许被动', () => {
    expect(sanitizeTranscriptFilename('访谈-01.txt')).toBe('访谈-01.txt')
    expect(sanitizeTranscriptFilename('访谈-01')).toBe('访谈-01.txt')
  })

  it('只取最后一段，挡掉路径穿越', () => {
    expect(sanitizeTranscriptFilename('../../etc/passwd')).toBe('passwd.txt')
    expect(sanitizeTranscriptFilename('C:\\Users\\a\\笔记')).toBe('笔记.txt')
  })

  it('去掉控制字符与 Windows 保留字符', () => {
    expect(sanitizeTranscriptFilename('a\u0000b\u001fc')).toBe('abc.txt')
    expect(sanitizeTranscriptFilename('报告<1>:|?*')).toBe('报告1.txt')
  })

  it('点开头的前缀被清掉，避免变成隐藏文件', () => {
    expect(sanitizeTranscriptFilename('...笔记')).toBe('笔记.txt')
  })

  it('清洗完什么都不剩时回落到默认名', () => {
    expect(sanitizeTranscriptFilename('***')).toBe('转写结果.txt')
  })

  it('已经是大写 .TXT 不再重复加后缀', () => {
    expect(sanitizeTranscriptFilename('NOTE.TXT')).toBe('NOTE.TXT')
  })
})

describe('transcriptBytes：上限按 UTF-8 字节算，不是按字符', () => {
  it('中文一个字符 3 字节、ascii 1 字节', () => {
    expect(transcriptBytes('abc')).toBe(3)
    expect(transcriptBytes('你好')).toBe(6)
    expect(transcriptBytes('你好\nabc')).toBe(10)
  })
})

describe('saveTranscript：asset 分支（存成服务端素材）', () => {
  it('上传成功返回 asset 模式与 assetId，不产生下载', async () => {
    const createAsset = vi.fn(async () => ({ asset_id: 'asset-text-1', bytes: 5 }))
    const result = await saveTranscript('hello', {
      createAsset,
      createObjectUrl,
      revokeObjectUrl,
    })
    expect(result).toEqual({ mode: 'asset', assetId: 'asset-text-1', bytes: 5 })
    expect(createAsset).toHaveBeenCalledWith('hello')
    // 存成素材就不该再弹一个下载 —— 两条路同时走会让用户以为存了两份。
    expect(click).not.toHaveBeenCalled()
  })

  it('上传前先 trim，空白不算内容', async () => {
    const createAsset = vi.fn(async () => ({ asset_id: 'asset-text-2' }))
    await saveTranscript('  正文  ', { createAsset, createObjectUrl, revokeObjectUrl })
    expect(createAsset).toHaveBeenCalledWith('正文')
  })

  it('服务端没给 asset_id 视为没存上，退回本机并报原因', async () => {
    const result = await saveTranscript('内容', {
      createAsset: async () => ({ asset_id: '' }),
      createObjectUrl,
      revokeObjectUrl,
    })
    expect(result).toMatchObject({ mode: 'local', uploadError: '服务端没有返回素材 id' })
  })
})

describe('saveTranscript：local 分支（存不上时不许丢文字）', () => {
  it('上传失败退回本机下载：带 uploadError，且文件确实交出去了', async () => {
    const result = await saveTranscript('你好\n世界', {
      filename: '访谈',
      createAsset: async () => {
        throw new Error('网络断了')
      },
      createObjectUrl,
      revokeObjectUrl,
    })
    expect(result).toEqual({ mode: 'local', path: '访谈.txt', uploadError: '网络断了' })
    const blob = createObjectUrl.mock.calls[0][0] as Blob
    expect(blob.type).toBe('text/plain;charset=utf-8')
    expect(await readBlob(blob)).toBe('你好\n世界')
    expect(click).toHaveBeenCalledTimes(1)
  })

  it('非 Error 抛出的失败也有可读文案', async () => {
    const result = await saveTranscript('内容', {
      createAsset: async () => {
        throw 'boom'
      },
      createObjectUrl,
      revokeObjectUrl,
    })
    expect(result).toMatchObject({ mode: 'local', uploadError: '存为素材失败（网络或服务端异常）' })
  })

  it('超出 256 KiB 上限时不发请求，直接退回本机并说明原因', async () => {
    const createAsset = vi.fn(async () => ({ asset_id: 'never' }))
    const huge = 'a'.repeat(MAX_TRANSCRIPT_BYTES + 1)
    const result = await saveTranscript(huge, { createAsset, createObjectUrl, revokeObjectUrl })
    expect(createAsset).not.toHaveBeenCalled()
    expect(result.mode).toBe('local')
    expect((result as { uploadError?: string }).uploadError).toContain('超过服务端 256 KiB 的上限')
  })

  it('正好等于上限仍然上传（边界不许提前一字节拒绝）', async () => {
    const createAsset = vi.fn(async () => ({ asset_id: 'edge' }))
    const exact = 'a'.repeat(MAX_TRANSCRIPT_BYTES)
    const result = await saveTranscript(exact, { createAsset, createObjectUrl, revokeObjectUrl })
    expect(createAsset).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ mode: 'asset', assetId: 'edge' })
  })

  it('调用方明说不要兜底时，失败必须抛出去（不能假装成功）', async () => {
    await expect(
      saveTranscript('内容', {
        createAsset: async () => {
          throw new Error('500')
        },
        fallbackToDownload: false,
        createObjectUrl,
        revokeObjectUrl,
      }),
    ).rejects.toThrow('500')
    expect(click).not.toHaveBeenCalled()
  })

  it('空文本直接抛错，既不上传也不下载', async () => {
    const createAsset = vi.fn()
    await expect(saveTranscript('   ', { createAsset })).rejects.toThrow(/没有可保存的文字/)
    expect(createAsset).not.toHaveBeenCalled()
    expect(createObjectUrl).not.toHaveBeenCalled()
  })
})

describe('downloadTranscript：纯本机下载（下载按钮走这条，不再上传一次）', () => {
  it('生成 text/plain 的 blob 并触发下载，返回文件名', () => {
    const filename = downloadTranscript('你好\n世界', {
      filename: '访谈',
      createObjectUrl,
      revokeObjectUrl,
    })
    expect(filename).toBe('访谈.txt')
    const blob = createObjectUrl.mock.calls[0][0] as Blob
    expect(blob.type).toBe('text/plain;charset=utf-8')
    expect(click).toHaveBeenCalledTimes(1)
  })

  it('下载用的 a 标签带上 href 与 download 文件名', () => {
    let captured: HTMLAnchorElement | null = null
    click.mockImplementation(function (this: HTMLAnchorElement) {
      captured = this
    })
    downloadTranscript('内容', { filename: '字幕稿', createObjectUrl, revokeObjectUrl })
    expect(captured).not.toBeNull()
    expect(captured!.getAttribute('href')).toBe('blob:transcript-1')
    expect(captured!.getAttribute('download')).toBe('字幕稿.txt')
  })

  it('对象 URL 延后一轮回收：立刻回收可能让下载被取消', () => {
    vi.useFakeTimers()
    downloadTranscript('内容', { createObjectUrl, revokeObjectUrl })
    expect(revokeObjectUrl).not.toHaveBeenCalled()
    vi.runAllTimers()
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:transcript-1')
  })

  it('空文本抛错，不生成空文件', () => {
    expect(() => downloadTranscript('   ', { createObjectUrl, revokeObjectUrl })).toThrow(
      /没有可保存的文字/,
    )
    expect(createObjectUrl).not.toHaveBeenCalled()
  })
})
