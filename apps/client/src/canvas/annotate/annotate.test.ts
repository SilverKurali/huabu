import { describe, expect, it, vi } from 'vitest'

import { composeAnnotatedBlob, drawStroke, type StrokeContext } from './annotate'

function fakeStrokeContext() {
  const ctx = {
    strokeStyle: '',
    lineWidth: 0,
    lineCap: 'butt',
    lineJoin: 'miter',
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
  }
  return ctx
}

describe('drawStroke', () => {
  it('画一条折线 stroke（moveTo + 逐点 lineTo）', () => {
    const ctx = fakeStrokeContext()
    drawStroke(ctx as unknown as StrokeContext, [
      { x: 0, y: 0 },
      { x: 10, y: 10 },
      { x: 20, y: 0 },
    ], '#f00', 5)
    expect(ctx.strokeStyle).toBe('#f00')
    expect(ctx.lineWidth).toBe(5)
    expect(ctx.lineCap).toBe('round')
    expect(ctx.beginPath).toHaveBeenCalled()
    expect(ctx.moveTo).toHaveBeenCalledWith(0, 0)
    expect(ctx.lineTo).toHaveBeenCalledTimes(2)
    expect(ctx.stroke).toHaveBeenCalled()
  })

  it('空笔画不画', () => {
    const ctx = fakeStrokeContext()
    drawStroke(ctx as unknown as StrokeContext, [], '#f00', 5)
    expect(ctx.stroke).not.toHaveBeenCalled()
  })
})

describe('composeAnnotatedBlob', () => {
  it('画原图 + 每笔 stroke，输出 PNG', async () => {
    const ctx2d = {
      ...fakeStrokeContext(),
      drawImage: vi.fn(),
    }
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ctx2d,
      toBlob: (cb: BlobCallback) => cb(new Blob(['x'], { type: 'image/png' })),
    } as unknown as HTMLCanvasElement

    const out = await composeAnnotatedBlob(
      new Blob(['x'], { type: 'image/png' }),
      [[{ x: 0, y: 0 }, { x: 5, y: 5 }]],
      '#f00',
      3,
      {
        createBitmap: async () => ({ width: 100, height: 200, close: vi.fn() }),
        createCanvas: () => canvas,
      },
    )
    expect(canvas.width).toBe(100)
    expect(canvas.height).toBe(200)
    expect(ctx2d.drawImage).toHaveBeenCalled()
    expect(ctx2d.stroke).toHaveBeenCalled()
    expect(out.type).toBe('image/png')
  })
})
