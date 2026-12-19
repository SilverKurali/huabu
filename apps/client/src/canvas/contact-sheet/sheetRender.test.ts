import { describe, expect, it, vi } from 'vitest'

import { CELL_EDGE, planSheet, type SheetSource } from './sheetLayout'
import { renderSheet, sheetToPngBlob } from './sheetRender'

/**
 * jsdom 没有 canvas 实现，所以这里用一个**记录调用的假 canvas**：
 * 断言的是"到底把源图的哪一块画到了输出的哪里"，那正是拼合的全部正确性所在。
 * 不安装 `canvas` 包（禁止新增依赖）。
 */

interface DrawCall {
  image: unknown
  args: number[]
}

function fakeCanvas(record: { fills: Array<[number, number, number, number, string]>; draws: DrawCall[] }) {
  return (): HTMLCanvasElement => {
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({
        set fillStyle(value: string) { record.fills.push([-1, -1, -1, -1, value]) },
        fillRect: (x: number, y: number, w: number, h: number) => record.fills.push([x, y, w, h, '']),
        drawImage: (image: unknown, ...args: number[]) => record.draws.push({ image, args }),
      }),
      toBlob: (callback: BlobCallback, type?: string) => {
        record.fills.push([-2, -2, -2, -2, type ?? ''])
        callback(new Blob(['x'], { type: type ?? 'image/png' }))
      },
    }
    return canvas as unknown as HTMLCanvasElement
  }
}

const source = (id: string, width = 1000, height = 1000): SheetSource => ({
  id,
  title: id,
  width,
  height,
})

const image = (label: string) => ({ label }) as unknown as CanvasImageSource

const emptyRecord = () => ({
  fills: [] as Array<[number, number, number, number, string]>,
  draws: [] as DrawCall[],
})

describe('renderSheet：画布尺寸与底色', () => {
  it('按版式设定输出尺寸，并先铺满底色', () => {
    const record = emptyRecord()
    const planned = planSheet([source('a'), source('b')], { columns: 2, gap: 8, fit: 'cover' })
    expect(planned.ok).toBe(true)
    if (!planned.ok) return

    const rendered = renderSheet(planned.layout, [image('a'), image('b')], '#1a1a1a', {
      createCanvas: fakeCanvas(record),
    })

    expect(rendered.width).toBe(planned.layout.width)
    expect(rendered.height).toBe(planned.layout.height)
    // 底色是一次整块 fillRect，参数就是整张画布
    expect(record.fills).toContainEqual([0, 0, planned.layout.width, planned.layout.height, ''])
    expect(record.fills.some((entry) => entry[4] === '#1a1a1a')).toBe(true)
  })

  it('2 列 4 张无间距时是 1024×1024', () => {
    const record = emptyRecord()
    const planned = planSheet(
      [source('a'), source('b'), source('c'), source('d')],
      { columns: 2, gap: 0, fit: 'cover' },
    )
    if (!planned.ok) throw new Error('版式应当成立')
    const rendered = renderSheet(planned.layout, [image('a'), image('b'), image('c'), image('d')], '#000', {
      createCanvas: fakeCanvas(record),
    })
    expect([rendered.width, rendered.height]).toEqual([CELL_EDGE * 2, CELL_EDGE * 2])
  })
})

