import { describe, expect, it, vi } from 'vitest'

import { cropImageBlob, transformImageBlob } from './transformImage'

function fakeBitmap(width: number, height: number) {
  return { width, height, close: vi.fn() }
}

function fakeCanvas() {
  const calls: { drawImage?: unknown[]; scale?: unknown[]; rotate?: unknown[] } = {}
  const canvas = {
    width: 0,
    height: 0,
    getContext: (kind: string) => (kind === '2d'
      ? {
          translate: vi.fn(),
          rotate: (...a: unknown[]) => { calls.rotate = a },
          scale: (...a: unknown[]) => { calls.scale = a },
          drawImage: (...a: unknown[]) => { calls.drawImage = a },
        }
      : null),
    toBlob: (callback: BlobCallback) => callback(new Blob(['x'], { type: 'image/png' })),
  }
  return { canvas: canvas as unknown as HTMLCanvasElement, calls }
}

const blob = new Blob(['x'], { type: 'image/png' })

describe('图片本地变换', () => {
  it('旋转 90° 宽高互换，drawImage 按原尺寸', async () => {
    const { canvas, calls } = fakeCanvas()
    const out = await transformImageBlob(blob, { op: 'rotate', angle: 90 }, {
      createBitmap: async () => fakeBitmap(100, 200),
      createCanvas: () => canvas,
    })
    expect(canvas.width).toBe(200)
    expect(canvas.height).toBe(100)
    expect(calls.rotate?.[0]).toBeCloseTo(Math.PI / 2)
    expect(out.type).toBe('image/png')
  })

  it('旋转 180° 宽高不变', async () => {
    const { canvas } = fakeCanvas()
    await transformImageBlob(blob, { op: 'rotate', angle: 180 }, {
      createBitmap: async () => fakeBitmap(100, 200),
      createCanvas: () => canvas,
    })
    expect(canvas.width).toBe(100)
    expect(canvas.height).toBe(200)
  })

  it('水平镜像调用 scale(-1, 1)', async () => {
    const { canvas, calls } = fakeCanvas()
    await transformImageBlob(blob, { op: 'mirror', direction: 'h' }, {
      createBitmap: async () => fakeBitmap(100, 200),
      createCanvas: () => canvas,
    })
    expect(calls.scale?.[0]).toBe(-1)
    expect(calls.scale?.[1]).toBe(1)
  })

  it('toBlob 返回 null 时报错', async () => {
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ translate: vi.fn(), rotate: vi.fn(), scale: vi.fn(), drawImage: vi.fn() }),
      toBlob: (callback: BlobCallback) => callback(null),
    } as unknown as HTMLCanvasElement
    await expect(transformImageBlob(blob, { op: 'mirror', direction: 'v' }, {
      createBitmap: async () => fakeBitmap(10, 10),
      createCanvas: () => canvas,
    })).rejects.toThrow('图片处理失败')
  })
})

describe('图片裁剪', () => {
  it('裁剪矩形：canvas 尺寸 = 选区，drawImage 传源矩形', async () => {
    const { canvas, calls } = fakeCanvas()
    const out = await cropImageBlob(blob, { x: 10, y: 20, w: 30, h: 40 }, {
      createBitmap: async () => fakeBitmap(100, 200),
      createCanvas: () => canvas,
    })
    expect(canvas.width).toBe(30)
    expect(canvas.height).toBe(40)
    // drawImage(bitmap, sx, sy, sw, sh, dx, dy, dw, dh)
    expect(calls.drawImage?.[1]).toBe(10)
    expect(calls.drawImage?.[2]).toBe(20)
    expect(calls.drawImage?.[3]).toBe(30)
    expect(calls.drawImage?.[4]).toBe(40)
    expect(out.type).toBe('image/png')
  })

  it('选区越界被 clamp 到图片范围', async () => {
    const { canvas } = fakeCanvas()
    await cropImageBlob(blob, { x: 80, y: 0, w: 50, h: 10 }, {
      createBitmap: async () => fakeBitmap(100, 200),
      createCanvas: () => canvas,
    })
    // w 被 clamp 到 100 - 80 = 20
    expect(canvas.width).toBe(20)
    expect(canvas.height).toBe(10)
  })
})
