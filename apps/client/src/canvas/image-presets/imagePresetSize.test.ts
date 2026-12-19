/**
 * 生成尺寸测试。
 *
 * 尺寸是「能不能用」的硬门槛，所以这里断言到具体字符串：
 * - 换机位 / 换光必须沿用原图比例（不能偷偷改成方图）；
 * - 边长 8 对齐、夹在 [256, 2048]；
 * - 宽高非法时给一个能跑的安全默认值。
 */
import { describe, expect, it } from 'vitest'

import {
  MAX_EDGE,
  MIN_EDGE,
  PRESET_LONG_EDGE,
  snap8,
  sourceAspectSize,
} from './imagePresetSize'

const parse = (size: string) => {
  const [width, height] = size.split('x').map(Number)
  return { width: width!, height: height! }
}

describe('常量', () => {
  it('长边 1024，边长夹取区间 [256, 2048]', () => {
    expect(PRESET_LONG_EDGE).toBe(1024)
    expect(MIN_EDGE).toBe(256)
    expect(MAX_EDGE).toBe(2048)
    expect(MIN_EDGE % 8).toBe(0)
    expect(MAX_EDGE % 8).toBe(0)
    expect(PRESET_LONG_EDGE % 8).toBe(0)
  })
})

describe('snap8：取 8 的倍数，且至少 8', () => {
  it.each([
    [0, 8],
    [-100, 8],
    [1, 8],
    [4, 8],
    [5, 8],
    [8, 8],
    [12, 16],
    [13, 16],
    [100, 104],
    [1024, 1024],
    [1026, 1024],
    [1030, 1032],
  ])('%i → %i', (input, expected) => {
    expect(snap8(input)).toBe(expected)
  })
})

describe('sourceAspectSize：沿用原图比例', () => {
  it('横图 16:9 → 1024x576', () => {
    expect(sourceAspectSize(1920, 1080)).toBe('1024x576')
  })

  it('竖图 9:16 → 576x1024', () => {
    expect(sourceAspectSize(1080, 1920)).toBe('576x1024')
  })

  it('方图 → 1024x1024', () => {
    expect(sourceAspectSize(1000, 1000)).toBe('1024x1024')
  })

  it('4:3 → 1024x768', () => {
    expect(sourceAspectSize(4000, 3000)).toBe('1024x768')
  })

  it('3:2 → 1024x680（短边仍 8 对齐）', () => {
    expect(sourceAspectSize(3000, 2000)).toBe('1024x680')
  })

  it('极端横条：短边被抬到下限 256，不会给出 8px 高的废图', () => {
    expect(sourceAspectSize(10000, 100)).toBe('1024x256')
  })

  it('极端竖条：短边同样抬到下限 256', () => {
    expect(sourceAspectSize(100, 10000)).toBe('256x1024')
  })
})

describe('宽高非法时的兜底', () => {
  it.each([
    [0, 100],
    [100, 0],
    [-5, 100],
    [Number.NaN, 100],
    [100, Number.NaN],
    [Number.POSITIVE_INFINITY, 100],
  ])('宽 %s / 高 %s → 1024x1024', (width, height) => {
    expect(sourceAspectSize(width, height)).toBe('1024x1024')
  })

  it('长边参数一起兜底（非法宽高 + 自定义长边时用该长边做方图）', () => {
    expect(sourceAspectSize(0, 0, 512)).toBe('512x512')
  })
})

describe('长边参数', () => {
  it('可传更大长边，仍受 2048 上限约束', () => {
    expect(sourceAspectSize(1920, 1080, 2048)).toBe('2048x1152')
    expect(sourceAspectSize(1920, 1080, 4096)).toBe('2048x1152')
  })

  it('过小的长边被抬到 256（短边同时被抬，可能变成方图）', () => {
    expect(sourceAspectSize(1920, 1080, 100)).toBe('256x256')
  })

  it('长边本身不是 8 的倍数时先对齐', () => {
    expect(sourceAspectSize(1000, 1000, 1000)).toBe('1000x1000')
  })
})

describe('输出永远满足上游约束', () => {
  const cases: Array<[number, number]> = [
    [1920, 1080], [1080, 1920], [640, 480], [480, 640], [8000, 1000],
    [1000, 8000], [333, 777], [1, 1], [12, 4000], [4000, 12],
  ]

  it.each(cases)('%i×%i 输出边长 8 对齐且在 [256, 2048]', (width, height) => {
    const { width: outWidth, height: outHeight } = parse(sourceAspectSize(width, height))
    for (const edge of [outWidth, outHeight]) {
      expect(edge % 8).toBe(0)
      expect(edge).toBeGreaterThanOrEqual(MIN_EDGE)
      expect(edge).toBeLessThanOrEqual(MAX_EDGE)
    }
  })

  it('输出格式恒为「宽x高」，两个正整数', () => {
    for (const [width, height] of cases) {
      expect(sourceAspectSize(width, height)).toMatch(/^\d+x\d+$/)
    }
  })

  it('长边确实落在 1024（未被夹取扭曲时）', () => {
    const { width: outWidth, height: outHeight } = parse(sourceAspectSize(1920, 1080))
    expect(Math.max(outWidth, outHeight)).toBe(1024)
  })
})
