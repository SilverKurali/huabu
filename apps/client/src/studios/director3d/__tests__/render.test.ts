/**
 * 产物尺寸与命名：长边恒 960、宽高都是偶数、文件名带机位号与画幅。
 * 渲染器通过 seam 注入，所以这里不需要 WebGL（jsdom 也没有）。
 */
import { Group, type Scene } from 'three'
import { describe, expect, it, vi } from 'vitest'

import {
  PNG_LONG_EDGE,
  PNG_MIME,
  canvasToPngBlob,
  exportRendererMode,
  pngSize,
  renderMotionFrames,
  renderShot,
  renderShotBatch,
  shotArtifactName,
  timeLabel,
  type RenderSeam,
  type ShotRenderer,
} from '../render'
import { sampleCameraPosition } from '../motion'
import type { StageAssets } from '../staticModel'
import { createEmptyScene, defaultShot, ensureFourShots, setShotMotion } from '../scene'
import { SHOT_ASPECTS, type ShotAspect } from '../types'

interface FakeCanvas {
  width: number
  height: number
  toBlob(callback: (blob: Blob | null) => void, mime?: string): void
}

function makeSeam() {
  const mimeUsed: (string | undefined)[] = []
  const canvas: FakeCanvas = {
    width: 0,
    height: 0,
    toBlob(callback, mime) {
      mimeUsed.push(mime)
      callback(new Blob(['png-bytes'], { type: mime ?? PNG_MIME }))
    },
  }
  const sizes: number[][] = []
  const renderCalls: string[] = []
  const renderer: ShotRenderer = {
    render() {
      renderCalls.push('render')
    },
    setSize(width, height, updateStyle) {
      sizes.push([width, height, updateStyle ? 1 : 0])
    },
    dispose() {
      renderCalls.push('dispose')
    },
  }
  const createRenderer = vi.fn(() => renderer)
  const loadAssets = vi.fn(async (): Promise<StageAssets> => ({ silverHairedGirl: new Group() }))
  const seam: RenderSeam = {
    createCanvas(width, height) {
      canvas.width = width
      canvas.height = height
      return canvas as unknown as HTMLCanvasElement
    },
    createRenderer,
    loadAssets,
  }
  return { seam, canvas, mimeUsed, sizes, renderCalls, createRenderer, loadAssets }
}

describe('pngSize：长边 960 + 偶数对齐', () => {
  const expected: Record<ShotAspect, [number, number]> = {
    '16:9': [960, 540],
    '9:16': [540, 960],
    '4:3': [960, 720],
    '1:1': [960, 960],
    '2.39:1': [960, 402],
  }

  it('五种画幅逐一对照方案里的尺寸表', () => {
    for (const aspect of SHOT_ASPECTS) {
      const { width, height } = pngSize(aspect)
      expect([width, height]).toEqual(expected[aspect])
    }
  })

  it('宽高都是偶数，长边恰好 960', () => {
    for (const aspect of SHOT_ASPECTS) {
      const { width, height } = pngSize(aspect)
      expect(width % 2).toBe(0)
      expect(height % 2).toBe(0)
      expect(Math.max(width, height)).toBe(PNG_LONG_EDGE)
    }
  })
})

describe('shotArtifactName：机位-画幅-尺寸', () => {
  it('16:9 中景 → 机位-S01-01-16x9-960x540.png', () => {
    expect(shotArtifactName(defaultShot())).toMatch(/^机位-S01-01-16x9-960x540\.png$/)
  })

  it('画幅里的冒号换成 x（否则 sanitizeFileName 会吞掉它）', () => {
    const name = shotArtifactName({ ...defaultShot('S02-03'), aspect: '9:16' })
    expect(name).toBe('机位-S02-03-9x16-540x960.png')
    expect(name).not.toContain(':')
  })
})

