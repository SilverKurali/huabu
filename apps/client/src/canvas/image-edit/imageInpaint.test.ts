/**
 * 局部重绘合成测试。
 *
 * jsdom 没有 canvas，所以这里注入假的 2D 上下文，把「画了什么、按什么顺序画」逐条记下来断言。
 * 重点锁三件事：
 * 1. 合成顺序必须是 生成结果 → destination-in 叠蒙版 → destination-over 叠原图（顺序错了选区外像素就没了）；
 * 2. 尺寸不一致必须拒绝（绝不拉伸），且位图无论成败都要 close（finally 清理）；
 * 3. 全空蒙版要被识别出来（调用方据此不发请求，白花一次钱）。
 */
import { describe, expect, it, vi } from 'vitest'

import {
  INPAINT_GUIDE_COLOR,
  INPAINT_INSTRUCTION,
  INPAINT_MASK_COLOR,
  buildInpaintPrompt,
  checkInpaintSizes,
  composeInpaintBlob,
  composeMaskBlob,
  inpaintRequestSize,
  maskHasSelection,
  maskStrokeWidth,
  type BitmapLike,
  type InpaintDeps,
} from './imageInpaint'

/* ---------------------------------------------------------------- 假画布 */

interface FakeBitmap extends BitmapLike {
  tag: string
  closed: boolean
}

type RecordedOp =
  | { op: 'clearRect'; mode: string }
  | { op: 'drawImage'; tag: string; args: number[]; mode: string }
  | { op: 'mode'; value: string }
  | { op: 'stroke' }

interface HarnessOptions {
  /** 各 blob 对应的位图尺寸（键为标签 original / generated / mask） */
  sizes: Record<string, [number, number]>
  /** getImageData 返回的像素（默认全透明） */
  pixels?: (width: number, height: number) => number[]
  /** toBlob 给什么就回什么，给 null 表示编码失败 */
  toBlobResult?: Blob | null
  /** 有没有 2D 上下文 */
  hasContext?: boolean
  /** 让某个标签的位图解码失败 */
  failBitmapFor?: string
}

/**
 * 造一套 InpaintDeps + 记录器。
 *
 * 位图标签靠 blob 身份识别（original / generated / mask），这样 drawImage 记录下来的
 * 就是「画的是哪一张」，顺序断言才有意义。
 */
function makeHarness(
  blobs: { original: Blob; generated: Blob; mask: Blob },
  options: HarnessOptions,
) {
  const ops: RecordedOp[] = []
  const bitmaps: FakeBitmap[] = []
  const canvases: Array<{ width: number; height: number; toBlobType?: string }> = []
  const pngBlob = new Blob(['png'], { type: 'image/png' })
  let composite = 'source-over'

  const labelOf = (blob: Blob) => {
    if (blob === blobs.original) return 'original'
    if (blob === blobs.generated) return 'generated'
    if (blob === blobs.mask) return 'mask'
    return 'unknown'
  }

  const ctx = {
    strokeStyle: '',
    lineWidth: 0,
    lineCap: '',
    lineJoin: '',
    get globalCompositeOperation() {
      return composite
    },
    set globalCompositeOperation(value: string) {
      composite = value
      ops.push({ op: 'mode', value })
    },
    beginPath: () => undefined,
    moveTo: () => undefined,
    lineTo: () => undefined,
    stroke: () => {
      ops.push({ op: 'stroke' })
    },
    clearRect: (...args: number[]) => {
      ops.push({ op: 'clearRect', mode: composite })
      expect(args).toHaveLength(4)
    },
    drawImage: (source: unknown, ...args: number[]) => {
      ops.push({
        op: 'drawImage',
        tag: (source as FakeBitmap).tag,
        args,
        mode: composite,
      })
    },
    getImageData: (_x: number, _y: number, width: number, height: number) => ({
      data: options.pixels ? options.pixels(width, height) : new Array(width * height * 4).fill(0),
    }),
  }

  const deps: InpaintDeps = {
    createCanvas: () => {
      const canvas = {
        width: 0,
        height: 0,
        toBlobType: undefined as string | undefined,
        getContext: () => (options.hasContext === false ? null : ctx),
        toBlob: (callback: (blob: Blob | null) => void, type?: string) => {
          canvas.toBlobType = type
          callback(options.toBlobResult === undefined ? pngBlob : options.toBlobResult)
        },
      }
      canvases.push(canvas as unknown as { width: number; height: number; toBlobType?: string })
      return canvas as unknown as HTMLCanvasElement
    },
    createBitmap: async (blob: Blob) => {
      const tag = labelOf(blob)
      if (options.failBitmapFor === tag) throw new Error(`decode failed: ${tag}`)
      const [width, height] = options.sizes[tag] ?? [0, 0]
      const bitmap: FakeBitmap = {
        tag,
        width: width!,
        height: height!,
        closed: false,
        close() {
          bitmap.closed = true
        },
      }
      bitmaps.push(bitmap)
      return bitmap
    },
  }

  /** 用短串描述记录到的操作顺序，直接和期望数组比对 */
  const trace = () => ops.map((entry) => {
    if (entry.op === 'drawImage') return `draw:${entry.tag}`
    if (entry.op === 'mode') return `mode:${entry.value}`
    return entry.op
  })

  const bitmapOf = (tag: string) => bitmaps.find((bitmap) => bitmap.tag === tag)
  return { deps, ops, trace, bitmaps, bitmapOf, canvases, pngBlob }
}

