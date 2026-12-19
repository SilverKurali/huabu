import { Box3, Group, Mesh, MeshStandardMaterial } from 'three'
import { describe, expect, it } from 'vitest'

import { applyPose, createMannequin, findJoint } from '@/studios/director3d/mannequin'
import { MANNEQUIN_JOINTS, type MannequinJoint } from '@/studios/director3d/types'

const JOINT_LAYOUT: Record<MannequinJoint, { parent: string; position: [number, number, number] }> = {
  hips: { parent: 'mannequin:A', position: [0, 0.95, 0] },
  spine: { parent: 'hips', position: [0, 0.15, 0] },
  neck: { parent: 'spine', position: [0, 0.425, 0] },
  head: { parent: 'neck', position: [0, 0.07, 0] },
  leftShoulder: { parent: 'spine', position: [0.235, 0.3, 0] },
  leftElbow: { parent: 'leftShoulder', position: [0, -0.3, 0] },
  leftWrist: { parent: 'leftElbow', position: [0, -0.26, 0] },
  rightShoulder: { parent: 'spine', position: [-0.235, 0.3, 0] },
  rightElbow: { parent: 'rightShoulder', position: [0, -0.3, 0] },
  rightWrist: { parent: 'rightElbow', position: [0, -0.26, 0] },
  leftHip: { parent: 'hips', position: [0.105, -0.04, 0] },
  leftKnee: { parent: 'leftHip', position: [0, -0.41, 0] },
  leftAnkle: { parent: 'leftKnee', position: [0, -0.4, 0] },
  rightHip: { parent: 'hips', position: [-0.105, -0.04, 0] },
  rightKnee: { parent: 'rightHip', position: [0, -0.41, 0] },
  rightAnkle: { parent: 'rightKnee', position: [0, -0.4, 0] },
}

function meshNamed(root: Group, name: string): Mesh {
  const mesh = root.getObjectByName(name)
  expect(mesh, `缺少网格 ${name}`).toBeInstanceOf(Mesh)
  return mesh as Mesh
}

describe('参数化分镜人偶', () => {
  it('保留 16 个关节的名称、父级、局部位置和拾取标记', () => {
    const root = createMannequin('A')
    const joints = root.children.filter((child) => child.userData.joint === 'hips')
    expect(joints).toHaveLength(1)

    for (const name of MANNEQUIN_JOINTS) {
      const joint = findJoint(root, name)
      expect(joint, name).not.toBeNull()
      expect(joint!.userData.joint).toBe(name)
      expect(joint!.parent?.name).toBe(JOINT_LAYOUT[name].parent)
      expect(joint!.position.toArray()).toEqual(JOINT_LAYOUT[name].position)
    }
  })

  it('有独立的服装、皮肤、鞋发材质以及清楚的头脸节点', () => {
    const root = createMannequin('A', '#c7a77b')
    const required = [
      'clothing:torso',
      'clothing:waist',
      'clothing:collar',
      'skin:head',
      'face:nose',
      'face:ear:left',
      'face:ear:right',
      'face:eye:left',
      'face:eye:right',
      'face:brow:left',
      'face:brow:right',
      'hair:cap',
      'shoe:left',
      'sole:left',
      'shoe:right',
      'sole:right',
    ]
    for (const name of required) meshNamed(root, name)

    const materials = new Set<MeshStandardMaterial>()
    root.traverse((node) => {
      if (!(node instanceof Mesh)) return
      expect(node.material).toBeInstanceOf(MeshStandardMaterial)
      const material = node.material as MeshStandardMaterial
      materials.add(material)
      expect(material.map).toBeNull()
    })
    const roles = new Set([...materials].map((material) => material.name))
    for (const role of ['cloth', 'trousers', 'skin', 'hair', 'shoe', 'sole']) expect(roles.has(role)).toBe(true)
    expect(roles.size).toBeGreaterThanOrEqual(7)

    const cloth = meshNamed(root, 'clothing:torso').material as MeshStandardMaterial
    const skin = meshNamed(root, 'skin:head').material as MeshStandardMaterial
    const hair = meshNamed(root, 'hair:cap').material as MeshStandardMaterial
    expect(cloth.color.getHex()).not.toBe(skin.color.getHex())
    expect(skin.color.getHex()).not.toBe(hair.color.getHex())
  })

  it('躯干使用更平滑的高分段环面，而不是粗糙的 16 边橡皮截面', () => {
    const root = createMannequin('A')
    const torso = meshNamed(root, 'clothing:torso')
    expect(torso.geometry.getAttribute('position').count).toBeGreaterThanOrEqual(32 * 8)
    expect(torso.geometry.getAttribute('normal')).toBeDefined()
    expect(torso.geometry.index?.count).toBeGreaterThan(32 * 7 * 6)
  })

  it('隐藏关节会连同五官、衣饰和手部细节一起隐藏', () => {
    const root = createMannequin('A', undefined, ['head', 'leftWrist'])
    expect(findJoint(root, 'head')!.visible).toBe(false)
    expect(findJoint(root, 'leftWrist')!.visible).toBe(false)

    for (const name of ['face:nose', 'face:eye:left', 'hair:cap', 'skin:hand:left', 'detail:hand-seam:left']) {
      const mesh = meshNamed(root, name)
      let cursor = mesh.parent
      let effectivelyVisible = true
      while (cursor) {
        effectivelyVisible &&= cursor.visible
        cursor = cursor.parent
      }
      expect(effectivelyVisible, name).toBe(false)
    }
  })

  it('自然站姿的两只鞋底都落在 y=0，没有穿鞋浮空', () => {
    const root = createMannequin('A')
    root.updateMatrixWorld(true)
    for (const side of ['left', 'right'] as const) {
      const bounds = new Box3().setFromObject(meshNamed(root, `sole:${side}`))
      expect(bounds.min.y, side).toBeCloseTo(0, 6)
      expect(bounds.min.y, side).toBeGreaterThanOrEqual(-0.000001)
    }
  })

  it('姿势仍按局部欧拉角整份覆盖，装饰随关节旋转', () => {
    const root = createMannequin('A')
    const head = findJoint(root, 'head')!
    const nose = meshNamed(root, 'face:nose')
    expect(nose.parent).toBe(head)

    applyPose(root, { head: { x: 0.1, y: 0.2, z: 0.3 }, leftWrist: { x: 0.4, y: 0, z: 0 } })
    expect(head.rotation.toArray().slice(0, 3)).toEqual([0.1, 0.2, 0.3])
    expect(findJoint(root, 'leftWrist')!.rotation.x).toBe(0.4)
    applyPose(root, {})
    expect(head.rotation.toArray().slice(0, 3)).toEqual([0, 0, 0])
    expect(findJoint(root, 'leftWrist')!.rotation.x).toBe(0)
  })
})