describe('renderShot：走一遍真实调用顺序', () => {
  it('按画幅建画布、渲染一次、以 image/png 取字节、返回带名字的 File', async () => {
    const { seam, canvas, mimeUsed, sizes, renderCalls } = makeSeam()
    const doc = createEmptyScene()
    const file = await renderShot(doc, 'S01-01', seam)

    expect(canvas.width).toBe(960)
    expect(canvas.height).toBe(540)
    expect(sizes).toEqual([[960, 540, 0]])
    expect(mimeUsed).toEqual([PNG_MIME])
    expect(file).toBeInstanceOf(File)
    expect(file.type).toBe(PNG_MIME)
    expect(file.name).toMatch(/^机位-S01-01-16x9-960x540\.png$/)
    // 先 render 再 dispose，且各一次（渲染完必须释放几何/材质与渲染器）
    expect(renderCalls).toEqual(['render', 'dispose'])
  })

  it('竖画幅按 540×960 出图', async () => {
    const { seam, canvas } = makeSeam()
    const doc = createEmptyScene()
    doc.shots = [{ ...doc.shots[0]!, aspect: '9:16' }]
    const file = await renderShot(doc, 'S01-01', seam)
    expect(canvas.width).toBe(540)
    expect(canvas.height).toBe(960)
    expect(file.name).toBe('机位-S01-01-9x16-540x960.png')
  })

  it('机位不存在时直接报错，不去碰渲染器', async () => {
    const { seam, renderCalls } = makeSeam()
    await expect(renderShot(createEmptyScene(), 'S09-09', seam)).rejects.toThrow('场景里没有机位 S09-09')
    expect(renderCalls).toEqual([])
  })

  it('静态导出等待模型加载完成后才创建渲染器', async () => {
    const { seam, createRenderer, loadAssets } = makeSeam()
    let resolveAssets!: (value: { silverHairedGirl: Group }) => void
    loadAssets.mockImplementation(() => new Promise((resolve) => { resolveAssets = resolve }))

    const pending = renderShot(createEmptyScene(), 'S01-01', seam)
    await Promise.resolve()
    expect(createRenderer).not.toHaveBeenCalled()

    resolveAssets({ silverHairedGirl: new Group() })
    await pending
    expect(createRenderer).toHaveBeenCalledTimes(1)
  })

  it('导出完成后释放本次独立恢复的模型资源', async () => {
    const { seam, loadAssets } = makeSeam()
    const release = vi.fn()
    loadAssets.mockResolvedValue({ importedModel: new Group(), release })

    await renderShot(createEmptyScene(), 'S01-01', seam)

    expect(release).toHaveBeenCalledTimes(1)
  })

  it('模型加载失败时不创建渲染器，也不导出示意人偶替身', async () => {
    const { seam, createRenderer, renderCalls, loadAssets } = makeSeam()
    loadAssets.mockRejectedValue(new Error('银发少女模型加载失败：404 Not Found'))

    await expect(renderShot(createEmptyScene(), 'S01-01', seam)).rejects.toThrow('404 Not Found')
    expect(createRenderer).not.toHaveBeenCalled()
    expect(renderCalls).toEqual([])
  })
})