const blob = (text: string) => new Blob([text], { type: 'image/png' })
const blobs = {
  original: blob('original'),
  generated: blob('generated'),
  mask: blob('mask'),
}

/* ---------------------------------------------------------------- 合成顺序 */

describe('composeInpaintBlob：合成顺序与合成模式', () => {
  it('生成结果整张铺底 → destination-in 裁蒙版 → destination-over 垫原图 → 复位 source-over', async () => {
    const harness = makeHarness(blobs, { sizes: { original: [800, 600], generated: [512, 512], mask: [800, 600] } })

    const result = await composeInpaintBlob(blobs.original, blobs.generated, blobs.mask, harness.deps)

    expect(result).toBe(harness.pngBlob)
    expect(harness.trace()).toEqual([
      'clearRect',
      'draw:generated',
      'mode:destination-in',
      'draw:mask',
      'mode:destination-over',
      'draw:original',
      'mode:source-over',
    ])
  })

  it('蒙版裁切用 destination-in、原图回填用 destination-over（两处模式不能互换）', async () => {
    const harness = makeHarness(blobs, { sizes: { original: [800, 600], generated: [800, 600], mask: [800, 600] } })
    await composeInpaintBlob(blobs.original, blobs.generated, blobs.mask, harness.deps)

    const draws = harness.ops.filter((entry): entry is Extract<RecordedOp, { op: 'drawImage' }> =>
      entry.op === 'drawImage')
    expect(draws.map((entry) => [entry.tag, entry.mode])).toEqual([
      ['generated', 'source-over'],
      ['mask', 'destination-in'],
      ['original', 'destination-over'],
    ])
  })

  it('生成结果按原图尺寸缩放绘制；蒙版与原图按 1:1 原位置绘制', async () => {
    const harness = makeHarness(blobs, { sizes: { original: [800, 600], generated: [512, 512], mask: [800, 600] } })
    await composeInpaintBlob(blobs.original, blobs.generated, blobs.mask, harness.deps)

    const draws = harness.ops.filter((entry): entry is Extract<RecordedOp, { op: 'drawImage' }> =>
      entry.op === 'drawImage')
    expect(draws[0]!.args).toEqual([0, 0, 800, 600])
    expect(draws[1]!.args).toEqual([0, 0])
    expect(draws[2]!.args).toEqual([0, 0])
  })

  it('画布尺寸取原图尺寸，导出 PNG', async () => {
    const harness = makeHarness(blobs, { sizes: { original: [800, 600], generated: [800, 600], mask: [800, 600] } })
    await composeInpaintBlob(blobs.original, blobs.generated, blobs.mask, harness.deps)

    expect(harness.canvases).toHaveLength(1)
    expect(harness.canvases[0]).toMatchObject({ width: 800, height: 600, toBlobType: 'image/png' })
  })

  it('清屏必须在第一次绘制之前（否则上一帧残留会混进结果）', async () => {
    const harness = makeHarness(blobs, { sizes: { original: [800, 600], generated: [800, 600], mask: [800, 600] } })
    await composeInpaintBlob(blobs.original, blobs.generated, blobs.mask, harness.deps)

    const trace = harness.trace()
    expect(trace.indexOf('clearRect')).toBe(0)
    expect(trace.indexOf('draw:generated')).toBe(1)
  })
})

/* ---------------------------------------------------------------- 三坑之尺寸 */

