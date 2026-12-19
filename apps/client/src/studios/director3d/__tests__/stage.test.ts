import {
  AmbientLight,
  BoxGeometry,
  DirectionalLight,
  Group,
  LineSegments,
  Mesh,
  MeshStandardMaterial,
  type BufferGeometry,
  type Material,
} from 'three'
import { describe, expect, it, vi } from 'vitest'

import { createEmptyScene } from '@/studios/director3d/scene'
import { applyLighting, buildStage, disposeStage } from '@/studios/director3d/stage'
import { normalizeSilverHairedGirl } from '@/studios/director3d/staticModel'

function lightGroup(scene: ReturnType<typeof buildStage>): Group {
  const lights = scene.children.filter((child) => child.userData.director3dLight === true)
  expect(lights).toHaveLength(1)
  return lights[0] as Group
}

describe('现代分镜摄影棚', () => {
  it('使用受灯光影响的柔和地面与分开的主线/次线网格', () => {
    const scene = buildStage(createEmptyScene())
    const ground = scene.getObjectByName('ground') as Mesh
    expect(ground).toBeInstanceOf(Mesh)
    expect(ground.material).toBeInstanceOf(MeshStandardMaterial)
    expect(ground.receiveShadow).toBe(true)
    expect((ground.material as MeshStandardMaterial).map).toBeNull()

    const minor = scene.getObjectByName('grid:minor')
    const major = scene.getObjectByName('grid:major')
    expect(minor).toBeInstanceOf(LineSegments)
    expect(major).toBeInstanceOf(LineSegments)
    expect(minor).not.toBe(major)
    expect((minor as LineSegments).geometry.getAttribute('position').count).toBeGreaterThan(40)
    expect((major as LineSegments).geometry.getAttribute('position').count).toBeGreaterThan(8)
  })

  it('站位标记是低矮细环与十字线，不是抢主体的亮蓝实心方块', () => {
    const scene = buildStage(createEmptyScene())
    const landmark = scene.getObjectByName('landmark:L1')
    expect(landmark).toBeInstanceOf(Group)
    expect(landmark!.children.length).toBeGreaterThanOrEqual(3)
    expect(landmark!.getObjectByName('landmark:L1:ring')).toBeInstanceOf(Mesh)
    expect(landmark!.getObjectByName('landmark:L1:cross')).toBeInstanceOf(Group)
    landmark!.traverse((node) => {
      if (node instanceof Mesh) expect(node.geometry).not.toBeInstanceOf(BoxGeometry)
      expect(node.userData.joint).toBeUndefined()
    })
  })

  it('重复 applyLighting 只有一组灯，亮度颜色完全来自文档，主光阴影更精细', () => {
    const doc = createEmptyScene()
    doc.lights.key.intensity = 1.37
    doc.lights.key.color = '#f1e2d3'
    doc.lights.ambient.intensity = 0.41
    const scene = buildStage(doc)
    applyLighting(scene, doc.lights)
    applyLighting(scene, doc.lights)

    const group = lightGroup(scene)
    const directionals = group.children.filter((child): child is DirectionalLight => child instanceof DirectionalLight)
    const ambients = group.children.filter((child): child is AmbientLight => child instanceof AmbientLight)
    expect(directionals).toHaveLength(2)
    expect(ambients).toHaveLength(1)
    expect(directionals[0]!.intensity).toBe(1.37)
    expect(directionals[0]!.color.getStyle()).toBe('rgb(241,226,211)')
    expect(ambients[0]!.intensity).toBe(0.41)

    const key = directionals[0]!
    expect(key.castShadow).toBe(true)
    expect(key.shadow.mapSize.x).toBeGreaterThanOrEqual(2048)
    expect(key.shadow.normalBias).toBeGreaterThan(0)
    expect(key.shadow.camera.left).toBeLessThanOrEqual(-5)
    expect(key.shadow.camera.right).toBeGreaterThanOrEqual(5)
    expect(directionals[1]!.castShadow).toBe(false)
    expect(doc.lights.key.intensity).toBe(1.37)
  })

  it('disposeStage 对共享几何和材质各释放一次，并清空场景', () => {
    const scene = buildStage(createEmptyScene())
    const geometries = new Set<BufferGeometry>()
    const materials = new Set<Material>()
    scene.traverse((node) => {
      if (!(node instanceof Mesh) && !(node instanceof LineSegments)) return
      geometries.add(node.geometry)
      for (const material of Array.isArray(node.material) ? node.material : [node.material]) materials.add(material)
    })
    expect(geometries.size).toBeGreaterThan(20)
    expect(materials.size).toBeGreaterThanOrEqual(8)

    const geometrySpies = [...geometries].map((geometry) => vi.spyOn(geometry, 'dispose'))
    const materialSpies = [...materials].map((material) => vi.spyOn(material, 'dispose'))
    disposeStage(scene)
    for (const spy of geometrySpies) expect(spy).toHaveBeenCalledTimes(1)
    for (const spy of materialSpies) expect(spy).toHaveBeenCalledTimes(1)
    expect(scene.children).toHaveLength(0)
  })
})

describe('静态人物舞台', () => {
  function libraryTemplate() {
    const source = new Group()
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial())
    source.add(mesh)
    return {
      template: normalizeSilverHairedGirl(source),
      geometry: mesh.geometry,
      material: mesh.material,
    }
  }

  it('静态主体克隆缓存模板，而不是创建默认参数人偶', () => {
    const { template } = libraryTemplate()
    const scene = buildStage(createEmptyScene(), { silverHairedGirl: template })
    const model = scene.getObjectByName('static-model:A')

    expect(model).toBeInstanceOf(Group)
    expect(model).not.toBe(template)
    expect(model?.userData.hasSkeleton).toBe(false)
    expect(model?.userData.hasAnimation).toBe(false)
    expect(scene.getObjectByName('mannequin:A')).toBeUndefined()
  })

  it('缺失静态资源时只给明确标记且不可关节拾取的预览示意人偶', () => {
    const scene = buildStage(createEmptyScene())
    const fallback = scene.getObjectByName('static-fallback:A')

    expect(fallback).toBeInstanceOf(Group)
    expect(fallback?.userData.staticModelFallback).toBe(true)
    fallback?.traverse((node) => {
      expect(node.userData.joint).toBeUndefined()
      expect(node.userData.threeJsonId).toBeUndefined()
    })
  })

  it('连续重建与 dispose 不释放共享库几何和材质', () => {
    const { template, geometry, material } = libraryTemplate()
    const geometryDispose = vi.spyOn(geometry, 'dispose')
    const materialDispose = vi.spyOn(material, 'dispose')
    const doc = createEmptyScene()

    const first = buildStage(doc, { silverHairedGirl: template })
    expect(first.getObjectByName('static-model:A')).toBeInstanceOf(Group)
    disposeStage(first)
    const second = buildStage(doc, { silverHairedGirl: template })
    disposeStage(second)

    expect(geometryDispose).not.toHaveBeenCalled()
    expect(materialDispose).not.toHaveBeenCalled()
  })
})
