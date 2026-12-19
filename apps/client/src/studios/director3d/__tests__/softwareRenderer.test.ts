import { describe, expect, it, vi } from 'vitest'
import {
  AmbientLight,
  BufferGeometry,
  Color,
  DirectionalLight,
  Float32BufferAttribute,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
} from 'three'

import { SoftwareRenderer } from '../softwareRenderer'

function makeCanvas() {
  const fills: string[] = []
  const context = {
    fillStyle: '' as string | CanvasGradient | CanvasPattern,
    globalAlpha: 1,
    setTransform: vi.fn(),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(() => fills.push(String(context.fillStyle))),
  }
  const canvas = document.createElement('canvas')
  const getContext = vi.spyOn(canvas, 'getContext').mockImplementation(((
    type: string,
  ) => (type === '2d' ? context : null)) as typeof canvas.getContext)
  return { canvas, context, fills, getContext }
}

function makeCamera() {
  const camera = new PerspectiveCamera(50, 16 / 9, 0.1, 20)
  camera.position.set(0, 0, 4)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld(true)
  return camera
}

function triangle(points: number[]) {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(points, 3))
  return geometry
}

describe('SoftwareRenderer 真实 Canvas2D 光栅化', () => {
  it('遍历非 indexed Mesh，应用材质颜色并产生非空三角形笔画，且不创建 WebGL', () => {
    const { canvas, context, fills, getContext } = makeCanvas()
    const renderer = new SoftwareRenderer(canvas)
    const scene = new Scene()
    scene.background = new Color('#202024')
    const mesh = new Mesh(
      triangle([-1, -1, 0, 1, -1, 0, 0, 1, 0]),
      new MeshStandardMaterial({ color: '#c7a77b' }),
    )
    scene.add(mesh, new AmbientLight('#ffffff', 0.8))
    const key = new DirectionalLight('#fff0dd', 1.5)
    key.position.set(2, 3, 4)
    scene.add(key)

    renderer.setSize(320, 180, false)
    renderer.render(scene, makeCamera())

    expect(getContext.mock.calls.map(([type]) => type)).toEqual(['2d'])
    expect(context.fillRect).toHaveBeenCalledWith(0, 0, 320, 180)
    expect(context.fill).toHaveBeenCalled()
    expect(fills.some((value) => value !== '#202024' && value !== '')).toBe(true)
    renderer.dispose()
  })

  it('按深度远先近后绘制，避免近处人物被远处三角形盖住', () => {
    const { canvas, fills } = makeCanvas()
    const renderer = new SoftwareRenderer(canvas)
    const scene = new Scene()
    const farColor = new Color('#0000ff')
    const nearColor = new Color('#ff0000')
    const far = new Mesh(triangle([-1, -1, -1, 1, -1, -1, 0, 1, -1]), new MeshBasicMaterial({ color: farColor }))
    const near = new Mesh(triangle([-1, -1, 0, 1, -1, 0, 0, 1, 0]), new MeshBasicMaterial({ color: nearColor }))
    scene.add(far, near)

    renderer.setSize(320, 180, false)
    renderer.render(scene, makeCamera())
    expect(fills).toEqual([farColor.getStyle(), nearColor.getStyle()])
    renderer.dispose()
  })

  it('近平面、离屏与退化三角形都被安全裁剪，不会崩溃或画出不合法路径', () => {
    const { canvas, context } = makeCanvas()
    const renderer = new SoftwareRenderer(canvas)
    const scene = new Scene()
    scene.add(
      new Mesh(triangle([-1, -1, 4, 1, -1, 4, 0, 1, 4]), new MeshBasicMaterial()),
      new Mesh(triangle([-1, -1, 3.99, 1, -1, 3.99, 0, 1, 3.99]), new MeshBasicMaterial()),
      new Mesh(triangle([0, 0, 0, 0, 0, 0, 0, 0, 0]), new MeshBasicMaterial()),
    )

    renderer.setSize(320, 180, false)
    expect(() => renderer.render(scene, makeCamera())).not.toThrow()
    expect(context.fill).not.toHaveBeenCalled()
    renderer.dispose()
  })

  it('dispose 幂等，释放后不再发起绘制', () => {
    const { canvas, context } = makeCanvas()
    const renderer = new SoftwareRenderer(canvas)
    const scene = new Scene()
    scene.add(new Mesh(triangle([-1, -1, 0, 1, -1, 0, 0, 1, 0]), new MeshBasicMaterial()))
    renderer.setSize(320, 180, false)
    renderer.render(scene, makeCamera())
    const calls = context.fill.mock.calls.length

    expect(() => renderer.dispose()).not.toThrow()
    expect(() => renderer.dispose()).not.toThrow()
    renderer.render(scene, makeCamera())
    expect(context.fill).toHaveBeenCalledTimes(calls)
  })
})