describe('composeInpaintBlob：蒙版尺寸不一致必须拒绝（绝不拉伸）', () => {
  it('蒙版与原图不同尺寸时抛错，且一句像素都没画', async () => {
    const harness = makeHarness(blobs, { sizes: { original: [800, 600], generated: [800, 600], mask: [1024, 1024] } })

    await expect(composeInpaintBlob(blobs.original, blobs.generated, blobs.mask, harness.deps))
      .rejects.toThrow('蒙版尺寸 1024×1024 与原图 800×600 不一致，已拒绝（不做拉伸）')

    expect(harness.ops.filter((entry) => entry.op === 'drawImage')).toHaveLength(0)
    expect(harness.canvases).toHaveLength(0)
  })

  it('只宽或只高不一致也要拒绝', async () => {
    const wide = makeHarness(blobs, { sizes: { original: [800, 600], generated: [800, 600], mask: [800, 601] } })
    await expect(composeInpaintBlob(blobs.original, blobs.generated, blobs.mask, wide.deps))
      .rejects.toThrow('不一致，已拒绝（不做拉伸）')
  })

  it('生成结果尺寸可以不同（上游按自己档位出图），只有蒙版必须一致', async () => {
    const harness = makeHarness(blobs, { sizes: { original: [800, 600], generated: [1024, 1024], mask: [800, 600] } })
    await expect(composeInpaintBlob(blobs.original, blobs.generated, blobs.mask, harness.deps))
      .resolves.toBeInstanceOf(Blob)
  })
})

/* ---------------------------------------------------------------- 三坑之清理 */

describe('composeInpaintBlob：finally 里必须释放位图', () => {
  it('成功路径三张位图都 close', async () => {
    const harness = makeHarness(blobs, { sizes: { original: [800, 600], generated: [800, 600], mask: [800, 600] } })
    await composeInpaintBlob(blobs.original, blobs.generated, blobs.mask, harness.deps)

    expect(harness.bitmaps).toHaveLength(3)
    expect(harness.bitmaps.every((bitmap) => bitmap.closed)).toBe(true)
  })

  it('尺寸拒绝的失败路径也要 close（否则大图一直占显存）', async () => {
    const harness = makeHarness(blobs, { sizes: { original: [800, 600], generated: [800, 600], mask: [10, 10] } })
    await expect(composeInpaintBlob(blobs.original, blobs.generated, blobs.mask, harness.deps)).rejects.toThrow()
    expect(harness.bitmaps.every((bitmap) => bitmap.closed)).toBe(true)
  })

  it('生成图解码失败时，已解码的原图仍要 close', async () => {
    const harness = makeHarness(blobs, {
      sizes: { original: [800, 600], generated: [800, 600], mask: [800, 600] },
      failBitmapFor: 'generated',
    })
    await expect(composeInpaintBlob(blobs.original, blobs.generated, blobs.mask, harness.deps))
      .rejects.toThrow('decode failed: generated')
    expect(harness.bitmapOf('original')?.closed).toBe(true)
  })

  it('导出失败（toBlob 给 null）时报「合成失败」，位图照样 close', async () => {
    const harness = makeHarness(blobs, {
      sizes: { original: [800, 600], generated: [800, 600], mask: [800, 600] },
      toBlobResult: null,
    })
    await expect(composeInpaintBlob(blobs.original, blobs.generated, blobs.mask, harness.deps))
      .rejects.toThrow('局部重绘合成失败')
    expect(harness.bitmaps.every((bitmap) => bitmap.closed)).toBe(true)
  })

  it('拿不到 2D 上下文时报「无法创建 2D 画布」，位图照样 close', async () => {
    const harness = makeHarness(blobs, {
      sizes: { original: [800, 600], generated: [800, 600], mask: [800, 600] },
      hasContext: false,
    })
    await expect(composeInpaintBlob(blobs.original, blobs.generated, blobs.mask, harness.deps))
      .rejects.toThrow('无法创建 2D 画布')
    expect(harness.bitmaps.every((bitmap) => bitmap.closed)).toBe(true)
  })
})

/* ---------------------------------------------------------------- 三坑之空蒙版 */