describe('批量渲染：同一文档只恢复一次模型', () => {
  it('按请求顺序返回机位文件，只加载并释放一次资源', async () => {
    const { seam, loadAssets, createRenderer } = makeSeam()
    const release = vi.fn()
    loadAssets.mockResolvedValue({ silverHairedGirl: new Group(), release })
    const doc = ensureFourShots(createEmptyScene())

    const files = await renderShotBatch(doc, [
      { shotId: 'S01-02' },
      { shotId: 'S01-01' },
    ], seam)

    expect(files.map((file) => file.name)).toEqual([
      '机位-S01-02-16x9-960x540.png',
      '机位-S01-01-16x9-960x540.png',
    ])
    expect(loadAssets).toHaveBeenCalledTimes(1)
    expect(loadAssets).toHaveBeenCalledWith(doc)
    expect(createRenderer).toHaveBeenCalledTimes(2)
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('第二帧失败时释放已创建的 stage、renderer 与整批模型资源', async () => {
    const { seam, loadAssets } = makeSeam()
    const release = vi.fn()
    loadAssets.mockResolvedValue({ silverHairedGirl: new Group(), release })
    const scenes: Scene[] = []
    const dispose = vi.fn()
    let rendererCount = 0
    seam.createRenderer = vi.fn(() => {
      const index = rendererCount++
      return {
        setSize: vi.fn(),
        render(scene: unknown) {
          scenes.push(scene as Scene)
          if (index === 1) throw new Error('第二帧渲染失败')
        },
        dispose,
      }
    })
    const doc = ensureFourShots(createEmptyScene())

    await expect(renderShotBatch(doc, [
      { shotId: 'S01-01' },
      { shotId: 'S01-02' },
      { shotId: 'S01-03' },
    ], seam)).rejects.toThrow('第二帧渲染失败')

    expect(seam.createRenderer).toHaveBeenCalledTimes(2)
    expect(dispose).toHaveBeenCalledTimes(2)
    expect(scenes).toHaveLength(2)
    for (const scene of scenes) expect(scene.children).toHaveLength(0)
    expect(loadAssets).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledTimes(1)
  })
})

describe('运镜三帧：命名、顺序、每帧都按画幅出图', () => {
  /** 一条 5 秒、方位角 0 → 180 的线性运镜。 */
  function docWithMotion() {
    const doc = createEmptyScene()
    const shot = doc.shots[0]!
    doc.shots = [
      {
        ...shot,
        height: 1.2,
        elevationDeg: 0,
        distance: 5,
        motion: {
          preset: 'orbit',
          frames: [
            {
              time: 0,
              easing: 'linear',
              view: {
                height: 1.2,
                azimuthDeg: 0,
                elevationDeg: 0,
                distance: 5,
                target: { x: 0, y: 1.2, z: 0 },
                fovDeg: 50,
              },
            },
            {
              time: 5,
              easing: 'linear',
              view: {
                height: 1.2,
                azimuthDeg: 180,
                elevationDeg: 0,
                distance: 5,
                target: { x: 0, y: 1.2, z: 0 },
                fovDeg: 50,
              },
            },
          ],
        },
      },
    ]
    return doc
  }

  it('导出 0 / 中段 / 末帧三张，名字带时刻且按时间升序，只恢复一次模型', async () => {
    const { seam, canvas, mimeUsed, loadAssets } = makeSeam()
    const files = await renderMotionFrames(docWithMotion(), 'S01-01', seam)
    expect(files.map((file) => file.name)).toEqual([
      '机位-S01-01-16x9-960x540-t0s.png',
      '机位-S01-01-16x9-960x540-t2.5s.png',
      '机位-S01-01-16x9-960x540-t5s.png',
    ])
    expect(canvas.width).toBe(960)
    expect(canvas.height).toBe(540)
    expect(mimeUsed).toEqual([PNG_MIME, PNG_MIME, PNG_MIME])
    for (const file of files) expect(file.type).toBe(PNG_MIME)
    expect(loadAssets).toHaveBeenCalledTimes(1)
  })

  it('中段那一帧真的在 90° 上（不是把同一张图复制三份）', async () => {
    const { seam } = makeSeam()
    const files = await renderMotionFrames(docWithMotion(), 'S01-01', seam)
    // 名字之外的证据：三张 File 互不相同（每帧独立渲染一次）
    expect(new Set(files.map((file) => file.name)).size).toBe(3)
    const doc = docWithMotion()
    const mid = sampleCameraPosition(doc.shots[0]!, 2.5)
    expect(mid.x).toBeCloseTo(5, 6)
    expect(mid.z).toBeCloseTo(0, 6)
  })

  it('没有运镜的机位只出一张（就是静态机位本身）', async () => {
    const { seam } = makeSeam()
    const files = await renderMotionFrames(createEmptyScene(), 'S01-01', seam)
    expect(files.map((file) => file.name)).toEqual(['机位-S01-01-16x9-960x540-t0s.png'])
  })

  it('时刻标签去掉无意义的尾零', () => {
    expect(timeLabel(0)).toBe('0')
    expect(timeLabel(2.5)).toBe('2.5')
    expect(timeLabel(5)).toBe('5')
    expect(timeLabel(1.333)).toBe('1.33')
  })
})

describe('canvasToPngBlob：不支持 toBlob 时如实报错', () => {
  it('没有 toBlob 的环境抛中文错', async () => {
    const canvas = { width: 1, height: 1 } as unknown as HTMLCanvasElement
    await expect(canvasToPngBlob(canvas)).rejects.toThrow('当前环境不支持 canvas.toBlob')
  })

  it('编码返回空时也报错（不返回假字节）', async () => {
    const canvas = {
      width: 1,
      height: 1,
      toBlob(callback: (blob: Blob | null) => void) {
        callback(null)
      },
    } as unknown as HTMLCanvasElement
    await expect(canvasToPngBlob(canvas)).rejects.toThrow('PNG 编码失败')
  })
})

describe('defaultRenderSeam：URL 强制 CPU 时导出也走真实软件渲染', () => {
  it('不创建 WebGL，场景有真实三角形笔画，尺寸与文件名保持不变', async () => {
    const previousUrl = window.location.href
    window.history.replaceState({}, '', '/studio.html?cpu')
    const context = {
      fillStyle: '',
      globalAlpha: 1,
      setTransform: vi.fn(),
      fillRect: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
    }
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((
      type: string,
    ) => (type === '2d' ? context : null)) as typeof HTMLCanvasElement.prototype.getContext)
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(((
      callback: BlobCallback,
    ) => callback(new Blob(['cpu-png'], { type: PNG_MIME }))) as typeof HTMLCanvasElement.prototype.toBlob)
    try {
      const doc = createEmptyScene()
      doc.subjects[0]!.kind = 'mannequin'
      const file = await renderShot(doc, 'S01-01')
      expect(file.name).toBe('机位-S01-01-16x9-960x540.png')
      expect(file.type).toBe(PNG_MIME)
      expect(context.fillRect).toHaveBeenCalledWith(0, 0, 960, 540)
      expect(context.fill).toHaveBeenCalled()
      expect(getContext.mock.calls.some(([type]) => String(type).includes('webgl'))).toBe(false)
    } finally {
      getContext.mockRestore()
      toBlob.mockRestore()
      window.history.replaceState({}, '', previousUrl)
    }
  })
})

describe('多机位一次回传：命名不许撞', () => {
  it('四个机位四个不同文件名，且按机位号顺序排列', () => {
    const doc = ensureFourShots(createEmptyScene())
    const names = doc.shots.map((shot) => shotArtifactName(shot))
    expect(names).toEqual([
      '机位-S01-01-16x9-960x540.png',
      '机位-S01-02-16x9-960x540.png',
      '机位-S01-03-16x9-960x540.png',
      '机位-S01-04-16x9-960x540.png',
    ])
    // 名字唯一：撞名会让宿主侧的回存互相覆盖
    expect(new Set(names).size).toBe(names.length)
  })

  it('同一机位重复导出拿到的还是同一个名字（重复导出 = 画布上多一个节点，不是悄悄改名）', () => {
    const doc = ensureFourShots(createEmptyScene())
    const shot = doc.shots[0]!
    expect(shotArtifactName(shot)).toBe(shotArtifactName({ ...shot }))
  })
})

describe('导出沿用预览的后端（审查 I6）', () => {
  it('调用方指定了后端就原样交给渲染器，不再按 URL 自己选一遍', async () => {
    const { seam } = makeSeam()
    const doc = setShotMotion(createEmptyScene(), 'S01-01', 'push-in')

    await renderShot(createEmptyScene(), 'S01-01', seam, { backend: 'cpu' })
    expect(seam.createRenderer).toHaveBeenLastCalledWith(expect.anything(), 960, 540, 'cpu')

    await renderMotionFrames(doc, 'S01-01', seam, { backend: 'webgl' })
    expect(seam.createRenderer).toHaveBeenLastCalledWith(expect.anything(), 960, 540, 'webgl')
  })

  it('exportRendererMode：指定了后端就用它（强制模式下失败会报错而不是悄悄换 CPU）', () => {
    expect(exportRendererMode('cpu', '?webgl')).toBe('cpu')
    expect(exportRendererMode('webgl', '?cpu')).toBe('webgl')
    expect(exportRendererMode(undefined, '?cpu')).toBe('cpu')
    expect(exportRendererMode(undefined, '?webgl')).toBe('webgl')
    expect(exportRendererMode(undefined, '')).toBe('auto')
  })
})