describe('renderSheet：每格画的是源图的哪一块', () => {
  it('cover：9 参数 drawImage，源矩形 = 居中裁剩的那块', () => {
    const record = emptyRecord()
    const planned = planSheet([source('wide', 2000, 1000), source('b')], {
      columns: 2,
      gap: 0,
      fit: 'cover',
    })
    if (!planned.ok) throw new Error('版式应当成立')
    renderSheet(planned.layout, [image('wide'), image('b')], '#000', {
      createCanvas: fakeCanvas(record),
    })

    const first = record.draws[0]
    // sx, sy, sw, sh, dx, dy, dw, dh
    expect(first.args).toEqual([500, 0, 1000, 1000, 0, 0, CELL_EDGE, CELL_EDGE])
  })

  it('contain：源矩形是全图，目标矩形按缩放后居中', () => {
    const record = emptyRecord()
    const planned = planSheet([source('big', 2048, 1024), source('b')], {
      columns: 2,
      gap: 0,
      fit: 'contain',
    })
    if (!planned.ok) throw new Error('版式应当成立')
    renderSheet(planned.layout, [image('big'), image('b')], '#000', {
      createCanvas: fakeCanvas(record),
    })

    // 全图 2048×1024 → 512×256，纵向居中 128
    expect(record.draws[0].args).toEqual([0, 0, 2048, 1024, 0, 128, 512, 256])
  })

  it('每个格子取的是自己那张图，不是别人的', () => {
    const record = emptyRecord()
    const planned = planSheet([source('a'), source('b'), source('c')], {
      columns: 2,
      gap: 0,
      fit: 'cover',
    })
    if (!planned.ok) throw new Error('版式应当成立')
    const first = image('a')
    const second = image('b')
    const third = image('c')
    renderSheet(planned.layout, [first, second, third], '#000', { createCanvas: fakeCanvas(record) })

    expect(record.draws.map((call) => call.image)).toEqual([first, second, third])
    // 第三张落在第二行第一列
    expect(record.draws[2].args.slice(4, 6)).toEqual([0, CELL_EDGE])
  })

  it('缺图时抛中文错误，不画一张位置错乱的图', () => {
    const record = emptyRecord()
    const planned = planSheet([source('a'), source('b')], { columns: 2, gap: 0, fit: 'cover' })
    if (!planned.ok) throw new Error('版式应当成立')
    expect(() =>
      renderSheet(planned.layout, [image('a')], '#000', { createCanvas: fakeCanvas(record) }),
    ).toThrow(/第 2 张图/)
  })

  it('拿不到 2D 上下文时如实报错', () => {
    const canvas = { width: 0, height: 0, getContext: () => null } as unknown as HTMLCanvasElement
    const planned = planSheet([source('a'), source('b')], { columns: 2, gap: 0, fit: 'cover' })
    if (!planned.ok) throw new Error('版式应当成立')
    expect(() =>
      renderSheet(planned.layout, [image('a'), image('b')], '#000', { createCanvas: () => canvas }),
    ).toThrow(/2D 画布/)
  })
})

describe('sheetToPngBlob', () => {
  it('用 image/png 编码并返回 Blob', async () => {
    const record = emptyRecord()
    const canvas = fakeCanvas(record)()
    const blob = await sheetToPngBlob(canvas)
    expect(blob.type).toBe('image/png')
    expect(record.fills.some((entry) => entry[4] === 'image/png')).toBe(true)
  })

  it('toBlob 给 null 时 reject 中文错误，不伪造空图', async () => {
    const canvas = { toBlob: (cb: BlobCallback) => cb(null) } as unknown as HTMLCanvasElement
    await expect(sheetToPngBlob(canvas)).rejects.toThrow(/编码失败/)
  })

  it('reject 的是 Error 而不是字符串（上层好统一处理）', async () => {
    const canvas = { toBlob: (cb: BlobCallback) => cb(null) } as unknown as HTMLCanvasElement
    const error = await sheetToPngBlob(canvas).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(Error)
  })
})

describe('renderSheet：不改入参', () => {
  it('版式对象与源图数组在渲染后保持原样', () => {
    const record = emptyRecord()
    const planned = planSheet([source('a'), source('b')], { columns: 2, gap: 8, fit: 'cover' })
    if (!planned.ok) throw new Error('版式应当成立')
    const snapshot = JSON.stringify(planned.layout)
    const images = Object.freeze([image('a'), image('b')])

    renderSheet(planned.layout, images, '#000', { createCanvas: fakeCanvas(record) })

    expect(JSON.stringify(planned.layout)).toBe(snapshot)
    expect(images).toHaveLength(2)
  })

  it('drawImage 调用次数等于格子数（不多画也不漏画）', () => {
    const record = emptyRecord()
    const planned = planSheet(
      [source('a'), source('b'), source('c'), source('d'), source('e')],
      { columns: 3, gap: 16, fit: 'contain' },
    )
    if (!planned.ok) throw new Error('版式应当成立')
    renderSheet(
      planned.layout,
      [image('a'), image('b'), image('c'), image('d'), image('e')],
      '#fff',
      { createCanvas: fakeCanvas(record) },
    )
    expect(vi.mocked(record.draws.length)).toBe(5)
  })
})