describe('composeMaskBlob：空蒙版识别', () => {
  const strokes = [[{ x: 1, y: 1 }, { x: 9, y: 9 }]]

  it('一笔都没涂 → empty=true（调用方据此不发请求）', async () => {
    const harness = makeHarness(blobs, { sizes: { original: [8, 8], generated: [8, 8], mask: [8, 8] } })
    const result = await composeMaskBlob({ width: 8, height: 8 }, [], 6, harness.deps)

    expect(result.empty).toBe(true)
    expect(result.blob).toBe(harness.pngBlob)
  })

  it('有涂抹像素 → empty=false', async () => {
    const harness = makeHarness(blobs, {
      sizes: { original: [8, 8], generated: [8, 8], mask: [8, 8] },
      pixels: (width, height) => {
        const data = new Array<number>(width * height * 4).fill(0)
        data[3] = 255
        return data
      },
    })
    const result = await composeMaskBlob({ width: 8, height: 8 }, strokes, 6, harness.deps)
    expect(result.empty).toBe(false)
  })

  it('画布按传入尺寸铺开，笔迹用蒙版色绘制', async () => {
    const harness = makeHarness(blobs, {
      sizes: { original: [40, 20], generated: [40, 20], mask: [40, 20] },
      pixels: (width, height) => {
        const data = new Array<number>(width * height * 4).fill(0)
        data[3] = 255
        return data
      },
    })
    await composeMaskBlob({ width: 40, height: 20 }, strokes, 8, harness.deps)

    expect(harness.canvases[0]).toMatchObject({ width: 40, height: 20, toBlobType: 'image/png' })
    expect(harness.trace()).toContain('stroke')
  })

  it('导出失败（toBlob 给 null）报「生成蒙版失败」', async () => {
    const harness = makeHarness(blobs, {
      sizes: { original: [8, 8], generated: [8, 8], mask: [8, 8] },
      toBlobResult: null,
    })
    await expect(composeMaskBlob({ width: 8, height: 8 }, strokes, 6, harness.deps))
      .rejects.toThrow('生成蒙版失败')
  })

  it('拿不到 2D 上下文时报「无法创建 2D 画布」', async () => {
    const harness = makeHarness(blobs, {
      sizes: { original: [8, 8], generated: [8, 8], mask: [8, 8] },
      hasContext: false,
    })
    await expect(composeMaskBlob({ width: 8, height: 8 }, strokes, 6, harness.deps))
      .rejects.toThrow('无法创建 2D 画布')
  })
})

describe('maskHasSelection：只认 alpha 通道', () => {
  it('空数组 → false', () => {
    expect(maskHasSelection([])).toBe(false)
  })

  it('全透明 → false', () => {
    expect(maskHasSelection(new Array(16).fill(0))).toBe(false)
  })

  it('RGB 有值但 alpha 为 0 → false（不能把底色当选区）', () => {
    const data = [255, 255, 255, 0, 255, 255, 255, 0]
    expect(maskHasSelection(data)).toBe(false)
  })

  it('任意一个像素 alpha>0 → true', () => {
    const data = new Array(16).fill(0)
    data[3 + 4 * 2] = 1
    expect(maskHasSelection(data)).toBe(true)
  })
})

describe('maskStrokeWidth：按短边比例，且不细过头发丝', () => {
  // 显式元组类型：否则每行会被推成 (number | 对象)[]，回调参数类型就不精确了
  const widthCases: Array<[{ width: number; height: number }, number]> = [
    [{ width: 1000, height: 800 }, 32],
    [{ width: 800, height: 1000 }, 32],
    [{ width: 100, height: 50 }, 6],
    [{ width: 40, height: 40 }, 6],
    [{ width: 2048, height: 1024 }, 41],
  ]

  it.each(widthCases)('短边取 %o → 笔宽 %i', (dimensions, expected) => {
    expect(maskStrokeWidth(dimensions)).toBe(expected)
  })

  it('尺寸非法时给 12 的兜底笔宽', () => {
    expect(maskStrokeWidth({ width: 0, height: 100 })).toBe(12)
    expect(maskStrokeWidth({ width: Number.NaN, height: 100 })).toBe(12)
  })

  it('比例可调', () => {
    expect(maskStrokeWidth({ width: 1000, height: 1000 }, 0.1)).toBe(100)
  })
})

/* ---------------------------------------------------------------- 尺寸校验 */

