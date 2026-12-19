import { afterEach, describe, expect, it, vi } from 'vitest'
import { Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry, Scene } from 'three'

import { createRenderer, rendererModeFromSearch } from '../runtime'

function fake2dContext() {
  return {
    fillStyle: '',
    globalAlpha: 1,
    setTransform: vi.fn(),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
  } as unknown as CanvasRenderingContext2D
}

function canvasWith2d(context: CanvasRenderingContext2D) {
  const canvas = document.createElement('canvas')
  const getContext = vi.spyOn(canvas, 'getContext').mockImplementation(((
    type: string,
  ) => (type === '2d' ? context : null)) as typeof canvas.getContext)
  return { canvas, getContext }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('director3d URL 渲染模式', () => {
  it('读取 ?cpu / ?webgl，缺省为 auto', () => {
    expect(rendererModeFromSearch('?cpu')).toBe('cpu')
    expect(rendererModeFromSearch('?webgl')).toBe('webgl')
    expect(rendererModeFromSearch('?canvas=abc')).toBe('auto')
  })

  it('冲突参数不猜 GPU：显式 CPU 优先', () => {
    expect(rendererModeFromSearch('?webgl&cpu')).toBe('cpu')
  })
})

describe('createRenderer 后端选择', () => {
  it('auto 在 WebGL2 创建失败后真正使用 Canvas2D CPU', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const context = fake2dContext()
    const { canvas, getContext } = canvasWith2d(context)
    const onChange = vi.fn()
    const onError = vi.fn()

    const renderer = createRenderer({ canvas, mode: 'auto', onChange, onError })
    expect(renderer.backend).toBe('cpu')
    expect(renderer.label).toContain('Canvas2D')
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ backend: 'cpu' }))
    expect(getContext.mock.calls.some(([type]) => type === 'webgl2')).toBe(true)
    expect(getContext.mock.calls.some(([type]) => type === '2d')).toBe(true)

    const scene = new Scene()
    scene.add(new Mesh(new PlaneGeometry(2, 2), new MeshBasicMaterial({ color: '#cc8844' })))
    expect(() => renderer.render(scene, camera())).not.toThrow()
    expect(context.fill).toHaveBeenCalled()
    renderer.dispose()
  })

  it('强制 webgl 失败会报错且不偷偷创建 Canvas2D', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { canvas, getContext } = canvasWith2d(fake2dContext())
    expect(() => createRenderer({ canvas, mode: 'webgl' })).toThrow(/WebGL2.*未回退 CPU/)
    expect(getContext.mock.calls.some(([type]) => type === '2d')).toBe(false)
  })

  it('强制 cpu 完全不请求 WebGL 上下文', () => {
    const { canvas, getContext } = canvasWith2d(fake2dContext())
    const renderer = createRenderer({ canvas, mode: 'cpu' })
    expect(renderer.backend).toBe('cpu')
    expect(getContext.mock.calls.map(([type]) => type)).toEqual(['2d'])
    expect(getContext.mock.calls.some(([type]) => String(type).includes('webgl'))).toBe(false)
    renderer.dispose()
  })
})

function camera() {
  const result = new PerspectiveCamera(50, 16 / 9, 0.1, 100)
  result.position.z = 4
  result.lookAt(0, 0, 0)
  result.updateMatrixWorld(true)
  return result
}
