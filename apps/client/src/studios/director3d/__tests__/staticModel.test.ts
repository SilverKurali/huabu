import { Box3, BoxGeometry, Group, Mesh, MeshBasicMaterial, Object3D, Vector3 } from 'three'
import { describe, expect, it, vi } from 'vitest'

import { createEmptyScene } from '../scene'
import { createSilverHairedGirlCache, loadStageAssets, normalizeSilverHairedGirl } from '../staticModel'
import { SUBJECT_HEIGHT } from '../types'

function quantizedSource() {
  const source = new Group()
  const quantizedNode = new Group()
  quantizedNode.position.set(0.25, 0.5, -0.5)
  quantizedNode.scale.setScalar(0.5)
  quantizedNode.add(new Mesh(new BoxGeometry(2, 1, 4), new MeshBasicMaterial()))
  const origin = new Object3D()
  const front = new Object3D()
  front.position.set(2, 0, 0)
  quantizedNode.add(origin, front)
  source.add(quantizedNode)
  return { source, quantizedNode, origin, front }
}

describe('银发少女静态模型归一化', () => {
  it('按实际 Box3 对齐项目身高、脚底中心与 +Z，同时保留量化节点变换', () => {
    const { source, quantizedNode, origin, front } = quantizedSource()
    const originalPosition = quantizedNode.position.clone()
    const originalScale = quantizedNode.scale.clone()

    const normalized = normalizeSilverHairedGirl(source)
    normalized.updateMatrixWorld(true)
    const bounds = new Box3().setFromObject(normalized)
    const size = bounds.getSize(new Vector3())
    const center = bounds.getCenter(new Vector3())

    expect(size.y).toBeCloseTo(SUBJECT_HEIGHT, 8)
    expect(bounds.min.y).toBeCloseTo(0, 8)
    expect(center.x).toBeCloseTo(0, 8)
    expect(center.z).toBeCloseTo(0, 8)
    expect(quantizedNode.position.equals(originalPosition)).toBe(true)
    expect(quantizedNode.scale.equals(originalScale)).toBe(true)

    const frontWorld = front.getWorldPosition(new Vector3())
    const originWorld = origin.getWorldPosition(new Vector3())
    expect(frontWorld.x - originWorld.x).toBeCloseTo(0, 8)
    expect(frontWorld.z - originWorld.z).toBeGreaterThan(0)
  })

  it('空模型不伪造边界或替身', () => {
    expect(() => normalizeSilverHairedGirl(new Group())).toThrow(/没有可用的几何边界/)
  })
})

describe('银发少女加载缓存', () => {
  it('并发与后续调用复用同一个 Promise 和模板', async () => {
    let resolveLoad!: (value: Group) => void
    const loader = vi.fn(() => new Promise<Group>((resolve) => { resolveLoad = resolve }))
    const load = createSilverHairedGirlCache(loader, '/assets/silver.glb')

    const first = load()
    expect(load()).toBe(first)
    resolveLoad(quantizedSource().source)
    const template = await first
    expect(load()).toBe(first)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(loader).toHaveBeenCalledWith('/assets/silver.glb')
    expect(template).toBeInstanceOf(Group)
  })

  it('首次网络失败后允许重试，成功后继续复用缓存', async () => {
    const loader = vi.fn()
      .mockRejectedValueOnce(new Error('404 Not Found'))
      .mockResolvedValueOnce(quantizedSource().source)
    const load = createSilverHairedGirlCache(loader, '/missing.glb')
    const first = load()

    await expect(first).rejects.toThrow('银发少女模型加载失败（/missing.glb）：404 Not Found')
    const second = load()
    expect(second).not.toBe(first)
    await expect(second).resolves.toBeInstanceOf(Group)
    expect(load()).toBe(second)
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('自定义 importedModel 通过 restore 恢复并返回独立 release', async () => {
    const template = new Group()
    const dispose = vi.fn()
    const restore = vi.fn().mockResolvedValue({
      template,
      persistence: { mode: 'session', persistent: false, reason: '仅当前会话' },
      dispose,
    })
    const doc = createEmptyScene()
    doc.subjects[0] = {
      ...doc.subjects[0]!,
      kind: 'importedModel',
      modelId: 'custom-1',
      fileName: 'custom.obj',
      format: 'obj',
    }

    const assets = await loadStageAssets(doc, undefined, restore)
    expect(restore).toHaveBeenCalledWith('custom-1')
    expect(assets.importedModel).toBe(template)
    expect(assets.persistence).toMatchObject({ mode: 'session', persistent: false })
    assets.release!()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('静态文档等待同一模板，显式人偶文档不请求 GLB', async () => {
    const template = new Group()
    const loader = vi.fn().mockResolvedValue(template)
    const doc = createEmptyScene()
    doc.subjects[0]!.kind = 'silverHairedGirl'
    await expect(loadStageAssets(doc, loader)).resolves.toEqual({ silverHairedGirl: template })

    doc.subjects[0]!.kind = 'mannequin'
    await expect(loadStageAssets(doc, loader)).resolves.toEqual({})
    expect(loader).toHaveBeenCalledTimes(1)
  })
})

describe('一份文档只支持一个静态人物（审查 M7）', () => {
  it('出现多个静态人物时拒绝加载，不给第二个人画替身', async () => {
    const doc = createEmptyScene()
    doc.subjects.push({ ...doc.subjects[0]!, id: 'B', name: '第二个人' })

    await expect(loadStageAssets(doc, async () => new Group())).rejects.toThrow(/只支持一个静态人物/)
  })
})