describe('checkInpaintSizes：三者必须完全一致', () => {
  const original = { width: 800, height: 600 }

  it('全一致 → ok', () => {
    expect(checkInpaintSizes(original, { width: 800, height: 600 }, { width: 800, height: 600 }))
      .toEqual({ ok: true })
  })

  it('蒙版不一致 → 拒绝，理由点名两边尺寸', () => {
    const result = checkInpaintSizes(original, { width: 1024, height: 1024 }, original)
    expect(result).toEqual({
      ok: false,
      reason: '蒙版尺寸 1024×1024 与原图 800×600 不一致，已拒绝（不做拉伸）',
    })
  })

  it('引导图不一致 → 拒绝（引导图和蒙版同一批笔迹，错位同样致命）', () => {
    const result = checkInpaintSizes(original, original, { width: 800, height: 601 })
    expect(result).toEqual({
      ok: false,
      reason: '引导图尺寸 800×601 与原图 800×600 不一致，已拒绝（不做拉伸）',
    })
  })

  it('交换宽高也算不一致', () => {
    const result = checkInpaintSizes(original, { width: 600, height: 800 }, original)
    expect(result.ok).toBe(false)
  })
})

/* ---------------------------------------------------------------- 提示词 */

describe('buildInpaintPrompt：固定说明永远在最前面', () => {
  it('把用户要求包在固定说明后面', () => {
    const prompt = buildInpaintPrompt('  把杯子换成蓝色  ')
    expect(prompt.startsWith(INPAINT_INSTRUCTION)).toBe(true)
    expect(prompt).toContain('重绘要求：\n把杯子换成蓝色')
  })

  it('已经带说明的提示词不重复嵌套', () => {
    const once = buildInpaintPrompt('把杯子换成蓝色')
    expect(buildInpaintPrompt(once)).toBe(once)
    expect(buildInpaintPrompt(once).match(/局部重绘/g)?.length).toBe(1)
  })

  it('说明本身点名「红色只指示选区，别画进结果」', () => {
    expect(INPAINT_INSTRUCTION).toContain('红色仅用于指示选区，不要把标注画进结果')
    expect(INPAINT_INSTRUCTION).toContain('保留原图的构图、尺寸比例和区域外内容')
  })

  it('标注色是纯红（提示词里说的就是这个红）', () => {
    expect(INPAINT_GUIDE_COLOR).toBe('#ff0000')
    expect(INPAINT_MASK_COLOR).not.toBe(INPAINT_GUIDE_COLOR)
  })
})

describe('inpaintRequestSize：沿用原图比例', () => {
  const sizeCases: Array<[{ width: number; height: number }, string]> = [
    [{ width: 1024, height: 576 }, '1024x576'],
    [{ width: 1280, height: 720 }, '1280x720'],
    [{ width: 1000, height: 700 }, '1000x704'],
    [{ width: 100, height: 100 }, '104x104'],
  ]

  it.each(sizeCases)('原图 %o → %s', (dimensions, expected) => {
    expect(inpaintRequestSize(dimensions)).toBe(expected)
  })

  it('尺寸非法时退回 1024x1024', () => {
    expect(inpaintRequestSize({ width: 0, height: 0 })).toBe('1024x1024')
    expect(inpaintRequestSize({ width: Number.NaN, height: 10 })).toBe('1024x1024')
    expect(inpaintRequestSize({ width: 10, height: -1 })).toBe('1024x1024')
  })
})

/* ---------------------------------------------------------------- 默认依赖 */

describe('不注入 deps 时走浏览器原生能力', () => {
  it('默认用 createImageBitmap + document.createElement', async () => {
    const bitmapOf = (width: number, height: number): FakeBitmap => ({
      tag: 'native',
      width,
      height,
      closed: false,
      close() {
        this.closed = true
      },
    })
    const decode = vi.fn(async () => bitmapOf(640, 480))
    vi.stubGlobal('createImageBitmap', decode)

    const stroke = vi.fn()
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({
        globalCompositeOperation: 'source-over',
        clearRect: () => undefined,
        drawImage: () => undefined,
        getImageData: () => ({ data: [] }),
        beginPath: () => undefined,
        moveTo: () => undefined,
        lineTo: () => undefined,
        stroke,
      }),
      toBlob: (callback: (blob: Blob | null) => void) => callback(new Blob(['x'], { type: 'image/png' })),
    }
    const rawCreateElement = document.createElement.bind(document)
    const createdTags: string[] = []
    document.createElement = ((tagName: string) => {
      createdTags.push(tagName)
      return tagName === 'canvas' ? (canvas as unknown as HTMLElement) : rawCreateElement(tagName)
    }) as typeof document.createElement

    try {
      const result = await composeInpaintBlob(blobs.original, blobs.generated, blobs.mask)
      expect(result).toBeInstanceOf(Blob)
      expect(decode).toHaveBeenCalledTimes(3)
      expect(createdTags).toContain('canvas')
    } finally {
      document.createElement = rawCreateElement as typeof document.createElement
      vi.unstubAllGlobals()
    }
  })
})
