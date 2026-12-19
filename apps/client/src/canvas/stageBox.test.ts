import { describe, expect, it } from 'vitest'

import { fitViewport, overlayRect, pointToNatural } from './stageBox'

/**
 * 舞台换算的算术契约（走查 §0 的 L-3）。
 *
 * 竖图 688×1223 与横图 1223×688 两个方向都要测：原来只有"横图还行"，
 * 竖图因为 `max-height` 先撞顶，舞台盒子的宽高比和图片根本不是一回事，
 * 指针分母就跟着错——用户在涂抹时看到笔画从舞台左上角甩出去。
 */

const CAP = 400

describe('fitViewport：等比装入，只缩不放', () => {
  it('竖图 688×1223 装进 688×400 的框 → 225.02×400（受高度限制）', () => {
    expect(fitViewport({ width: 688, height: 1223 }, { width: 688, height: CAP }, CAP)).toEqual({
      width: 225.02,
      height: 400,
    })
  })

  it('横图 1223×688 装进同一个框 → 688×387.04（受宽度限制）', () => {
    expect(fitViewport({ width: 1223, height: 688 }, { width: 688, height: CAP }, CAP)).toEqual({
      width: 688,
      height: 387.04,
    })
  })

  it('正方形 1024×1024 装进 688×300 的框 → 300×300（高度先撞顶）', () => {
    expect(fitViewport({ width: 1024, height: 1024 }, { width: 688, height: 300 }, 300)).toEqual({
      width: 300,
      height: 300,
    })
  })

  it('小图不放大：200×100 装进 688×400 → 原尺寸', () => {
    expect(fitViewport({ width: 200, height: 100 }, { width: 688, height: 400 }, 400)).toEqual({
      width: 200,
      height: 100,
    })
  })

  it('box.height 比 cap 小时以 box.height 为准', () => {
    expect(fitViewport({ width: 1024, height: 1024 }, { width: 688, height: 300 }, 400)).toEqual({
      width: 300,
      height: 300,
    })
  })

  it('任一入参非法 → {0,0}（调用方退回 CSS 兜底）', () => {
    expect(fitViewport({ width: 0, height: 100 }, { width: 688, height: 400 }, 400)).toEqual({ width: 0, height: 0 })
    expect(fitViewport({ width: 100, height: 100 }, { width: 0, height: 400 }, 400)).toEqual({ width: 0, height: 0 })
    expect(fitViewport({ width: Number.NaN, height: 100 }, { width: 688, height: 400 }, 400)).toEqual({ width: 0, height: 0 })
    expect(fitViewport({ width: 100, height: 100 }, { width: 688, height: 400 }, 0)).toEqual({ width: 0, height: 0 })
  })
})

describe('overlayRect：舞台盒子 === 图片盒子时偏移恒为 0', () => {
  it('竖图：舞台就是 fit 盒子 → 0,0,225.02,400（这条不变量是 1:1 的全部依据）', () => {
    const fit = { width: 225.02, height: 400 }
    expect(overlayRect({ width: 225.02, height: 400 }, fit)).toEqual({
      left: 0,
      top: 0,
      width: 225.02,
      height: 400,
    })
    expect(overlayRect({ width: 225.02, height: 400 }, fit).left).toBe(0)
  })

  it('舞台比图片宽时居中（这条只在兜底路径下用到）', () => {
    expect(overlayRect({ width: 688, height: 400 }, { width: 225.02, height: 400 })).toEqual({
      left: 231.49,
      top: 0,
      width: 225.02,
      height: 400,
    })
  })

  it('舞台比图片窄时不产生负偏移', () => {
    expect(overlayRect({ width: 100, height: 400 }, { width: 225.02, height: 400 }).left).toBe(0)
  })
})

describe('pointToNatural：指针 → 原图坐标（两轴同一比例）', () => {
  const portrait = { natural: { width: 688, height: 1223 }, box: { width: 225.02, height: 400 } }
  const landscape = { natural: { width: 1223, height: 688 }, box: { width: 688, height: 387.04 } }

  it('竖图：右下角 → (688, 1223)', () => {
    expect(pointToNatural({ x: 225.02, y: 400 }, portrait.box, portrait.natural)).toEqual({ x: 688, y: 1223 })
  })

  it('竖图：中心 → (344, 611.5)', () => {
    expect(pointToNatural({ x: 112.51, y: 200 }, portrait.box, portrait.natural)).toEqual({ x: 344, y: 611.5 })
  })

  it('横图：右下角 → (1223, 688)，中心 → (611.5, 344)', () => {
    expect(pointToNatural({ x: 688, y: 387.04 }, landscape.box, landscape.natural)).toEqual({ x: 1223, y: 688 })
    expect(pointToNatural({ x: 344, y: 193.52 }, landscape.box, landscape.natural)).toEqual({ x: 611.5, y: 344 })
  })

  it('左上角 → (0, 0)', () => {
    expect(pointToNatural({ x: 0, y: 0 }, portrait.box, portrait.natural)).toEqual({ x: 0, y: 0 })
  })

  it('拖到盒子外时夹在原图范围内', () => {
    expect(pointToNatural({ x: -50, y: -50 }, portrait.box, portrait.natural)).toEqual({ x: 0, y: 0 })
    expect(pointToNatural({ x: 100000, y: 100000 }, portrait.box, portrait.natural)).toEqual({ x: 688, y: 1223 })
  })

  it('盒子尺寸为 0（布局未就绪）→ 0,0 而不是 NaN', () => {
    expect(pointToNatural({ x: 10, y: 10 }, { width: 0, height: 0 }, portrait.natural)).toEqual({ x: 0, y: 0 })
  })
})

describe('裁剪的指针路径：从 fit 盒子换算出的归一化选区乘回原图', () => {
  it('竖图：框选 fit 盒子的 25%–75% → 原图 172,305.75 到 516,917.25', () => {
    const natural = { width: 688, height: 1223 }
    const box = { width: 225.02, height: 400 }
    const toFraction = (px: number, py: number) => {
      const point = pointToNatural({ x: px, y: py }, box, natural)
      return { x: point.x / natural.width, y: point.y / natural.height }
    }

    const start = toFraction(box.width * 0.25, box.height * 0.25)
    const end = toFraction(box.width * 0.75, box.height * 0.75)
    expect(start).toEqual({ x: 0.25, y: 0.25 })
    expect(end).toEqual({ x: 0.75, y: 0.75 })

    const px = {
      x: start.x * natural.width,
      y: start.y * natural.height,
      w: (end.x - start.x) * natural.width,
      h: (end.y - start.y) * natural.height,
    }
    expect(px.x).toBeCloseTo(172, 6)
    expect(px.y).toBeCloseTo(305.75, 6)
    expect(px.w).toBeCloseTo(344, 6)
    expect(px.h).toBeCloseTo(611.5, 6)
  })
})
