/**
 * 全景构建器测试。
 *
 * 锁三件事：
 * 1. 球面必须严格 2:1、柱面必须严格 4:1（尺寸与 ratio 自洽，不能只写文案）；
 * 2. 视角铺法：4 列 / 柱面 12 张铺 12 列 / 球面 12 张 = 4 列 × 3 行（俯仰 45° / 0° / -45°）；
 * 3. 提示词禁止项（分格、网格、边框、接缝、文字、水印、鱼眼、little-planet）。
 */
import { describe, expect, it } from 'vitest'

import {
  PANORAMA_MODES,
  buildPanoramaPrompt,
  describePanorama,
  getPanoramaViews,
  panoramaModeInfo,
} from './imagePanorama'

describe('全景模式表（严格画幅）', () => {
  it('只有球面 / 柱面两个模式', () => {
    expect(PANORAMA_MODES.map((mode) => mode.id)).toEqual(['sphere', 'cylinder'])
  })

  it('球面 2:1、柱面 4:1，且尺寸真的符合该比例', () => {
    const ratioOf = (size: string) => {
      const [width, height] = size.split('x').map(Number)
      return width! / height!
    }
    for (const mode of PANORAMA_MODES) {
      expect(mode.ratio).toBe(mode.id === 'sphere' ? '2:1' : '4:1')
      expect(ratioOf(mode.size)).toBe(mode.id === 'sphere' ? 2 : 4)
      expect(mode.label.trim()).not.toBe('')
      expect(mode.hint.trim()).not.toBe('')
    }
  })

  it('未知模式按球面兜底', () => {
    expect(panoramaModeInfo('sphere').id).toBe('sphere')
    expect(panoramaModeInfo('cylinder').id).toBe('cylinder')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(panoramaModeInfo('dome' as any).id).toBe('sphere')
  })
})

describe('视角铺法 getPanoramaViews', () => {
  it('数量与请求一致', () => {
    expect(getPanoramaViews('sphere', 1)).toHaveLength(1)
    expect(getPanoramaViews('sphere', 4)).toHaveLength(4)
    expect(getPanoramaViews('sphere', 12)).toHaveLength(12)
  })

  it('单张不分列，直接用起始 yaw/pitch', () => {
    expect(getPanoramaViews('sphere', 1)).toEqual([{ yaw: 0, pitch: 0, label: '0° / 0°' }])
    expect(getPanoramaViews('cylinder', 1, 90)).toEqual([{ yaw: 90, pitch: 0, label: '90° / 0°' }])
  })

  it('4 张铺 4 列，每列 90°', () => {
    expect(getPanoramaViews('sphere', 4).map((view) => view.yaw)).toEqual([0, 90, 180, 270])
  })

  it('球面 12 张 = 4 列 × 3 行，俯仰 45° / 0° / -45°', () => {
    const views = getPanoramaViews('sphere', 12)
    expect(views.map((view) => view.yaw)).toEqual([
      0, 90, 180, 270, 0, 90, 180, 270, 0, 90, 180, 270,
    ])
    expect(views.map((view) => view.pitch)).toEqual([
      45, 45, 45, 45, 0, 0, 0, 0, -45, -45, -45, -45,
    ])
  })

  it('柱面 12 张铺 12 列（每列 30°），俯仰统一用传入值', () => {
    const views = getPanoramaViews('cylinder', 12, 0, 10)
    expect(views.map((view) => view.yaw)).toEqual([
      0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330,
    ])
    expect(views.every((view) => view.pitch === 10)).toBe(true)
  })

  it('柱面 4 张仍是 4 列（不是 12 列铺法）', () => {
    expect(getPanoramaViews('cylinder', 4).map((view) => view.yaw)).toEqual([0, 90, 180, 270])
  })

  it('起始 yaw 平移整组视角，并归一到 [0, 360)', () => {
    expect(getPanoramaViews('sphere', 4, 30).map((view) => view.yaw)).toEqual([30, 120, 210, 300])
    expect(getPanoramaViews('sphere', 4, 350).map((view) => view.yaw)).toEqual([350, 80, 170, 260])
    expect(getPanoramaViews('sphere', 4, -90).map((view) => view.yaw)).toEqual([270, 0, 90, 180])
    expect(getPanoramaViews('sphere', 4, 720).map((view) => view.yaw)).toEqual([0, 90, 180, 270])
  })

  it('yaw 非有限数按 0 处理', () => {
    expect(getPanoramaViews('sphere', 4, Number.NaN).map((view) => view.yaw)).toEqual([0, 90, 180, 270])
    expect(getPanoramaViews('sphere', 4, Number.POSITIVE_INFINITY)[0]!.yaw).toBe(0)
  })

  it('俯仰夹到 ±85（留 5° 余量，避免退化成一点）', () => {
    expect(getPanoramaViews('sphere', 4, 0, 120)[0]!.pitch).toBe(85)
    expect(getPanoramaViews('sphere', 4, 0, -120)[0]!.pitch).toBe(-85)
    expect(getPanoramaViews('sphere', 4, 0, Number.NaN)[0]!.pitch).toBe(0)
  })

  it('标签是中文 UI 用的短串，正俯仰带 + 号', () => {
    expect(getPanoramaViews('sphere', 12)[0]!.label).toBe('0° / +45°')
    expect(getPanoramaViews('sphere', 12)[8]!.label).toBe('0° / -45°')
    expect(getPanoramaViews('sphere', 4, 45, -20)[0]!.label).toBe('45° / -20°')
  })
})

describe('提示词 buildPanoramaPrompt', () => {
  const sphere = buildPanoramaPrompt('sphere')
  const cylinder = buildPanoramaPrompt('cylinder')

  it('球面：720° 等距柱状 + 严格 2:1 + 天顶天底 + 地平线居中', () => {
    expect(sphere).toContain('720-degree full spherical panorama')
    expect(sphere).toContain('equirectangular image')
    expect(sphere).toContain('strict 2:1 aspect ratio')
    expect(sphere).toContain('360 degrees of longitude and 180 degrees of latitude')
    expect(sphere).toContain('complete zenith and nadir')
    expect(sphere).toContain('horizon vertically centered')
    expect(sphere).toContain('inside of a sphere')
    expect(sphere).not.toContain('4:1')
    expect(sphere).not.toContain('cylindrical')
  })

  it('柱面：360° + 严格 4:1 + 明确的柱面内壁，且不承诺天顶天底', () => {
    expect(cylinder).toContain('360-degree cylindrical panorama')
    expect(cylinder).toContain('strict 4:1 aspect ratio')
    expect(cylinder).toContain('inside of a cylinder')
    expect(cylinder).not.toContain('2:1')
    expect(cylinder).not.toContain('zenith')
  })

  it('两种模式都要求左右边缘无缝、且是一张连续的纹理', () => {
    for (const prompt of [sphere, cylinder]) {
      expect(prompt).toContain('The left and right edges must join seamlessly')
      expect(prompt).toContain('single stationary camera position')
      expect(prompt).toContain('map onto the inside of a')
    }
  })

  it('禁止项齐全：分格/网格/边框/接缝/文字/水印/相机/界面控件 + 鱼眼与 little-planet', () => {
    for (const prompt of [sphere, cylinder]) {
      expect(prompt).toContain(
        'without panels, grids, borders, seams, labels, text, watermarks, cameras or interface controls',
      )
      expect(prompt).toContain('little-planet view')
      expect(prompt).toContain('fisheye view')
      expect(prompt).toContain('a picture of a panorama viewer')
    }
  })

  it('不使用 Toonflow 的 {{ref 1}} 占位符语法', () => {
    expect(sphere).not.toContain('{{')
    expect(cylinder).not.toContain('{{')
  })

  it('三段结构（环境重建 / 画幅投影 / 禁止项）', () => {
    expect(sphere.split('\n')).toHaveLength(3)
    expect(cylinder.split('\n')).toHaveLength(3)
    expect(sphere.split('\n')[0]).toContain('Use the reference image to reconstruct and extend')
  })
})

describe('中文摘要', () => {
  it('模式名 + 严格比例 + 覆盖视角数', () => {
    expect(describePanorama('sphere', 12)).toBe('球面 720° · 严格 2:1 · 覆盖 12 个视角')
    expect(describePanorama('cylinder', 4)).toBe('柱面 360° · 严格 4:1 · 覆盖 4 个视角')
  })
})
